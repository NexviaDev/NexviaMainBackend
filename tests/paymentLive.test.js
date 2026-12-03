import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createPaymentPracticeRouter, paymentMode } from "../routes/paymentPractice.js";
import { orderExpiry } from "../lib/nexgeomOrderIssue.js";

function memoryCollection(rows, name, names) {
  return {
    async insertOne(row) { names.push(name); rows.set(row._id, structuredClone(row)); },
    async findOne(query) { return rows.get(query._id) || null; },
    async findOneAndUpdate(query, update) {
      const row = rows.get(query._id);
      if (!row || (query.state && row.state !== query.state) || (query.paymentKey && row.paymentKey !== query.paymentKey) ||
          (query.$or && row.state !== "pending")) return null;
      for (const [key, value] of Object.entries(update.$set)) {
        if (key.startsWith("maintenance.")) row.maintenance[key.split(".")[1]] = value; else row[key] = value;
      }
      return structuredClone(row);
    },
  };
}

test("payment mode follows the Toss key pair", () => {
  process.env.TOSS_CLIENT_KEY = "live_gck_x"; process.env.TOSS_SECRET_KEY = "live_gsk_x";
  assert.equal(paymentMode(), "live");
  process.env.TOSS_CLIENT_KEY = "test_gck_x"; process.env.TOSS_SECRET_KEY = "test_gsk_x";
  assert.equal(paymentMode(), "test");
  process.env.TOSS_CLIENT_KEY = "live_gck_x"; process.env.TOSS_SECRET_KEY = "test_gsk_x";
  assert.equal(paymentMode(), null);
});

test("term expiry = start + period − 1 day (KST)", () => {
  assert.equal(orderExpiry("perpetual", new Date("2026-12-03T01:00:00Z")), null);
  assert.equal(orderExpiry("yearly", new Date("2026-12-03T01:00:00Z")), "2027-12-02");
  assert.equal(orderExpiry("monthly", new Date("2026-12-03T01:00:00Z")), "2027-01-02");
  // 한국 시간으로 날짜가 넘어간 경우(UTC 12/02 16:00 = KST 12/03 01:00)
  assert.equal(orderExpiry("yearly", new Date("2026-12-02T16:00:00Z")), "2027-12-02");
});

test("live payment: order in license_orders, confirm issues real codes once and returns them", async () => {
  process.env.TOSS_CLIENT_KEY = "live_gck_example";
  process.env.TOSS_SECRET_KEY = "live_gsk_example";
  const rows = new Map(); const names = [];
  const collection = (name) => memoryCollection(rows, name, names);
  let issuedCalls = 0; let mailed = null;
  const app = express();
  app.use(express.json());
  app.use(createPaymentPracticeRouter({
    database: async () => ({ collection }),
    tossFetch: async (_url, options) => {
      const b = JSON.parse(options.body);
      return { ok: true, json: async () => ({ status: "DONE", orderId: b.orderId, totalAmount: b.amount, approvedAt: "2026-12-03T01:00:00Z" }) };
    },
    issueLicenses: async (order, paidAt) => {
      issuedCalls++;
      assert.equal(order.plan, "Standard"); assert.equal(order.period, "yearly"); assert.equal(order.quantity, 2);
      return { codes: ["AAAA-BBBB-CCCC-DDDD-EEEE-0001", "AAAA-BBBB-CCCC-DDDD-EEEE-0002"], tier: "cad", kind: "term", expires: orderExpiry("yearly", paidAt), productYear: 2027 };
    },
    sendCodesMail: async ({ codes }) => { mailed = codes; return true; },
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const cfg = await (await fetch(base + "/config")).json();
    assert.equal(cfg.mode, "live");
    const buyer = { name: "홍길동", email: "hong@example.com", company: "예시정밀", address: "경기도 화성시", phone: "01012345678" };
    const created = await post("/orders", { plan: "Standard", period: "yearly", quantity: 2, maintenance: "none", buyer });
    const order = await created.json();
    assert.equal(created.status, 200);
    assert.ok(!/테스트/.test(order.orderName), order.orderName);
    assert.deepEqual(names, ["license_orders"]);
    const row = rows.get(order.orderId);
    assert.equal(row.orderId, order.orderId);
    assert.equal(row.amount.total, order.amount);
    assert.equal(row.qty, 2);
    const ok = await post("/confirm", { orderId: order.orderId, amount: order.amount, paymentKey: "live-pay" });
    const result = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(result.mode, "live");
    assert.deepEqual(result.codes, ["AAAA-BBBB-CCCC-DDDD-EEEE-0001", "AAAA-BBBB-CCCC-DDDD-EEEE-0002"]);
    assert.equal(result.expires, "2027-12-02");
    assert.deepEqual(mailed, result.codes);
    assert.equal(rows.get(order.orderId).state, "paid");
    assert.deepEqual(rows.get(order.orderId).licenseCodes, result.codes);
    // 같은 결제를 다시 확인하면 다시 발급하지 않고 같은 코드
    const again = await (await post("/confirm", { orderId: order.orderId, amount: order.amount, paymentKey: "live-pay" })).json();
    assert.deepEqual(again.codes, result.codes);
    assert.equal(issuedCalls, 1);
  } finally {
    server.close();
  }
});
