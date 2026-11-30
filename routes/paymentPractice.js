import { Router } from "express";
import { randomUUID } from "node:crypto";
import { getDb } from "../lib/mongo.js";
import { licensePrices, maintenanceOptions, calculateOrder, maintenancePeriod } from "../lib/nexgeomCatalog.js";

const ready = () => (process.env.TOSS_CLIENT_KEY || "").startsWith("test_gck_") &&
  (process.env.TOSS_SECRET_KEY || "").startsWith("test_gsk_");

export function createPaymentPracticeRouter({ database = getDb, tossFetch = fetch } = {}) {
const router = Router();
router.get("/catalog", (_req, res) => res.json({ licensePrices, maintenanceOptions, vatRate: 0.1 }));
router.get("/config", (_req, res) => {
  res.set("Cache-Control", "no-store");
  if (!ready()) return res.status(503).json({ error: "주문서형 테스트 키 설정을 확인해 주세요." });
  return res.json({ clientKey: process.env.TOSS_CLIENT_KEY });
});

router.post("/orders", async (req, res) => {
  if (!ready()) return res.status(503).json({ error: "주문서형 테스트 키 설정을 확인해 주세요." });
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
  try {
    const db = await database();
    await db.collection("license_practice_orders").insertOne({ _id: orderId, amount, plan, period, quantity, maintenance: { option: maintenance, label: maintenanceOptions[maintenance].label, years: maintenanceOptions[maintenance].years, supply: pricing.maintenanceSupply }, pricing, buyer, createdAt: new Date(), state: "pending", test: true });
    return res.json({ orderId, amount, orderName: `NEXGEOM ${plan} 테스트 결제` });
  } catch {
    return res.status(503).json({ error: "테스트 주문 저장소에 연결하지 못했습니다." });
  }
});

router.post("/confirm", async (req, res) => {
  if (!ready()) return res.status(503).json({ error: "테스트 결제 설정을 확인해 주세요." });
  const { orderId, paymentKey, amount } = req.body || {};
  if (typeof orderId !== "string" || !/^[a-f0-9-]{36}$/.test(orderId) || typeof paymentKey !== "string" || paymentKey.length < 1 || paymentKey.length > 200)
    return res.status(400).json({ error: "테스트 주문 정보가 올바르지 않습니다." });
  let collection;
  try { collection = (await database()).collection("license_practice_orders"); }
  catch { return res.status(503).json({ error: "테스트 주문 저장소에 연결하지 못했습니다." }); }
  let order;
  try { order = await collection.findOne({ _id: orderId }); }
  catch { return res.status(503).json({ error: "테스트 주문을 불러오지 못했습니다." }); }
  if (!order || Date.now() - new Date(order.createdAt).getTime() > 86400000 || order.amount !== Number(amount))
    return res.status(400).json({ error: "테스트 주문 또는 금액이 올바르지 않습니다." });
  if (order.state === "paid" && order.paymentKey === paymentKey) return res.json({ ok: true });
  let lock;
  try {
    lock = await collection.findOneAndUpdate(
      { _id: orderId, $or: [{ state: "pending" }, { state: "processing", lockedAt: { $lt: new Date(Date.now() - 120000) }, paymentKey }] },
      { $set: { state: "processing", lockedAt: new Date(), paymentKey } },
      { returnDocument: "after" },
    );
  } catch { return res.status(503).json({ error: "테스트 주문 상태를 확인하지 못했습니다." }); }
  if (!lock) return res.status(409).json({ error: "처리 중인 주문입니다." });
  try {
    const response = await tossFetch("https://api.tosspayments.com/v1/payments/confirm", {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(process.env.TOSS_SECRET_KEY + ":").toString("base64")}`, "Content-Type": "application/json", "Idempotency-Key": orderId },
      body: JSON.stringify({ orderId, paymentKey, amount: order.amount }),
    });
    const data = await response.json();
    if (!response.ok) return res.status(400).json({ error: data.message || "테스트 결제 승인에 실패했습니다." });
    if (data.status !== "DONE" || data.orderId !== orderId || data.totalAmount !== order.amount)
      return res.status(409).json({ error: "테스트 결제가 완료되지 않았거나 주문 정보가 일치하지 않습니다." });
    const approvedAt = data.approvedAt ? new Date(data.approvedAt) : null;
    const paidAt = approvedAt && !Number.isNaN(approvedAt.getTime()) ? approvedAt : new Date();
    const periodDates = maintenancePeriod(order.maintenance?.option || "none", paidAt);
    const saved = await collection.findOneAndUpdate(
      { _id: orderId, state: "processing", paymentKey },
      { $set: { state: "paid", paidAt, "maintenance.startDate": periodDates.startDate, "maintenance.endDate": periodDates.endDate } },
      { returnDocument: "after" },
    );
    if (!saved) return res.status(409).json({ error: "테스트 주문 상태를 확인해 주세요." });
    return res.json({ ok: true });
  } catch {
    return res.status(502).json({ error: "토스 테스트 서버와 연결하지 못했습니다. 다시 시도해 주세요." });
  }
});

return router;
}
export default createPaymentPracticeRouter();
