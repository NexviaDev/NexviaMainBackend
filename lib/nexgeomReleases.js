/**
 * NEXGEOM 서비스팩(SP) 배포 정보 — 관리 화면(/Ndmin71415195 「버전 관리」)에서 등록·수정한다.
 *
 * 한 줄 = 한 제품 연도의 한 SP: { productYear, sp, title, whatsNew, downloadUrl, published, releasedAt }.
 * 앱은 실행할 때 /api/license/v1/release/latest?product_year=2027 로 **공개된 가장 높은 SP** 를 묻고,
 * 자기 SP 보다 높으면 What's New 와 「다운받기」(downloadUrl = 구글 드라이브 등) 알림을 띄운다.
 * 다른 연도(2028)는 묻지 않는다 — 연도가 바뀌는 것은 업데이트가 아니라 새 제품이다.
 */
import { ObjectId } from "mongodb";
import { getDb, isMongoConfigured } from "./mongo.js";

const RELEASES = "nexgeom_releases";
let indexesReady = false;

async function col() {
  if (!isMongoConfigured()) {
    const err = new Error("MONGODB_URI is not configured");
    err.code = "mongo_unconfigured";
    throw err;
  }
  const db = await getDb();
  const c = db.collection(RELEASES);
  if (!indexesReady) {
    await c.createIndex({ productYear: 1, sp: 1 }, { unique: true });
    indexesReady = true;
  }
  return c;
}

/** 공개된 가장 높은 SP (없으면 null). */
export async function latestPublished(productYear) {
  const c = await col();
  return c.find({ productYear: Number(productYear), published: true }).sort({ sp: -1 }).limit(1).next();
}

/** 홈페이지 다운로드용 — 공개된 것 중 **배포일이 가장 최근**인 버전(배포일이 같으면 높은 연도·SP). */
export async function latestPublishedByDate() {
  const c = await col();
  return c.find({ published: true, downloadUrl: { $nin: [null, ""] } })
    .sort({ releasedAt: -1, productYear: -1, sp: -1 }).limit(1).next();
}

export async function listReleases() {
  const c = await col();
  return c.find({}).sort({ productYear: -1, sp: -1 }).limit(200).toArray();
}

export async function findRelease(id) {
  if (!ObjectId.isValid(String(id))) return null;
  const c = await col();
  return c.findOne({ _id: new ObjectId(String(id)) });
}

export async function insertRelease(doc) {
  const c = await col();
  const r = await c.insertOne(doc);
  return { ...doc, _id: r.insertedId };
}

export async function updateRelease(id, set) {
  const c = await col();
  return c.updateOne({ _id: new ObjectId(String(id)) }, { $set: set });
}

const FIELDS = { title: "제목", whatsNew: "What's New", downloadUrl: "다운로드 링크", published: "공개", releasedAt: "배포일", sp: "SP", productYear: "제품 연도" };

/**
 * 입력 검사 → { fields } 또는 { error }. partial=true 면 보낸 칸만 검사(수정).
 * @param {Record<string, unknown>} b
 */
export function validateRelease(b, partial = false) {
  const out = {};
  const has = (k) => b[k] !== undefined && b[k] !== null;
  if (!partial || has("productYear")) {
    const y = Number(b.productYear);
    if (!Number.isInteger(y) || y < 2026 || y > 2099) return { error: "제품 연도를 확인해 주세요." };
    out.productYear = y;
  }
  if (!partial || has("sp")) {
    const sp = Number(b.sp);
    if (!Number.isInteger(sp) || sp < 0 || sp > 99) return { error: "SP 번호는 0~99 정수입니다." };
    out.sp = sp;
  }
  if (!partial || has("title")) {
    const t = String(b.title ?? "").trim();
    if (!t || t.length > 120) return { error: "제목(1~120자)을 적어 주세요." };
    out.title = t;
  }
  if (!partial || has("whatsNew")) {
    const w = String(b.whatsNew ?? "").replace(/\r\n/g, "\n").trim();
    // What's New = 블로그 편집기와 같은 서식 글(HTML) — 사진은 Cloudinary 주소로 올라가 있어 글만 저장한다.
    if (w.length > 300000) return { error: "What's New 가 너무 깁니다 (사진은 「사진」 버튼으로 넣어 주세요)." };
    if (/<img[^>]+src=["']data:/i.test(w)) return { error: "What's New 의 사진이 아직 업로드되지 않았습니다 — 다시 저장해 주세요." };
    out.whatsNew = w;
  }
  if (!partial || has("downloadUrl")) {
    const u = String(b.downloadUrl ?? "").trim();
    if (u && !/^https:\/\/[^\s]+$/i.test(u)) return { error: "다운로드 링크는 https:// 로 시작해야 합니다 (구글 드라이브 공유 링크 등)." };
    out.downloadUrl = u;
  }
  if (!partial || has("published")) out.published = b.published === true;
  if (!partial || has("releasedAt")) {
    const d = String(b.releasedAt ?? "").trim();
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return { error: "배포일은 YYYY-MM-DD 입니다." };
    out.releasedAt = d || null;
  }
  if (out.published === true && partial === false && !out.downloadUrl) return { error: "공개하려면 다운로드 링크가 필요합니다." };
  return { fields: out };
}

export function describeReleaseChanges(before, after) {
  const show = (k, v) => (k === "published" ? (v ? "공개" : "비공개") : k === "whatsNew" ? `${String(v || "").length}자` : v == null || v === "" ? "—" : String(v));
  const out = [];
  for (const k of Object.keys(FIELDS)) {
    if (!(k in after)) continue;
    if (String(before?.[k] ?? "") !== String(after[k] ?? "")) out.push({ field: k, label: FIELDS[k], from: show(k, before?.[k]), to: show(k, after[k]) });
  }
  return out;
}

/** 앱에 주는 모양 (공개 API). */
export function publicRelease(r) {
  if (!r) return null;
  return {
    product_year: r.productYear,
    sp: r.sp,
    name: `NEXGEOM ${r.productYear} SP${r.sp}`,
    title: r.title,
    whats_new: r.whatsNew || "",
    download_url: r.downloadUrl || "",
    released_at: r.releasedAt || null,
  };
}
