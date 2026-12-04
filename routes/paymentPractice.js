import { Router } from "express";
import { randomUUID } from "node:crypto";
import { getDb } from "../lib/mongo.js";
import { licensePrices, maintenanceOptions, calculateOrder, maintenancePeriod } from "../lib/nexgeomCatalog.js";
import { issueOrderLicenses } from "../lib/nexgeomOrderIssue.js";
import { sendLicenseCodesEmail } from "../lib/licenseMail.js";

/**
 * NEXGEOM 구매 결제 (/nexgeom-order) — 토스 결제위젯.
 *
 * 결제 모드는 토스 키가 정한다 (2026-12-03):
 *   live_gck_ / live_gsk_ → **실결제** — 주문은 license_orders, 승인되면 실제 라이선스 코드를 바로 발급(수량만큼)하고 메일로도 보낸다.
 *   test_gck_ / test_gsk_ → **테스트 결제** — 예전처럼 license_practice_orders, 출금 없음, 코드는 관리자가 연습용으로 발행.
 * 키가 섞이거나 없으면 결제창을 열지 않는다. 화면은 /config 의 mode 로 테스트 안내를 보일지 정한다.
 */
export function paymentMode() {
  const c = process.env.TOSS_CLIENT_KEY || "";
  const s = process.env.TOSS_SECRET_KEY || "";
  if (c.startsWith("live_gck_") && s.startsWith("live_gsk_")) return "live";
  if (c.startsWith("test_gck_") && s.startsWith("test_gsk_")) return "test";
  return null;
}

const totalOf = (order) => (typeof order.amount === "number" ? order.amount : order.amount?.total);
const ORDER_LABEL = { perpetual: "영구", yearly: "연간", monthly: "월간" };

export function createPaymentPracticeRouter({
  database = getDb, tossFetch = fetch, issueLicenses = issueOrderLicenses, sendCodesMail = sendLicenseCodesEmail,
} = {}) {
const router = Router();
router.get("/catalog", (_req, res) => res.json({ licensePrices, maintenanceOptions, vatRate: 0.1 }));
router.get("/config", (_req, res) => {
  res.set("Cache-Control", "no-store");
  const mode = paymentMode();
  if (!mode) return res.status(503).json({ error: "결제 키 설정을 확인해 주세요." });
  return res.json({ clientKey: process.env.TOSS_CLIENT_KEY, mode });
});

router.post("/orders", async (req, res) => {
  const mode = paymentMode();
  if (!mode) return res.status(503).json({ error: "결제 키 설정을 확인해 주세요." });
  const live = mode === "live";
  const { plan, period, quantity, maintenance = "none", buyer: input } = req.body || {};
  let pricing;
  try { pricing = calculateOrder({ plan, period, quantity, maintenance }); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  const fields = ["name", "email", "company", "address", "phone", "representative", "industry", "businessNumber"];
  if (!input || typeof input !== "object") return res.status(400).json({ error: "구매자 정보를 입력해 주세요." });
  const buyer = {};
  for (const key of fields) {
    if (input[key] != null && typeof input[key] !== "string") return res.status(400).json({ error: "구매자 정보를 확인해 주세요." });
    buyer[key] = String(input[key] || "").trim();
    if (buyer[key].length > (key === "address" ? 200 : 100)) return res.status(400).json({ error: "구매자 정보가 너무 깁니다." });
  }
  if (["name", "email", "company", "address", "phone"].some((key) => !buyer[key]) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer.email))
    return res.status(400).json({ error: "필수 구매자 정보와 이메일을 확인해 주세요." });
  const orderId = randomUUID();
  if (buyer.businessNumber) {
    if (!/^[0-9-]+$/.test(buyer.businessNumber) || buyer.businessNumber.replace(/-/g, "").length !== 10)
      return res.status(400).json({ error: "사업자번호는 숫자 10자리로 입력해 주세요." });
    buyer.businessNumber = buyer.businessNumber.replace(/-/g, "");
  }
  const amount = pricing.total;
  const maint = { option: maintenance, label: maintenanceOptions[maintenance].label, years: maintenanceOptions[maintenance].years, supply: pricing.maintenanceSupply };
  try {
    const db = await database();
    if (live) {
      await db.collection("license_orders").insertOne({
        _id: orderId, orderId, plan, period, quantity, maintenance: maint, pricing, buyer, createdAt: new Date(), state: "pending",
        // 관리 화면 「NEXGEOM 주문」 표가 읽는 칸
        tierLabel: plan, kind: ORDER_LABEL[period], qty: quantity, amount: { supply: pricing.supply, vat: pricing.vat, total: amount },
      });
      return res.json({ orderId, amount, orderName: `NEXGEOM ${plan} ${ORDER_LABEL[period]} 라이선스 ${quantity}개` });
    }
    await db.collection("license_practice_orders").insertOne({ _id: orderId, amount, plan, period, quantity, maintenance: maint, pricing, buyer, createdAt: new Date(), state: "pending", test: true });
    return res.json({ orderId, amount, orderName: `NEXGEOM ${plan} 테스트 결제` });
  } catch {
    return res.status(503).json({ error: "주문 저장소에 연결하지 못했습니다." });
  }
});

router.post("/confirm", async (req, res) => {
  const mode = paymentMode();
  if (!mode) return res.status(503).json({ error: "결제 키 설정을 확인해 주세요." });
  const live = mode === "live";
  const { orderId, paymentKey, amount } = req.body || {};
  if (typeof orderId !== "string" || !/^[a-f0-9-]{36}$/.test(orderId) || typeof paymentKey !== "string" || paymentKey.length < 1 || paymentKey.length > 200)
    return res.status(400).json({ error: "주문 정보가 올바르지 않습니다." });
  let collection;
  try { collection = (await database()).collection(live ? "license_orders" : "license_practice_orders"); }
  catch { return res.status(503).json({ error: "주문 저장소에 연결하지 못했습니다." }); }
  let order;
  try { order = await collection.findOne({ _id: orderId }); }
  catch { return res.status(503).json({ error: "주문을 불러오지 못했습니다." }); }
  if (!order || Date.now() - new Date(order.createdAt).getTime() > 86400000 || totalOf(order) !== Number(amount))
    return res.status(400).json({ error: "주문 또는 금액이 올바르지 않습니다." });
  if (order.state === "paid" && order.paymentKey === paymentKey)
    return res.json({ ok: true, mode, codes: order.licenseCodes || [] });
  let lock;
  try {
    lock = await collection.findOneAndUpdate(
      { _id: orderId, $or: [{ state: "pending" }, { state: "processing", lockedAt: { $lt: new Date(Date.now() - 120000) }, paymentKey }] },
      { $set: { state: "processing", lockedAt: new Date(), paymentKey } },
      { returnDocument: "after" },
    );
  } catch { return res.status(503).json({ error: "주문 상태를 확인하지 못했습니다." }); }
  if (!lock) return res.status(409).json({ error: "처리 중인 주문입니다." });
  let data;
  try {
    const response = await tossFetch("https://api.tosspayments.com/v1/payments/confirm", {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(process.env.TOSS_SECRET_KEY + ":").toString("base64")}`, "Content-Type": "application/json", "Idempotency-Key": orderId },
      body: JSON.stringify({ orderId, paymentKey, amount: totalOf(order) }),
    });
    data = await response.json();
    if (!response.ok) return res.status(400).json({ error: data.message || "결제 승인에 실패했습니다." });
  } catch {
    return res.status(502).json({ error: "토스 결제 서버와 연결하지 못했습니다. 다시 시도해 주세요." });
  }
  if (data.status !== "DONE" || data.orderId !== orderId || data.totalAmount !== totalOf(order))
    return res.status(409).json({ error: "결제가 완료되지 않았거나 주문 정보가 일치하지 않습니다." });
  const approvedAt = data.approvedAt ? new Date(data.approvedAt) : null;
  const paidAt = approvedAt && !Number.isNaN(approvedAt.getTime()) ? approvedAt : new Date();
  const periodDates = maintenancePeriod(order.maintenance?.option || "none", paidAt);
  let saved;
  try {
    saved = await collection.findOneAndUpdate(
      { _id: orderId, state: "processing", paymentKey },
      { $set: { state: "paid", paidAt, "maintenance.startDate": periodDates.startDate, "maintenance.endDate": periodDates.endDate } },
      { returnDocument: "after" },
    );
  } catch { return res.status(503).json({ error: "주문 상태를 저장하지 못했습니다 — 결제는 승인되었습니다. 고객센터로 연락해 주세요." }); }
  if (!saved) return res.status(409).json({ error: "주문 상태를 확인해 주세요." });
  if (!live) return res.json({ ok: true, mode });

  // 실결제: 실제 라이선스 발급 → 주문에 기록 → 메일(설정돼 있으면). 발급이 실패해도 결제 기록은 남아 관리자가 다시 발급할 수 있다.
  try {
    const issued = await issueLicenses(saved, paidAt);
    await collection.findOneAndUpdate(
      { _id: orderId },
      { $set: { licenseCodes: issued.codes, licenseTier: issued.tier, licenseKind: issued.kind, licenseExpires: issued.expires, productYear: issued.productYear, issuedAt: new Date() } },
      { returnDocument: "after" },
    );
    try {
      await sendCodesMail({
        order: { ...saved, tierLabel: order.plan, kind: issued.kind, months: order.period === "monthly" ? 1 : 12, qty: order.quantity, amount: { supply: order.pricing?.supply, vat: order.pricing?.vat, total: totalOf(order) } },
        codes: issued.codes,
      });
    } catch { /* 메일 실패는 발급을 막지 않는다 */ }
    return res.json({ ok: true, mode, codes: issued.codes, expires: issued.expires, kind: issued.kind });
  } catch {
    await collection.findOneAndUpdate({ _id: orderId }, { $set: { issueError: true } }).catch(() => {});
    return res.json({ ok: true, mode, codes: [], issuePending: true });
  }
});

return router;
}
export default createPaymentPracticeRouter();
