import { Router } from "express";
import rateLimit from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { resolveAuthUser, normalizeUserId } from "../lib/authSession.js";
import { normalizeBody, formatDisplay, normalizeMachineId, utcNowIso } from "../lib/licenseCrypto.js";
import { writeAudit } from "../lib/licenseStore.js";
import { issuePracticeOrder } from "../lib/practiceLicenseIssue.js";

const router = Router();
router.use(rateLimit({ windowMs: 60000, max: 60, standardHeaders: true, legacyHeaders: false }));
router.use(async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const auth = await resolveAuthUser(req);
  if (auth.error) return res.status(auth.status).json({ message: auth.message });
  const allowed = String(process.env.NEXVIA_ADMIN_EMAILS || "").split(",").map(normalizeUserId).filter(Boolean);
  if (!auth.user.emailVerifiedAt || !allowed.includes(normalizeUserId(auth.user.email))) {
    return res.status(403).json({ message: "관리자 권한이 없습니다." });
  }
  req.admin = auth.user;
  req.adminDb = auth.db;
  next();
});

router.get("/overview", async (req, res) => {
  try {
    const db = req.adminDb;
    const [users, orders, licenses, practiceOrders, revocations] = await Promise.all([
      db.collection("users").find({}, { projection: { _id: 0, userId: 1, name: 1, email: 1, company: 1, status: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(100).toArray(),
      db.collection("license_orders").find({}, { projection: { _id: 0, orderId: 1, state: 1, tierLabel: 1, kind: 1, qty: 1, amount: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(100).toArray(),
      db.collection("license_seats").find({}, { projection: { _id: 0, seatId: 1, codeBody: 1, machineId: 1, kind: 1, tier: 1, expires: 1, activatedAt: 1, updatedAt: 1 } }).sort({ updatedAt: -1 }).limit(100).toArray(),
      db.collection("license_practice_orders").find({}, { projection: { paymentKey: 0 } }).sort({ createdAt: -1 }).limit(100).toArray(),
      db.collection("license_revocations").find({}).sort({ revokedAt: -1 }).limit(100).toArray(),
    ]);
    res.json({ users, orders, licenses: licenses.map((s) => ({ ...s, code: s.codeBody ? formatDisplay(s.codeBody) : null, codeBody: undefined })), practiceOrders, revocations: revocations.map((r) => ({ code: formatDisplay(r.codeBody), machineId: r.machineId, revokedAt: r.revokedAt, reason: r.reason })) });
  } catch {
    res.status(503).json({ message: "관리 정보를 불러오지 못했습니다." });
  }
});

const adminLists = {
  users: { collection: "users", sort: "createdAt", projection: { _id: 0, userId: 1, name: 1, email: 1, company: 1, status: 1, createdAt: 1 } },
  orders: { collection: "license_orders", sort: "createdAt", projection: { _id: 0, orderId: 1, state: 1, tierLabel: 1, kind: 1, qty: 1, amount: 1, createdAt: 1 } },
  practiceOrders: { collection: "license_practice_orders", sort: "createdAt", projection: { paymentKey: 0 } },
  licenses: { collection: "license_seats", sort: "updatedAt", projection: { _id: 0, seatId: 1, codeBody: 1, machineId: 1, kind: 1, tier: 1, expires: 1, activatedAt: 1, updatedAt: 1 } },
  revocations: { collection: "license_revocations", sort: "revokedAt" },
};
const ADMIN_PAGE_SIZE = 20;
const practiceLicenseStages = [
  { $match: { "practiceCodes.0": { $exists: true } } },
  { $unwind: { path: "$practiceCodes", includeArrayIndex: "codeIndex" } },
  { $project: {
    _id: 1, code: "$practiceCodes", kind: "$period", tier: "$plan", buyer: 1, maintenance: 1,
    practice: { $literal: true }, orderId: "$_id",
    sortTime: { $convert: { input: { $ifNull: ["$issuedAt", { $ifNull: ["$paidAt", "$createdAt"] }] }, to: "date", onError: null, onNull: null } },
  } },
];
async function countPracticeLicenses(db) {
  const rows = await db.collection("license_practice_orders").aggregate([
    { $match: { "practiceCodes.0": { $exists: true } } },
    { $unwind: "$practiceCodes" },
    { $count: "count" },
  ]).toArray();
  return rows[0]?.count || 0;
}

router.get("/lists/:section", async (req, res) => {
  const section = req.params.section;
  if (!Object.hasOwn(adminLists, section)) return res.status(404).json({ message: "관리 목록을 찾을 수 없습니다." });
  const requestedPage = Number(req.query.page ?? 1);
  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1 || requestedPage > 100000)
    return res.status(400).json({ message: "페이지 번호가 올바르지 않습니다." });
  try {
    const db = req.adminDb;
    const entries = Object.entries(adminLists);
    const totals = Object.fromEntries(await Promise.all(entries.map(async ([key, spec]) =>
      [key, await db.collection(spec.collection).countDocuments({})])));
    totals.licenses += await countPracticeLicenses(db);
    const spec = adminLists[section];
    const total = totals[section];
    const totalPages = Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE));
    const page = Math.min(requestedPage, totalPages);
    const options = spec.projection ? { projection: spec.projection } : {};
    let items;
    if (section === "licenses") {
      items = await db.collection("license_seats").aggregate([
        { $project: {
          seatId: 1, codeBody: 1, machineId: 1, kind: 1, tier: 1, expires: 1, activatedAt: 1, updatedAt: 1, buyer: 1,
          sortTime: { $convert: { input: "$updatedAt", to: "date", onError: null, onNull: null } },
        } },
        { $unionWith: { coll: "license_practice_orders", pipeline: practiceLicenseStages } },
        { $sort: { sortTime: -1, _id: -1, code: 1 } },
        { $skip: (page - 1) * ADMIN_PAGE_SIZE },
        { $limit: ADMIN_PAGE_SIZE },
      ]).toArray();
      items = items.map((s) => ({ ...s, code: s.practice ? s.code : s.codeBody ? formatDisplay(s.codeBody) : null, codeBody: undefined }));
    } else {
      items = await db.collection(spec.collection).find({}, options)
        .sort({ [spec.sort]: -1, _id: -1 }).skip((page - 1) * ADMIN_PAGE_SIZE).limit(ADMIN_PAGE_SIZE).toArray();
    }
    if (section === "revocations") items = items.map((r) => ({ code: r.codeBody ? formatDisplay(r.codeBody) : null, machineId: r.machineId, revokedAt: r.revokedAt, reason: r.reason }));
    res.json({ section, page, pageSize: ADMIN_PAGE_SIZE, total, totalPages, totals, items });
  } catch {
    res.status(503).json({ message: "관리 목록을 불러오지 못했습니다." });
  }
});

router.post("/practice-orders/:orderId/issue", async (req, res) => {
  const orderId = String(req.params.orderId || "");
  if (!/^[a-f0-9-]{36}$/.test(orderId)) return res.status(400).json({ message: "주문번호를 확인해 주세요." });
  try {
    const result = await issuePracticeOrder(req.adminDb.collection("license_practice_orders"), orderId, req.admin.userId);
    if (result.error) return res.status(result.status).json({ message: result.error });
    return res.json(result);
  } catch { return res.status(503).json({ message: "연습 라이선스를 발행하지 못했습니다." }); }
});

router.post("/licenses/force-return", async (req, res) => {
  try {
    const body = normalizeBody(String(req.body?.code || ""));
    const machineId = normalizeMachineId(req.body?.machineId || "");
    if (!body || !/^[0-9A-F]{64}$/.test(machineId)) return res.status(400).json({ message: "라이선스와 기기를 확인해 주세요." });
    const seats = req.adminDb.collection("license_seats");
    const row = await seats.findOne({ codeBody: body, machineId });
    if (!row) return res.status(404).json({ message: "라이선스를 찾을 수 없습니다." });
    const now = utcNowIso();
    await req.adminDb.collection("license_revocations").updateOne(
      { codeBody: body, machineId },
      { $set: { revokedAt: now, reason: "admin_force_return" } },
      { upsert: true },
    );
    const result = await seats.updateOne(
      { _id: row._id, codeBody: body, machineId },
      { $set: { machineId: null, activatedAt: null, updatedAt: now } },
    );
    if (!result.matchedCount) return res.status(409).json({ message: "좌석 상태가 변경되었습니다. 새로고침해 주세요." });
    await writeAudit("force-return", { license_code: formatDisplay(body), machine_id: machineId, admin: req.admin.userId });
    return res.json({ ok: true });
  } catch {
    return res.status(400).json({ message: "라이선스 반납을 처리하지 못했습니다." });
  }
});

router.post("/practice-licenses", async (req, res) => {
  const { plan, period, quantity, buyer: raw } = req.body || {};
  if (!["Lite", "Standard", "Pro"].includes(plan) || !["perpetual", "yearly", "monthly"].includes(period) ||
      !Number.isInteger(quantity) || quantity < 1 || quantity > 50 || !raw || typeof raw !== "object")
    return res.status(400).json({ message: "상품과 수량을 확인해 주세요." });
  const buyer = {};
  for (const key of ["name", "email", "company", "address", "phone", "representative", "industry"]) {
    if (raw[key] != null && typeof raw[key] !== "string") return res.status(400).json({ message: "고객 정보를 확인해 주세요." });
    buyer[key] = String(raw[key] || "").trim();
    if (buyer[key].length > (key === "address" ? 200 : 100)) return res.status(400).json({ message: "고객 정보가 너무 깁니다." });
  }
  if (["name", "email", "company", "address", "phone"].some((key) => !buyer[key]) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer.email)) return res.status(400).json({ message: "필수 고객 정보를 확인해 주세요." });
  try {
    const orderId = randomUUID();
    const practiceCodes = Array.from({ length: quantity }, () => `TEST-${randomUUID().toUpperCase()}`);
    await req.adminDb.collection("license_practice_orders").insertOne({ _id: orderId, plan, period, quantity, buyer, state: "issued", test: true, practiceCodes, createdAt: new Date(), issuedBy: req.admin.userId });
    return res.json({ ok: true, orderId, codes: practiceCodes });
  } catch { return res.status(503).json({ message: "연습 라이선스를 발급하지 못했습니다." }); }
});

router.patch("/users/:userId/status", async (req, res) => {
  try {
    const userId = normalizeUserId(req.params.userId);
    const status = req.body?.status;
    if (!userId || !["active", "disabled"].includes(status)) return res.status(400).json({ message: "계정 상태를 확인해 주세요." });
    if (userId === normalizeUserId(req.admin.userId)) return res.status(400).json({ message: "현재 로그인한 관리자 계정은 변경할 수 없습니다." });
    const result = await req.adminDb.collection("users").updateOne({ userId }, { $set: { status, updatedAt: new Date() } });
    if (!result.matchedCount) return res.status(404).json({ message: "계정을 찾을 수 없습니다." });
    res.json({ ok: true });
  } catch {
    res.status(503).json({ message: "계정 상태를 변경하지 못했습니다." });
  }
});
export default router;
