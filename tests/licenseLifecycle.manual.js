/**
 * 라이선스 수명주기 종단 시험 (수동 — 로컬 mongod 필요, 운영 DB 를 쓰지 않는다).
 *
 *   node backend/tests/licenseLifecycle.manual.js "C:/Program Files/MongoDB/Server/8.3/bin/mongod.exe"
 *
 * 임시 폴더에 mongod 를 띄우고 백엔드(app.js)를 시험 포트로 실행해 실제 HTTP 로 확인한다:
 *   발급(관리 화면) → PC 등록 → 상태 → 관리자 수정(등급·연도·기간·종류, 사유 필수) → 앱이 새 자격을 받음 → 이력.
 * 토큰은 앱(LicenseStore::verifyEntitlementToken)과 같은 방식으로 HMAC·필드를 검사한다.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";
import { MongoClient } from "mongodb";
import { hmacSecret } from "../lib/licenseCrypto.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.resolve(HERE, "..");
const MONGOD = process.argv[2] || "C:/Program Files/MongoDB/Server/8.3/bin/mongod.exe";
const MPORT = 27391;
const APORT = 5391;
const DB = "nexvia_license_e2e";
const JWT_SECRET = "e2e-secret-" + crypto.randomBytes(8).toString("hex");
const ADMIN = "admin@e2e.test";
const MACHINE_A = crypto.createHash("sha256").update("pc-a").digest("hex").toUpperCase();
const MACHINE_B = crypto.createHash("sha256").update("pc-b").digest("hex").toUpperCase();

const fails = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== "" ? " — " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
  if (!ok) fails.push(name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b64urlDecode(s) {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}
/** 앱과 같은 토큰 검사 — 서명·기계·연도(≥ 앱 연도)·등급. */
function verifyLikeApp(token, machine, appYear) {
  const [p, sig] = String(token || "").split(".");
  if (!p || !sig) return { ok: false, why: "format" };
  const raw = b64urlDecode(p);
  const expect = crypto.createHmac("sha256", hmacSecret()).update(raw).digest();
  if (!expect.equals(b64urlDecode(sig))) return { ok: false, why: "signature" };
  const o = JSON.parse(raw.toString("utf8"));
  if (String(o.machine_id).toUpperCase() !== machine) return { ok: false, why: "machine" };
  const year = Number(o.product_year) || 2026;
  if (year < appYear) return { ok: false, why: `year ${year} < ${appYear}` };
  return { ok: true, o };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nx-lic-e2e-"));
  const mongod = spawn(MONGOD, ["--dbpath", tmp, "--port", String(MPORT), "--bind_ip", "127.0.0.1", "--quiet"], { stdio: "ignore" });
  let app;
  try {
    const uri = `mongodb://127.0.0.1:${MPORT}`;
    let client;
    for (let i = 0; i < 60; i++) {
      try { client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 500 }); break; } catch { await sleep(500); }
    }
    if (!client) throw new Error("mongod did not start");
    const db = client.db(DB);
    await db.collection("users").insertMany([
      { userId: ADMIN, email: ADMIN, status: "active", emailVerifiedAt: new Date() },
      { userId: "user@e2e.test", email: "user@e2e.test", status: "active", emailVerifiedAt: new Date() },
    ]);
    app = spawn(process.execPath, ["app.js"], {
      cwd: BACKEND,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env, MONGODB_URI: uri, MONGODB_DB: DB, PORT: String(APORT), AUTH_JWT_SECRET: JWT_SECRET,
        NEXVIA_ADMIN_EMAILS: ADMIN, NEXVIA_LICENSE_ADMIN_TOKEN: "e2e-admin-token-0123456789abcdef", NODE_ENV: "test",
        DOTENV_CONFIG_PATH: path.join(tmp, "none.env"),
      },
    });
    let appLog = "";
    app.stdout.on("data", (d) => { appLog += d; });
    app.stderr.on("data", (d) => { appLog += d; });
    const base = `http://127.0.0.1:${APORT}`;
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`${base}/api/license/v1/health`); if (r.ok) break; } catch { /* wait */ }
      await sleep(500);
    }
    const adminJwt = jwt.sign({ sub: ADMIN }, JWT_SECRET, { expiresIn: "1h" });
    const userJwt = jwt.sign({ sub: "user@e2e.test" }, JWT_SECRET, { expiresIn: "1h" });
    async function call(method, url, body, bearer) {
      const r = await fetch(base + url, {
        method,
        headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, json: await r.json().catch(() => ({})) };
    }
    const admin = (m, u, b) => call(m, "/api/v1/site-admin" + u, b, adminJwt);
    const activate = (code, machine, year = 2027) => call("POST", "/api/license/v1/activate", { license_code: code, machine_id: machine, product_year: year });
    const status = (code, machine, year = 2027) => call("POST", "/api/license/v1/status", { license_code: code, machine_id: machine, product_year: year });

    // 0) 관리자만
    const deny = await call("POST", "/api/v1/site-admin/licenses/issue", { tier: "lite", kind: "perpetual", productYear: 2027 }, userJwt);
    check("non-admin cannot issue", deny.status === 403, deny.status);

    // A) Lite 2027 영구 발급 → 등록 → 상태
    const iss = await admin("POST", "/licenses/issue", { tier: "lite", kind: "perpetual", productYear: 2027, quantity: 1, buyer: { name: "시험", email: "c@e2e.test", company: "시험사" } });
    check("issue Lite 2027 perpetual", iss.status === 200 && iss.json.codes?.length === 1, iss.json);
    const code = iss.json.codes?.[0];
    let a = await activate(code, MACHINE_A);
    let v = verifyLikeApp(a.json.token, MACHINE_A, 2027);
    check("activate → token accepted by app rules", a.status === 200 && v.ok, v.why || "");
    check("token tier = viewer (Lite), year 2027, perpetual", v.o?.tier === "viewer" && v.o?.product_year === 2027 && v.o?.kind === "perpetual", v.o);
    let s = await status(code, MACHINE_A);
    check("status active with tier/year", s.json.state === "active" && s.json.tier === "viewer" && s.json.product_year === 2027, s.json);

    // B) 다른 PC 는 좌석 사용 중
    const b2 = await activate(code, MACHINE_B);
    check("second PC refused (seat_in_use)", b2.status === 409, b2.status);

    // C) 수정 — 사유 없으면 거절
    const noReason = await admin("PATCH", `/licenses/${code}`, { tier: "re" });
    check("edit without reason refused", noReason.status === 400, noReason.json.message);
    // D) Lite → Pro, 2027 → 2028
    const ed = await admin("PATCH", `/licenses/${code}`, { tier: "pro", productYear: 2028, reason: "Pro 업그레이드 + 2028 갱신 구매" });
    check("edit Lite→Pro, 2027→2028", ed.status === 200 && ed.json.changes?.length === 2, ed.json);
    s = await status(code, MACHINE_A);
    check("status now reports re / 2028 (app re-activates on change)", s.json.state === "active" && s.json.tier === "re" && s.json.product_year === 2028, s.json);
    a = await activate(code, MACHINE_A);
    v = verifyLikeApp(a.json.token, MACHINE_A, 2028);
    check("re-activate → new token Pro 2028 (2028 app accepts)", v.ok && v.o.tier === "re" && v.o.product_year === 2028, v.why || v.o);
    const seat = await db.collection("license_seats").findOne({});
    check("re-activation keeps admin edit (seat tier re)", seat.tier === "re" && seat.productYear === 2028, { tier: seat.tier, y: seat.productYear });

    // E) 2028 라이선스를 2029 앱이 → version_too_low
    s = await status(code, MACHINE_A, 2029);
    check("2029 app with 2028 license → version_too_low", s.json.state === "version_too_low", s.json.state);

    // F) 기간제 — 지난 만료일로 발급 → 등록 거절 → 연장 → 등록 → 영구로
    const t = await admin("POST", "/licenses/issue", { tier: "std", kind: "term", productYear: 2027, expires: "2026-06-30", quantity: 1 });
    const tcode = t.json.codes?.[0];
    let ta = await activate(tcode, MACHINE_B);
    check("expired term activation refused", ta.status === 403 && ta.json.error === "license expired", ta.json);
    const ext = await admin("PATCH", `/licenses/${tcode}`, { expires: "2028-12-31", reason: "1년 연장 결제" });
    check("extend term to 2028-12-31", ext.status === 200, ext.json);
    ta = await activate(tcode, MACHINE_B);
    v = verifyLikeApp(ta.json.token, MACHINE_B, 2027);
    check("extended term activates, token term 2028-12-31 STD", v.ok && v.o.kind === "term" && v.o.expires === "2028-12-31" && v.o.tier === "cad", v.why || v.o);
    // 활성 중 만료일을 과거로 → status expired (앱 = 열람 전용)
    await admin("PATCH", `/licenses/${tcode}`, { expires: "2026-07-01", reason: "시험: 만료 처리" });
    s = await status(tcode, MACHINE_B);
    check("status expired after admin shortens term", s.json.state === "expired" && s.json.kind === "term", s.json);
    const perp = await admin("PATCH", `/licenses/${tcode}`, { kind: "perpetual", reason: "영구 전환 구매" });
    s = await status(tcode, MACHINE_B);
    check("term → perpetual: status active, expires null", perp.status === 200 && s.json.state === "active" && s.json.kind === "perpetual" && s.json.expires === null, s.json);
    // 등급 내리기도 된다(환불 등)
    const down = await admin("PATCH", `/licenses/${tcode}`, { tier: "lite", reason: "환불 — Lite 로 조정" });
    s = await status(tcode, MACHINE_B);
    check("downgrade STD→Lite reflected", down.status === 200 && s.json.tier === "viewer", s.json.tier);

    // G) 이력
    const det = await admin("GET", `/licenses/${tcode}`);
    const acts = (det.json.history || []).map((h) => h.action);
    check("license history has issue/activate/edits", acts.filter((x) => x === "edit").length === 4 && acts.includes("issue") && acts.includes("activate"), acts);
    const firstEdit = (det.json.history || []).find((h) => h.reason === "1년 연장 결제");
    check("edit history keeps before→after, reason, admin", firstEdit?.changes?.[0]?.from === "2026-06-30" && firstEdit?.changes?.[0]?.to === "2028-12-31" && firstEdit?.by === ADMIN, firstEdit);
    const hist = await admin("GET", "/lists/history?page=1");
    check("history tab lists audit", hist.status === 200 && hist.json.total >= 8, hist.json.total);
    const noChange = await admin("PATCH", `/licenses/${tcode}`, { tier: "lite", reason: "변경 없음" });
    check("no-op edit refused", noChange.status === 400, noChange.json.message);

    // H) 반납 후 다른 PC 등록 — 자격 유지
    const dact = await call("POST", "/api/license/v1/deactivate", { license_code: code, machine_id: MACHINE_A });
    a = await activate(code, MACHINE_B, 2028);
    v = verifyLikeApp(a.json.token, MACHINE_B, 2028);
    check("return + register on another PC keeps Pro 2028", dact.json.message === "returned" && v.ok && v.o.tier === "re", v.why || v.o);

    // I) 좌석 여러 개인 코드(주문 수량 2) — 수정은 모든 좌석에, 업그레이드 API 의 영구 전환은 종류도 영구로
    const tok = { "Content-Type": "application/json", "X-Admin-Token": "e2e-admin-token-0123456789abcdef" };
    const multi = await fetch(base + "/api/license/v1/admin/issue", { method: "POST", headers: tok, body: JSON.stringify({ kind: "term", expires: "2027-12-31", tier: "cad", product_year: 2027, qty: 2 }) }).then((r) => r.json());
    const mcode = multi.license_code;
    check("token-admin issue 2 seats", !!mcode, multi);
    if (mcode) {
      const me = await admin("PATCH", `/licenses/${mcode}`, { tier: "re", reason: "2좌석 Pro 업그레이드" });
      const seats = await db.collection("license_seats").find({ codeBody: mcode.replace(/-/g, "") }).toArray();
      check("multi-seat edit updates every seat", me.status === 200 && seats.length === 2 && seats.every((x) => x.tier === "re"), seats.map((x) => x.tier));
      const up = await fetch(base + "/api/license/v1/upgrade", { method: "POST", headers: tok, body: JSON.stringify({ license_code: mcode, extend_to: "" }) }).then((r) => r.json());
      await activate(mcode, MACHINE_A);
      s = await status(mcode, MACHINE_A);
      v = verifyLikeApp((await activate(mcode, MACHINE_A)).json.token, MACHINE_A, 2027);
      check("upgrade API extend_to='' → perpetual (token accepted)", up.ok && s.json.kind === "perpetual" && s.json.expires === null && v.ok, { s: s.json.kind, v: v.why });
    }

    // J) 버전 관리 — 공개된 가장 높은 SP 만 앱에 보인다
    const noUrl = await admin("POST", "/releases", { productYear: 2027, sp: 1, title: "SP1", whatsNew: "a", published: true });
    check("release publish without link refused", noUrl.status === 400, noUrl.json.message);
    const r1 = await admin("POST", "/releases", { productYear: 2027, sp: 1, title: "판재 전개 개선", whatsNew: ["- 플랜지 펴기", "- 오류 수정"].join(String.fromCharCode(10)), downloadUrl: "https://drive.google.com/file/d/abc/view", published: true, releasedAt: "2027-01-15" });
    const r2 = await admin("POST", "/releases", { productYear: 2027, sp: 2, title: "준비 중", whatsNew: "", downloadUrl: "", published: false });
    const dup = await admin("POST", "/releases", { productYear: 2027, sp: 1, title: "dup", published: false });
    check("release create + duplicate refused", r1.status === 200 && r2.status === 200 && dup.status === 409, [r1.status, r2.status, dup.status]);
    let lat = await fetch(base + "/api/license/v1/release/latest?product_year=2027").then((r) => r.json());
    check("latest = published SP1 (unpublished SP2 hidden)", lat.release?.sp === 1 && lat.release?.download_url.includes("drive.google.com") && lat.release?.whats_new.includes("플랜지"), lat);
    const pub2 = await admin("PATCH", `/releases/${r2.json.id}`, { published: true, downloadUrl: "https://drive.google.com/file/d/xyz/view", reason: "SP2 배포" });
    lat = await fetch(base + "/api/license/v1/release/latest?product_year=2027").then((r) => r.json());
    const lat28 = await fetch(base + "/api/license/v1/release/latest?product_year=2028").then((r) => r.json());
    check("publish SP2 → latest SP2; 2028 none", pub2.status === 200 && lat.release?.sp === 2 && lat28.release === null, [pub2.json, lat.release?.sp, lat28.release]);
    const relList = await admin("GET", "/lists/releases?page=1");
    const relHist = await admin("GET", "/lists/history?page=1");
    check("releases tab + history (release-edit)", relList.json.items?.length === 2 && relHist.json.items.some((h) => h.action === "release-edit" && h.reason === "SP2 배포"), relList.json.items?.length);

    // K) 강제 리턴 — 새 PC(C)에서 신청 → 확인 → 옛 PC(B) 회수, C 에서 인증
    const MACHINE_C = crypto.createHash("sha256").update("pc-c").digest("hex").toUpperCase();
    const rr = await call("POST", "/api/license/v1/return-request", { license_code: code, machine_id: MACHINE_C, kind: "forced", reason: "노트북 고장", contact: { name: "홍길동", phone: "010-0000-0000", company: "시험사" }, consent: true });
    check("forced return request accepted", rr.json.ok && rr.json.state === "received", rr.json);
    const busyC = await activate(code, MACHINE_C, 2028);
    check("before approval new PC refused (seat in use)", busyC.status === 409, busyC.status);
    const rl = await admin("GET", "/lists/returnRequests?page=1");
    const item = rl.json.items?.find((x) => x.ticket === rr.json.ticket);
    check("return tab shows request + bound old PC", item && item.boundSeats?.length === 1 && item.boundSeats[0].machineId === MACHINE_B, item);
    const ap = await admin("POST", `/return-requests/${rr.json.ticket}/approve`, {});
    check("approve releases the OLD PC (not the requester)", ap.status === 200 && ap.json.releasedMachineId === MACHINE_B, ap.json);
    s = await status(code, MACHINE_B, 2028);
    check("old PC now forced_return", s.json.state === "forced_return", s.json.state);
    const okC = await activate(code, MACHINE_C, 2028);
    check("new PC activates after approval", okC.status === 200 && verifyLikeApp(okC.json.token, MACHINE_C, 2028).ok, okC.json.error);
    const again = await admin("POST", `/return-requests/${rr.json.ticket}/approve`, {});
    check("approve twice refused", again.status === 409, again.status);

    await client.close();
    if (fails.length) console.log(appLog.slice(-2000));
  } finally {
    if (app) app.kill();
    mongod.kill();
    await sleep(800);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* locked */ }
  }
  console.log("RESULT", fails.length ? `FAIL ${fails.length}: ${fails.join(" | ")}` : "PASS");
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
