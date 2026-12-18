import test from "node:test";
import assert from "node:assert/strict";
import { issuePracticeOrder } from "../lib/practiceLicenseIssue.js";

test("only a paid order can be issued and repeated issuance keeps the same codes", async () => {
  const rows = new Map([["pending", { _id: "pending", state: "pending", quantity: 1 }], ["paid", { _id: "paid", state: "paid", quantity: 2, buyer: { name: "Test" } }]]);
  const collection = {
    async findOne(query) { return rows.get(query._id); },
    async findOneAndUpdate(query, update) {
      const row = rows.get(query._id);
      if (!row || row.state !== query.state || row.issuedAt || row.practiceCodes?.length) return null;
      Object.assign(row, update.$set);
      return row;
    },
  };
  assert.equal((await issuePracticeOrder(collection, "pending", "admin")).status, 409);
  assert.equal((await issuePracticeOrder(collection, "paid", "admin")).ok, true);
  const codes = [...rows.get("paid").practiceCodes];
  assert.equal(codes.length, 2);
  assert.notEqual(codes[0], codes[1]);
  assert.ok(codes.every((code) => code.startsWith("TEST-")));
  assert.deepEqual(rows.get("paid").buyer, { name: "Test" });
  assert.equal((await issuePracticeOrder(collection, "paid", "admin")).alreadyIssued, true);
  assert.deepEqual(rows.get("paid").practiceCodes, codes);
  rows.get("paid").practiceCodes = [];
  assert.equal((await issuePracticeOrder(collection, "paid", "admin")).status, 409);
  assert.deepEqual(rows.get("paid").practiceCodes, []);
});
