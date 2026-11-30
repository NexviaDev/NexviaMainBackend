import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createPaymentPracticeRouter } from "../routes/paymentPractice.js";

test("test payment saves buyer and waits for administrator issuance after confirmation", async () => {
  process.env.TOSS_CLIENT_KEY = "test_gck_example";
  process.env.TOSS_SECRET_KEY = "test_gsk_example";
  const rows = new Map();
  const collection = {
    async insertOne(row) { rows.set(row._id, structuredClone(row)); },
    async findOne(query) { return rows.get(query._id) || null; },
    async findOneAndUpdate(query, update) {
      const row = rows.get(query._id);
      if (!row || (query.state && row.state !== query.state) ||
          (query.paymentKey && row.paymentKey !== query.paymentKey) ||
          (query.$or && row.state !== "pending")) return null;
      for (const [key, value] of Object.entries(update.$set)) {
        if (key.startsWith("maintenance.")) row.maintenance[key.split(".")[1]] = value;
        else row[key] = value;
      }
      return structuredClone(row);
    },
  };
  let confirmations = 0;
  let paymentStatus = "DONE";
  const app = express();
  app.use(express.json());
  app.use(createPaymentPracticeRouter({
    database: async () => ({ collection: () => collection }),
    tossFetch: async (_url, options) => {
      confirmations++;
      assert.equal(JSON.parse(options.body).amount, 396000);
      return { ok: true, json: async () => ({ status: paymentStatus, orderId: JSON.parse(options.body).orderId, totalAmount: 396000, approvedAt: "2026-11-30T15:30:00Z" }) };
    },
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const buyer = { name: "테스트", email: "test@example.com", company: "연습 회사", address: "연습 주소", phone: "01000000000", representative: "대표", industry: "설계", businessNumber: "1234567890" };
    const created = await post("/orders", { plan: "Lite", period: "monthly", quantity: 2, maintenance: "annual", buyer });
    assert.equal(created.status, 200);
    const order = await created.json();
    assert.equal(order.amount, 396000);
    assert.deepEqual(rows.get(order.orderId).buyer, buyer);
    assert.equal(rows.get(order.orderId).practiceCodes, undefined);
    const bad = await post("/confirm", { orderId: order.orderId, amount: 1, paymentKey: "test-payment" });
    assert.equal(bad.status, 400);
    assert.equal(confirmations, 0);
    const ok = await post("/confirm", { orderId: order.orderId, amount: 396000, paymentKey: "test-payment" });
    const result = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(result.ok, true);
    assert.equal(rows.get(order.orderId).state, "paid");
    assert.equal(rows.get(order.orderId).maintenance.option, "annual");
    assert.equal(rows.get(order.orderId).maintenance.startDate, "2026-12-01");
    assert.equal(rows.get(order.orderId).maintenance.endDate, "2027-11-30");
    assert.equal(rows.get(order.orderId).practiceCodes, undefined);
    const retry = await post("/confirm", { orderId: order.orderId, amount: 396000, paymentKey: "test-payment" });
    assert.equal((await retry.json()).ok, true);
    assert.equal(confirmations, 1);
    const second = await (await post("/orders", { plan: "Lite", period: "monthly", quantity: 2, maintenance: "annual", buyer })).json();
    paymentStatus = "WAITING_FOR_DEPOSIT";
    const unpaid = await post("/confirm", { orderId: second.orderId, amount: 396000, paymentKey: "unpaid-test" });
    assert.equal(unpaid.status, 409);
    assert.notEqual(rows.get(second.orderId).state, "paid");
    assert.equal(rows.get(second.orderId).maintenance.startDate, undefined);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
