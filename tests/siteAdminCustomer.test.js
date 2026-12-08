import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId } from "mongodb";
import router, { createLicenseCertificateHandler } from "../routes/siteAdmin.js";
import { issueFloating, parseCode } from "../lib/licenseCrypto.js";

const edit = router.stack.find((layer) => layer.route?.path === "/licenses/:code/customer").route.stack[0].handle;
const invoke = async (handler, fixture, body) => {
  const response = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; } };
  await handler({ adminDb: fixture.db, admin: { userId: "qa-admin" }, params: { code: fixture.parsed.display }, body }, response);
  return response;
};
function fixture() {
  const parsed = parseCode(issueFloating("perpetual", null, 2027));
  const makeRow = (email) => ({
    _id: new ObjectId(), codeBody: parsed.body, tier: "cad", kind: "perpetual", productYear: 2027,
    buyer: { company: "넥스비아 시험", address: "시험 주소", email, name: "기존 담당자", extra: "기존 자료" },
  });
  const rows = [makeRow("first@example.test"), makeRow("second@example.test")];
  const audit = [];
  const findOne = (query) => rows.find((row) =>
    Object.entries(query).every(([key, value]) => value?.$in
      ? value.$in.some((id) => String(id) === String(row[key]))
      : value == null ? row[key] == null : String(row[key]) === String(value)
    )
  );
  const db = {
    client: { withSession: (fn) => fn({ withTransaction: (callback) => callback() }) },
    collection: (name) => name === "license_audit"
      ? { insertOne: async (event) => { audit.push(event); } }
      : {
        findOne: async (filter) => findOne(filter) || null,
        updateOne: async (filter, update) => {
          const row = findOne(filter);
          if (!row) return { matchedCount: 0 };
          Object.assign(row, update.$set);
          for (const [key, value] of Object.entries(update.$push || {})) (row[key] ??= []).push(value);
          for (const key of Object.keys(update.$unset || {})) delete row[key];
          return { matchedCount: 1 };
        },
      },
  };
  return { parsed, rows, audit, db };
}

test("customer edit requires a reason and updates only the chosen issuance, preserving code and audit", async () => {
  const f = fixture();
  const options = { recordId: String(f.rows[1]._id), buyer: { email: "new@example.test", name: "새 담당자", codeBody: "ignored" } };
  assert.equal((await invoke(edit, f, { ...options, reason: "  " })).statusCode, 400);
  assert.equal((await invoke(edit, f, { ...options, buyer: { email: "wrong,recipient@example.test" }, reason: "test" })).statusCode, 400);
  const changed = await invoke(edit, f, { ...options, reason: "담당자 변경" });
  assert.equal(changed.statusCode, 200);
  assert.equal(f.rows[0].buyer.email, "first@example.test");
  assert.equal(f.rows[1].buyer.email, "new@example.test");
  assert.equal(f.rows[1].buyer.extra, "기존 자료");
  assert.equal(f.rows[1].codeBody, f.parsed.body);
  assert.equal(f.audit.length, 1);
  assert.equal(f.audit[0].reason, "담당자 변경");
  assert.deepEqual(f.audit[0].changes[0], { field: "name", label: "담당자", from: "기존 담당자", to: "새 담당자" });
  assert.equal((await invoke(edit, f, { ...options, reason: "다른 화면에서 저장" })).statusCode, 409);
});

test("certificate uses the chosen issuance and saved email, and requires confirmation before resending", async (t) => {
  const savedUser = process.env.EMAIL_USER;
  const savedPass = process.env.EMAIL_PASS;
  t.after(() => {
    if (savedUser === undefined) delete process.env.EMAIL_USER; else process.env.EMAIL_USER = savedUser;
    if (savedPass === undefined) delete process.env.EMAIL_PASS; else process.env.EMAIL_PASS = savedPass;
  });
  process.env.EMAIL_USER = "smtp@example.test";
  process.env.EMAIL_PASS = "fixture";
  const f = fixture();
  const sent = [];
  const handler = createLicenseCertificateHandler({
    prepare: async (certificate) => ({ attachment: "fixture-pdf", licenseCodes: certificate.licenseCodes }),
    deliver: async (certificate, message) => sent.push([certificate, message]),
  });
  const recordId = String(f.rows[1]._id);
  assert.equal((await invoke(handler, f, { recordId, expectedEmail: "first@example.test" })).statusCode, 409);
  assert.equal(sent.length, 0);
  const options = { recordId, expectedEmail: "second@example.test" };
  assert.equal((await invoke(handler, f, options)).statusCode, 200);
  assert.equal(sent[0][0].buyer.email, "second@example.test");
  assert.deepEqual(sent[0][1].licenseCodes, [f.parsed.display]);
  assert.equal(f.rows[1].certificateSentTo, "second@example.test");
  assert.equal(f.rows[0].certificateSentTo, undefined);
  assert.equal((await invoke(handler, f, options)).statusCode, 409);
  assert.equal((await invoke(handler, f, { ...options, retry: true })).statusCode, 200);
  assert.equal(sent.length, 2);
});
