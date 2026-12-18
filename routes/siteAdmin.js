import { Router } from "express";
import rateLimit from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { resolveAuthUser, normalizeUserId } from "../lib/authSession.js";
import {
  normalizeBody, formatDisplay, normalizeMachineId, utcNowIso, issueFloating, parseCode,
  DEFAULT_PRODUCT_YEAR, MIN_PRODUCT_YEAR, MAX_PRODUCT_YEAR,
} from "../lib/licenseCrypto.js";
import { writeAudit, writeAuditStrict, insertSeatIssued as upsertSeatIssued, listAuditForCode } from "../lib/licenseStore.js";
import {
  TIER_LABEL, describeChanges, normalizeTier, resolveEntitlement, validateEntitlementEdit,
} from "../lib/licenseEntitlement.js";
import {
  describeReleaseChanges, findRelease, insertRelease, listReleases, updateRelease, validateRelease,
} from "../lib/nexgeomReleases.js";
import { findReturnRequest, setReturnState } from "../lib/licenseReturns.js";
import { issuePracticeOrder } from "../lib/practiceLicenseIssue.js";
import { prepareCertificate, sendCertificate } from "../lib/certificateEmail.js";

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
      db.collection("license_seats").find({ deletedAt: null }, { projection: { _id: 0, seatId: 1, codeBody: 1, machineId: 1, kind: 1, tier: 1, expires: 1, activatedAt: 1, updatedAt: 1 } }).sort({ updatedAt: -1 }).limit(100).toArray(),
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
  orders: { collection: "license_orders", sort: "createdAt", projection: { _id: 0, orderId: 1, state: 1, tierLabel: 1, kind: 1, qty: 1, amount: 1, createdAt: 1, paidAt: 1, buyer: 1, licenseCodes: 1, licenseTier: 1, licenseKind: 1, licenseExpires: 1, productYear: 1, issueError: 1, certificateSentAt: 1, certificateSentTo: 1, certificateSendingAt: 1 } },
  practiceOrders: { collection: "license_practice_orders", sort: "createdAt", projection: { paymentKey: 0 } },
  licenses: { collection: "license_seats", sort: "updatedAt", projection: { _id: 0, seatId: 1, codeBody: 1, machineId: 1, kind: 1, tier: 1, expires: 1, activatedAt: 1, updatedAt: 1 } },
  revocations: { collection: "license_revocations", sort: "revokedAt" },
  // 라이선스 변경 이력 — 발급·등록·반납·관리자 수정(이전 값 → 새 값). 지우지 않는다.
  history: { collection: "license_audit", sort: "at", projection: { _id: 0 } },
  // 강제 리턴 신청 — NEXGEOM 프로그램에서 보낸다(PC 고장·분실). 확인 = 옛 PC 좌석 해제.
  returnRequests: { collection: "license_return_requests", sort: "createdAt", projection: { _id: 0 } },
  // 서비스팩 배포 — 연도별 최신 SP · What's New · 다운로드 링크.
  releases: { collection: "nexgeom_releases", sort: "updatedAt" },
  // 홈페이지 다운로드 신청 — 업체명·이름·연락처·이메일·회사 주소(필수).
  downloadRequests: { collection: "nexgeom_download_requests", sort: "createdAt", projection: { _id: 0 } },
};
const ADMIN_PAGE_SIZE = 20;
const practiceLicenseStages = [
  { $match: { "practiceCodes.0": { $exists: true } } },
  { $unwind: { path: "$practiceCodes", includeArrayIndex: "codeIndex" } },
  { $set: { override: { $first: { $filter: {
    input: { $objectToArray: { $ifNull: ["$licenseEdits", {}] } }, as: "edit", cond: { $eq: ["$$edit.k", "$practiceCodes"] },
  } } } } },
  { $project: {
    _id: 1, code: "$practiceCodes", kind: { $ifNull: ["$override.v.kind", "$period"] },
    tier: { $ifNull: ["$override.v.tier", "$plan"] }, buyer: { $ifNull: ["$override.v.buyer", "$buyer"] }, maintenance: 1,
    practice: { $literal: true }, orderId: "$_id",
    sortTime: { $convert: { input: { $ifNull: ["$issuedAt", { $ifNull: ["$paidAt", "$createdAt"] }] }, to: "date", onError: null, onNull: null } },
  } },
];
async function countPracticeLicenses(db) {
  const rows = await db.collection("license_practice_orders").aggregate([
    { $match: { practiceCodes: { $type: "array" }, "practiceCodes.0": { $exists: true } } },
    { $group: { _id: null, count: { $sum: { $size: "$practiceCodes" } } } },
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
    const spec = adminLists[section];
    const scoped = req.query.code !== undefined;
    if (scoped && !["revocations", "returnRequests"].includes(section)) {
      return res.status(400).json({ message: "이 목록에는 라이선스 필터를 사용할 수 없습니다." });
    }
    const codeBody = scoped && typeof req.query.code === "string" ? normalizeBody(req.query.code) : "";
    if (scoped && !codeBody) return res.status(400).json({ message: "라이선스 코드를 확인해 주세요." });
    const filter = scoped ? { codeBody } : {};
    const entries = req.query.includeTotals === "0" ? [[section, spec]] : Object.entries(adminLists);
    const getTotals = Promise.all(entries.map(async ([key, list]) => {
      const query = key === "licenses" ? { deletedAt: null } : key === section ? filter : {};
      const options = Object.keys(query).length ? {} : { hint: "_id_" };
      const count = db.collection(list.collection).countDocuments(query, options);
      if (key !== "licenses") return [key, await count];
      const [seats, practice] = await Promise.all([count, countPracticeLicenses(db)]);
      return [key, seats + practice];
    }));
    const options = spec.projection ? { projection: spec.projection } : {};
    async function findPage(page) {
      let items;
      if (section === "licenses") {
        items = await db.collection("license_seats").aggregate([
          { $match: { deletedAt: null } },
          { $project: {
            seatId: 1, codeBody: 1, machineId: 1, kind: 1, tier: 1, expires: 1, activatedAt: 1, updatedAt: 1, buyer: 1,
            productYear: 1, note: 1, issuedAt: 1,
            sortTime: { $convert: { input: "$updatedAt", to: "date", onError: null, onNull: null } },
          } },
          { $unionWith: { coll: "license_practice_orders", pipeline: practiceLicenseStages } },
          { $sort: { sortTime: -1, _id: -1, code: 1 } },
          { $skip: (page - 1) * ADMIN_PAGE_SIZE },
          { $limit: ADMIN_PAGE_SIZE },
        ]).toArray();
        items = items.map((s) => ({ ...s, code: s.practice ? s.code : s.codeBody ? formatDisplay(s.codeBody) : null, codeBody: undefined }));
      } else {
        items = await db.collection(spec.collection).find(filter, options)
          .sort({ [spec.sort]: -1, _id: -1 }).skip((page - 1) * ADMIN_PAGE_SIZE).limit(ADMIN_PAGE_SIZE).toArray();
      }
      return items;
    }
    const [counts, firstPage] = await Promise.all([getTotals, requestedPage === 1 ? findPage(1) : null]);
    const totals = Object.fromEntries(counts);
    const total = totals[section];
    const totalPages = Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE));
    const page = Math.min(requestedPage, totalPages);
    let items = firstPage ?? await findPage(page);
    if (section === "returnRequests") {
      const codes = [...new Set(items.map((r) => r.codeBody).filter(Boolean))];
      const seats = codes.length ? await db.collection("license_seats").find(
        { codeBody: { $in: codes }, machineId: { $nin: [null, ""] } },
        { projection: { _id: 0, codeBody: 1, machineId: 1, activatedAt: 1 } }).toArray() : [];
      items = items.map((r) => ({ ...r, codeBody: undefined, boundSeats: seats.filter((x) => x.codeBody === r.codeBody).map((x) => ({ machineId: x.machineId, activatedAt: x.activatedAt })) }));
    }
    if (section === "releases") items = items.map((r) => ({ ...r, id: String(r._id), _id: undefined }));
    if (section === "revocations") items = items.map((r) => ({ code: r.codeBody ? formatDisplay(r.codeBody) : null, machineId: r.machineId, revokedAt: r.revokedAt, reason: r.reason }));
    res.json({ section, page, pageSize: ADMIN_PAGE_SIZE, total, totalPages, totals, items });
  } catch {
    res.status(503).json({ message: "관리 목록을 불러오지 못했습니다." });
  }
});

router.post("/orders/:orderId/send-certificate", async (req, res) => {
  const orders = req.adminDb.collection("license_orders");
  let claimed = false;
  try {
    const order = await orders.findOne({ orderId: req.params.orderId });
    if (!order || order.state !== "paid" || !order.licenseCodes?.length) return res.status(404).json({message:"발급된 주문을 찾을 수 없습니다."});
    if (!order.buyer?.company || !order.buyer?.address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(order.buyer?.email || "")) return res.status(400).json({message:"주문의 회사명·주소·이메일을 확인해 주세요."});
    if (!process.env.EMAIL_USER?.trim() || !process.env.EMAIL_PASS?.trim()) return res.status(503).json({message:"메일 서버 설정이 없습니다."});
    const retry = req.body?.retry === true;
    if ((order.certificateSentAt || order.certificateSendingAt) && !retry) return res.status(409).json({message:"다시 보내기를 선택해 주세요."});
    if (order.certificateSendingAt && Date.now() - Date.parse(order.certificateSendingAt) < 120000) return res.status(409).json({message:"발송이 진행 중입니다. 잠시 후 다시 시도해 주세요."});
    const message = await prepareCertificate(order);
    const lock = await orders.updateOne({ _id: order._id, certificateSentAt: order.certificateSentAt || {$exists:false}, certificateSendingAt: order.certificateSendingAt || {$exists:false} }, {$set:{certificateSendingAt:new Date().toISOString()}});
    if (!lock.matchedCount) return res.status(409).json({message:"이미 보냈거나 발송 결과를 확인해야 합니다."});
    claimed = true;
    await sendCertificate(order, message);
    const sentAt = new Date().toISOString();
    await orders.updateOne({_id:order._id}, {$set:{certificateSentAt:sentAt,certificateSentTo:order.buyer.email,certificateSentBy:req.admin.userId},$push:{certificateSendHistory:{at:sentAt,to:order.buyer.email,by:req.admin.userId}},$unset:{certificateSendingAt:""}});
    return res.json({ok:true,sentAt});
  } catch (error) {
    console.error("certificate send:", error?.message);
    return res.status(503).json({message:claimed ? "발송 결과를 확인하지 못했습니다. 메일 발송함을 확인해 주세요." : "인증서를 보내지 못했습니다."});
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

const BUYER_FIELDS = {
  name: "담당자", email: "이메일", company: "업체명", address: "업체 주소",
  phone: "연락처", businessNumber: "사업자등록번호", representative: "대표자", industry: "분야",
};
const isCertificateEmail = (email) => typeof email === "string" && email.length <= 254
  && /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(email);
const certificateInProgress = (row) => Date.now() - Date.parse(row.certificateSendingAt) < 120_000;
function readBuyer(raw, partial = false) {
  if (raw == null) return { buyer: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "고객 정보를 확인해 주세요." };
  const buyer = {};
  for (const key of Object.keys(BUYER_FIELDS)) {
    if (partial && !Object.hasOwn(raw, key)) continue;
    if (raw[key] != null && typeof raw[key] !== "string") return { error: "고객 정보를 확인해 주세요." };
    buyer[key] = String(raw[key] || "").trim();
    if (buyer[key].length > ({ address: 200, email: 254 }[key] || 100)) return { error: "고객 정보가 너무 깁니다." };
  }
  if (buyer.email && !isCertificateEmail(buyer.email)) return { error: "이메일을 확인해 주세요." };
  return { buyer };
}

/** 실제 라이선스 발급 — 등급·제품 연도·종류·만료일을 정해 코드 N개. 고객은 이 코드로 NEXGEOM 에 등록한다. */
router.post("/licenses/issue", async (req, res) => {
  const b = req.body || {};
  const tier = normalizeTier(b.tier);
  const kind = String(b.kind || "").toLowerCase();
  const productYear = Number(b.productYear ?? DEFAULT_PRODUCT_YEAR);
  const quantity = Number(b.quantity ?? 1);
  const expires = kind === "term" ? String(b.expires || "").trim() : null;
  if (!tier) return res.status(400).json({ message: "등급(Lite·STD·Pro)을 골라 주세요." });
  if (kind !== "perpetual" && kind !== "term") return res.status(400).json({ message: "종류(영구·기간제)를 골라 주세요." });
  if (!Number.isInteger(productYear) || productYear < MIN_PRODUCT_YEAR || productYear > MAX_PRODUCT_YEAR)
    return res.status(400).json({ message: "제품 연도를 확인해 주세요." });
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) return res.status(400).json({ message: "수량은 1~50 입니다." });
  if (kind === "term" && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(new Date(`${expires}T00:00:00Z`).getTime())))
    return res.status(400).json({ message: "기간제는 만료일(YYYY-MM-DD)이 필요합니다." });
  const { buyer, error } = readBuyer(b.buyer);
  if (error) return res.status(400).json({ message: error });
  const note = String(b.note || "").trim().slice(0, 300);
  try {
    const codes = [];
    const now = utcNowIso();
    for (let i = 0; i < quantity; i++) {
      const code = issueFloating(kind, expires ? new Date(`${expires}T00:00:00Z`) : null, productYear);
      const parsed = parseCode(code);
      await upsertSeatIssued({ codeBody: parsed.body, kind, expires, tier, productYear, buyer, note, issuedBy: req.admin.userId, updatedAt: now });
      await writeAuditStrict("issue", {
        license_code: parsed.display, tier, product_year: productYear, kind, expires, note, by: req.admin.userId,
        changes: [{ field: "issue", label: "발급", from: "—", to: `NEXGEOM ${productYear} ${TIER_LABEL[tier]} · ${kind === "perpetual" ? "영구" : `기간제 ~${expires}`}` }],
      });
      codes.push(parsed.display);
    }
    return res.json({ ok: true, codes });
  } catch (e) {
    return res.status(503).json({ message: `라이선스를 발급하지 못했습니다. ${String(e?.message || "")}`.trim() });
  }
});

async function loadLicense(db, rawCode, recordId, options) {
  const body = normalizeBody(String(rawCode || ""));
  if (!body) return { status: 400, message: "라이선스 코드를 확인해 주세요." };
  let parsed;
  try { parsed = parseCode(body); } catch { return { status: 400, message: "올바른 NEXGEOM 라이선스 코드가 아닙니다." }; }
  const selector = { codeBody: body, deletedAt: null };
  if (recordId !== undefined) {
    if (typeof recordId !== "string" || !recordId || recordId.length > 100) {
      return { status: 400, message: "라이선스 발급 건을 확인해 주세요." };
    }
    selector._id = /^[a-f0-9]{24}$/i.test(recordId) ? { $in: [new ObjectId(recordId), recordId] } : recordId;
  }
  const row = await db.collection("license_seats").findOne(selector, options);
  if (!row) return { status: 404, message: "이 코드의 라이선스 기록이 없습니다." };
  return { body, parsed, row, ent: resolveEntitlement(parsed, row) };
}

router.patch("/licenses/:code/customer", async (req, res) => {
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (!reason || reason.length > 300) {
    return res.status(400).json({ message: "변경 사유를 1~300자로 적어 주세요." });
  }
  if (!req.body?.recordId || !req.body?.buyer) {
    return res.status(400).json({ message: "발급 건과 고객 정보를 확인해 주세요." });
  }
  const { buyer, error } = readBuyer(req.body.buyer, true);
  if (error) return res.status(400).json({ message: error });
  const db = req.adminDb;
  try {
    const result = await db.client.withSession((session) => session.withTransaction(async () => {
      const license = await loadLicense(db, req.params.code, req.body.recordId, { session });
      if (license.status) return license;
      const { row, parsed } = license;
      if ((row.buyerRevision || null) !== (req.body.buyerRevision || null)) {
        return { status: 409, message: "다른 곳에서 고객 정보가 변경되었습니다. 상세 창을 다시 열어 확인해 주세요." };
      }
      if (certificateInProgress(row)) {
        return { status: 409, message: "인증서 발송이 진행 중입니다. 잠시 후 수정해 주세요." };
      }
      const changes = Object.entries(buyer).flatMap(([field, to]) => {
        const from = row.buyer?.[field] ?? "";
        return from === to ? [] : [{ field, label: BUYER_FIELDS[field], from: from || "—", to: to || "—" }];
      });
      if (!changes.length) return { status: 400, message: "바뀐 고객 정보가 없습니다." };
      const nextBuyer = { ...row.buyer, ...buyer };
      const buyerRevision = randomUUID();
      const at = utcNowIso();
      const event = {
        action: "customer-edit", license_code: parsed.display, recordId: String(row._id),
        changes, reason, by: req.admin.userId, at,
      };
      await db.collection("license_seats").updateOne({ _id: row._id }, {
        $set: { buyer: nextBuyer, buyerRevision, updatedAt: at },
      }, { session });
      await db.collection("license_audit").insertOne({ ...event }, { session });
      return { buyer: nextBuyer, buyerRevision, event };
    }));
    if (result.status) return res.status(result.status).json({ message: result.message });
    return res.json({ ok: true, ...result });
  } catch {
    return res.status(503).json({ message: "고객 정보를 저장하지 못했습니다." });
  }
});

export function createLicenseCertificateHandler({ prepare = prepareCertificate, deliver = sendCertificate } = {}) {
  return async (req, res) => {
    if (!req.body?.recordId) return res.status(400).json({ message: "라이선스 발급 건을 확인해 주세요." });
    let claimed = false;
    try {
      const db = req.adminDb;
      const license = await loadLicense(db, req.params.code, req.body.recordId);
      if (license.status) return res.status(license.status).json({ message: license.message });
      const { row, parsed, ent } = license;
      const buyer = row.buyer;
      if (!buyer?.company || !buyer?.address || !isCertificateEmail(buyer?.email)) {
        return res.status(400).json({ message: "고객 정보에 업체명·업체 주소·이메일을 입력해 주세요." });
      }
      if (req.body.expectedEmail !== buyer.email) {
        return res.status(409).json({ message: "저장된 수신 이메일이 변경되었습니다. 상세 창을 다시 열어 확인해 주세요." });
      }
      if (!process.env.EMAIL_USER?.trim() || !process.env.EMAIL_PASS?.trim()) {
        return res.status(503).json({ message: "메일 서버 설정이 없습니다." });
      }
      if (certificateInProgress(row)) return res.status(409).json({ message: "발송이 진행 중입니다. 잠시 후 다시 시도해 주세요." });
      if ((row.certificateSentAt || row.certificateSendingAt) && req.body.retry !== true) {
        return res.status(409).json({ message: "다시 보내기를 선택해 주세요." });
      }
      const certificate = {
        buyer, productYear: ent.productYear, licenseTier: ent.tier,
        licenseKind: ent.kind, licenseExpires: ent.expires, licenseCodes: [parsed.display],
      };
      const message = await prepare(certificate);
      const seats = db.collection("license_seats");
      const startedAt = utcNowIso();
      const lock = await seats.updateOne({
        _id: row._id, updatedAt: row.updatedAt ?? null,
        buyerRevision: row.buyerRevision ?? null,
        certificateSentAt: row.certificateSentAt ?? null,
        certificateSendingAt: row.certificateSendingAt ?? null,
      }, { $set: { certificateSendingAt: startedAt } });
      if (!lock.matchedCount) return res.status(409).json({ message: "고객 정보나 발송 상태가 변경되었습니다. 다시 확인해 주세요." });
      claimed = true;
      await deliver(certificate, message);
      const sentAt = utcNowIso();
      const result = await seats.updateOne({ _id: row._id, certificateSendingAt: startedAt }, {
        $set: { certificateSentAt: sentAt, certificateSentTo: buyer.email, certificateSentBy: req.admin.userId },
        $push: { certificateSendHistory: { at: sentAt, to: buyer.email, by: req.admin.userId } },
        $unset: { certificateSendingAt: "" },
      });
      if (!result.matchedCount) throw new Error("certificate send record changed");
      return res.json({ ok: true, sentAt, sentTo: buyer.email });
    } catch (error) {
      console.error("license certificate:", error?.name);
      return res.status(503).json({ message: claimed ? "발송 결과를 확인하지 못했습니다. 메일 발송함을 확인해 주세요." : "인증서를 보내지 못했습니다." });
    }
  };
}

router.post("/licenses/:code/send-certificate", createLicenseCertificateHandler());

/** 라이선스 하나 — 지금 자격 + 이력(최신 먼저). */
router.get("/licenses/:code", async (req, res) => {
  try {
    const r = await loadLicense(req.adminDb, req.params.code, req.query.recordId);
    if (r.status) return res.status(r.status).json({ message: r.message });
    const [history, seats] = await Promise.all([
      listAuditForCode(r.parsed.display),
      req.adminDb.collection("license_seats").find(
        { codeBody: r.body, deletedAt: null }, { projection: { _id: 0, machineId: 1, activatedAt: 1 } },
      ).toArray(),
    ]);
    const recordId = String(r.row._id);
    const recordHistory = history.filter((entry) => !entry.recordId || entry.recordId === recordId);
    const issuedEvent = recordHistory.find((entry) => entry.action === "issue" || entry.action === "issue-by-order");
    return res.json({
      recordId, buyerRevision: r.row.buyerRevision || null,
      certificateSentAt: r.row.certificateSentAt || null, certificateSentTo: r.row.certificateSentTo || null,
      certificateSendingAt: r.row.certificateSendingAt || null,
      seatCount: seats.length,
      boundSeats: seats.filter((seat) => seat.machineId),
      issuedAt: r.row.issuedAt || issuedEvent?.at || r.row.updatedAt || null,
      code: r.parsed.display,
      entitlement: { ...r.ent, tierLabel: TIER_LABEL[r.ent.tier] },
      codeDefaults: { kind: r.parsed.kind, expires: r.parsed.expires, productYear: r.parsed.product_year },
      machineId: r.row.machineId || null, activatedAt: r.row.activatedAt || null,
      buyer: r.row.buyer || null, note: r.row.note || "",
      history: recordHistory.map(({ _id, ...h }) => h),
    });
  } catch { return res.status(503).json({ message: "라이선스를 불러오지 못했습니다." }); }
});

/**
 * 자격 수정 — 등급(Lite→STD→Pro, 내리기도 가능)·제품 연도(2027→2028)·종류(기간제↔영구)·만료일·메모.
 * 고객은 코드를 바꾸지 않는다. NEXGEOM 이 다음 실행 때 /v1/status 로 새 자격을 받아 간다.
 * 바뀐 항목은 이전 값 → 새 값, 사유, 관리자와 함께 license_audit 에 남는다(이력이 남지 않으면 수정도 하지 않는다).
 */
router.patch("/licenses/:code", async (req, res) => {
  try {
    const r = await loadLicense(req.adminDb, req.params.code);
    if (r.status) return res.status(r.status).json({ message: r.message });
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ message: "수정 사유를 적어 주세요 (이력에 남습니다)." });
    if (reason.length > 300) return res.status(400).json({ message: "수정 사유는 300자 이내입니다." });
    const before = { ...r.ent, note: r.row.note || "" };
    const v = validateEntitlementEdit(req.body || {}, r.ent);
    if (v.error) return res.status(400).json({ message: v.error });
    const changes = describeChanges(before, v.fields);
    if (!changes.length) return res.status(400).json({ message: "바뀐 항목이 없습니다." });
    const now = utcNowIso();
    // 먼저 이력을 남긴다 — 이력 없이 자격만 바뀌는 일이 없게.
    await writeAuditStrict("edit", {
      license_code: r.parsed.display,
      before: { tier: before.tier, product_year: before.productYear, kind: before.kind, expires: before.expires, note: before.note },
      after: { tier: v.fields.tier, product_year: v.fields.productYear, kind: v.fields.kind, expires: v.fields.expires, note: v.fields.note ?? before.note },
      changes, reason, by: req.admin.userId,
    });
    // 한 코드에 좌석이 여러 개일 수 있다 — 같은 코드의 모든 좌석 자격을 함께 바꾼다.
    const result = await req.adminDb.collection("license_seats").updateMany(
      { codeBody: r.body, deletedAt: null },
      { $set: { ...v.fields, updatedAt: now, entitlementEditedAt: now, entitlementEditedBy: req.admin.userId } },
    );
    if (!result.matchedCount) return res.status(409).json({ message: "라이선스 상태가 변경되었습니다. 새로고침해 주세요." });
    return res.json({ ok: true, code: r.parsed.display, entitlement: { ...v.next, tierLabel: TIER_LABEL[v.next.tier] }, changes });
  } catch { return res.status(503).json({ message: "라이선스를 수정하지 못했습니다." }); }
});

async function changeLicense(req, res) {
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (!reason || reason.length > 300) return res.status(400).json({ message: "사유를 1~300자로 입력해 주세요." });
  const practice = req.route.path === "/practice-licenses/:code";
  const deleting = req.method === "DELETE";
  const code = req.params.code;
  if (practice && !/^TEST-[A-F0-9-]{36}$/.test(code)) return res.status(400).json({ message: "연습 코드를 확인해 주세요." });
  if (!practice && !req.body.recordId) return res.status(400).json({ message: "발급 건을 선택해 주세요." });
  const db = req.adminDb;
  try {
    const result = await db.client.withSession((session) => session.withTransaction(async () => {
      const at = utcNowIso();
      const event = { action: deleting ? "delete" : "edit", by: req.admin.userId, at, reason, practice, license_code: code };
      let changed;
      if (practice) {
        const orders = db.collection("license_practice_orders");
        const order = await orders.findOne({ practiceCodes: code }, { session });
        if (!order) return { status: 404, message: "연습 코드를 찾을 수 없습니다." };
        const key = `licenseEdits.${code}`;
        let update;
        if (deleting) {
          update = { $pull: { practiceCodes: code }, $unset: { [key]: "" } };
        } else {
          const { tier, kind } = req.body;
          const { buyer, error } = readBuyer(req.body.buyer, true);
          if (error || !["Lite", "Standard", "Pro"].includes(tier) || !["perpetual", "yearly", "monthly"].includes(kind))
            return { status: 400, message: error || "등급과 종류를 확인해 주세요." };
          const previous = order.licenseEdits?.[code] || { tier: order.plan, kind: order.period, buyer: order.buyer };
          const next = { tier, kind, buyer: { ...previous.buyer, ...buyer } };
          event.changes = Object.entries({ tier: "등급", kind: "종류", ...BUYER_FIELDS }).flatMap(([field, label]) => {
            const from = previous[field] ?? previous.buyer?.[field] ?? "";
            const to = next[field] ?? next.buyer[field] ?? "";
            return from === to ? [] : [{ field, label, from, to }];
          });
          if (!event.changes.length) return { status: 400, message: "바뀐 항목이 없습니다." };
          update = { $set: { [key]: next } };
        }
        changed = await orders.updateOne({ _id: order._id, practiceCodes: code }, update, { session });
      } else {
        const license = await loadLicense(db, code, req.body.recordId, { session });
        if (license.status) return license;
        const { row, parsed } = license;
        if (certificateInProgress(row)) return { status: 409, message: "인증서 발송이 진행 중입니다." };
        event.recordId = String(row._id);
        event.license_code = parsed.display;
        event.machine_id = row.machineId;
        // Keep the deleted slot so legacy activation cannot recreate the last seat.
        changed = await db.collection("license_seats").updateOne(
          { _id: row._id, deletedAt: null },
          { $set: { deletedAt: at, deletedBy: event.by, deleteReason: reason, updatedAt: at, machineId: null, activatedAt: null } },
          { session },
        );
        if (row.machineId) await db.collection("license_revocations").updateOne(
          { codeBody: row.codeBody, machineId: row.machineId },
          { $set: { revokedAt: at, reason: "admin_delete" } }, { upsert: true, session },
        );
      }
      if (!changed.matchedCount) throw new Error("License changed");
      await db.collection("license_audit").insertOne(event, { session });
      return { ok: true };
    }));
    if (result.status) return res.status(result.status).json({ message: result.message });
    return res.json(result);
  } catch {
    return res.status(503).json({ message: "라이선스 변경을 저장하지 못했습니다." });
  }
}
router.delete("/licenses/:code", changeLicense);
router.patch("/practice-licenses/:code", changeLicense);
router.delete("/practice-licenses/:code", changeLicense);

/** 서비스팩 등록 — 같은 연도·SP 는 하나만. 공개하면 그 연도 NEXGEOM 이 다음 실행 때 알림을 띄운다. */
router.post("/releases", async (req, res) => {
  const v = validateRelease(req.body || {}, false);
  if (v.error) return res.status(400).json({ message: v.error });
  try {
    const now = utcNowIso();
    const doc = await insertRelease({ ...v.fields, createdAt: now, updatedAt: now, updatedBy: req.admin.userId });
    await writeAuditStrict("release-create", {
      release: `NEXGEOM ${doc.productYear} SP${doc.sp}`, by: req.admin.userId,
      changes: describeReleaseChanges({}, v.fields),
    });
    return res.json({ ok: true, id: String(doc._id) });
  } catch (e) {
    if (String(e?.code) === "11000") return res.status(409).json({ message: "같은 연도·SP 가 이미 등록되어 있습니다 — 그 줄을 수정해 주세요." });
    return res.status(503).json({ message: "버전을 등록하지 못했습니다." });
  }
});

/** 서비스팩 수정 — 바뀐 칸만. 이력(license_audit, release-edit)에 이전 → 새 값이 남는다. */
router.patch("/releases/:id", async (req, res) => {
  try {
    const before = await findRelease(req.params.id);
    if (!before) return res.status(404).json({ message: "버전을 찾을 수 없습니다." });
    const v = validateRelease(req.body || {}, true);
    if (v.error) return res.status(400).json({ message: v.error });
    const merged = { ...before, ...v.fields };
    if (merged.published && !merged.downloadUrl) return res.status(400).json({ message: "공개하려면 다운로드 링크가 필요합니다." });
    const changes = describeReleaseChanges(before, v.fields);
    if (!changes.length) return res.status(400).json({ message: "바뀐 항목이 없습니다." });
    await writeAuditStrict("release-edit", {
      release: `NEXGEOM ${merged.productYear} SP${merged.sp}`, by: req.admin.userId, changes,
      reason: String(req.body?.reason || "").trim().slice(0, 300),
    });
    await updateRelease(req.params.id, { ...v.fields, updatedAt: utcNowIso(), updatedBy: req.admin.userId });
    return res.json({ ok: true, changes });
  } catch (e) {
    if (String(e?.code) === "11000") return res.status(409).json({ message: "같은 연도·SP 가 이미 있습니다." });
    return res.status(503).json({ message: "버전을 수정하지 못했습니다." });
  }
});

/**
 * 강제 리턴 확인 — 신청한 코드에 묶인 **옛 PC** 좌석을 풀고 그 PC 에 회수 표시를 남긴다.
 * 신청은 보통 새 PC 에서 오므로 신청 PC 가 아니라 다른 PC 를 푼다. 등록 PC 가 여럿이면 machineId 로 고른다.
 * 그 뒤 고객은 새 PC 에서 같은 코드로 다시 인증할 수 있다.
 */
router.post("/return-requests/:ticket/approve", async (req, res) => {
  try {
    const ticket = String(req.params.ticket || "").trim();
    const row = await findReturnRequest(ticket);
    if (!row) return res.status(404).json({ message: "신청을 찾을 수 없습니다." });
    if (row.state !== "received") return res.status(409).json({ message: `이미 처리된 신청입니다 (${row.state}).` });
    const seatsCol = req.adminDb.collection("license_seats");
    const bound = await seatsCol.find({ codeBody: row.codeBody, machineId: { $nin: [null, ""] } }).toArray();
    const chosen = normalizeMachineId(req.body?.machineId || "");
    let target = null;
    if (chosen) target = bound.find((x) => x.machineId === chosen) || null;
    else {
      const others = bound.filter((x) => x.machineId !== row.machineId);
      if (others.length === 1) target = others[0];
      else if (bound.length === 1) target = bound[0];
    }
    const now = utcNowIso();
    if (!target && bound.length > 1) return res.status(400).json({ message: "이 코드에 등록된 PC 가 여러 대입니다 — 풀 PC 를 골라 주세요.", boundSeats: bound.map((x) => ({ machineId: x.machineId, activatedAt: x.activatedAt })) });
    if (target) {
      await req.adminDb.collection("license_revocations").updateOne(
        { codeBody: row.codeBody, machineId: target.machineId },
        { $set: { revokedAt: now, reason: `return_request:${ticket}` } },
        { upsert: true },
      );
      await seatsCol.updateOne({ _id: target._id }, { $set: { machineId: null, activatedAt: null, updatedAt: now } });
    }
    await setReturnState(ticket, "forced_return", { approvedAt: now, approvedBy: req.admin.userId, releasedMachineId: target?.machineId || null });
    await writeAuditStrict("return-approve", {
      ticket, license_code: row.licenseCode, machine_id: target?.machineId || null, by: req.admin.userId,
      reason: target ? "강제 리턴 확인 — 좌석 해제" : "강제 리턴 확인 — 이미 비어 있음",
    });
    return res.json({ ok: true, ticket, releasedMachineId: target?.machineId || null });
  } catch { return res.status(503).json({ message: "강제 리턴을 처리하지 못했습니다." }); }
});

router.post("/return-requests/:ticket/reject", async (req, res) => {
  try {
    const ticket = String(req.params.ticket || "").trim();
    const row = await findReturnRequest(ticket);
    if (!row) return res.status(404).json({ message: "신청을 찾을 수 없습니다." });
    if (row.state !== "received") return res.status(409).json({ message: `이미 처리된 신청입니다 (${row.state}).` });
    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    if (!reason) return res.status(400).json({ message: "반려 사유를 적어 주세요." });
    await setReturnState(ticket, "rejected", { rejectedAt: utcNowIso(), rejectedBy: req.admin.userId, rejectReason: reason });
    await writeAuditStrict("return-reject", { ticket, license_code: row.licenseCode, reason, by: req.admin.userId });
    return res.json({ ok: true, ticket });
  } catch { return res.status(503).json({ message: "반려하지 못했습니다." }); }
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
