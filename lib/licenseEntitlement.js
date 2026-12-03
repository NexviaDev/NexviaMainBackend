/**
 * NEXGEOM 라이선스 자격 — 등급(Lite/STD/Pro)·제품 연도·종류(영구/기간제)·만료일.
 *
 * 코드(XXXX-…)는 처음 발급할 때의 값만 담는다. 그 뒤의 업그레이드(Lite→STD→Pro, 2027→2028, 기간 연장,
 * 기간제→영구)는 관리 화면(/Ndmin71415195)에서 좌석 행(license_seats)을 고쳐서 한다 — 고객은 같은 코드를 그대로 쓴다.
 * 앱은 실행할 때 /v1/status 로 지금 자격을 묻고, 값이 바뀌었으면 /v1/activate 로 새로 서명된 자격을 받아 간다.
 *
 * 등급 값은 앱과 같은 viewer|cad|re (판매 이름 Lite|STD|Pro).
 */
import { DEFAULT_PRODUCT_YEAR, MAX_PRODUCT_YEAR, MIN_PRODUCT_YEAR, todayLocalIso } from "./licenseCrypto.js";

export const TIERS = ["viewer", "cad", "re"];
export const TIER_LABEL = { viewer: "Lite", cad: "STD", re: "Pro" };
const TIER_RANK = { viewer: 0, cad: 1, re: 2 };

/** Lite|STD|Standard|Pro|viewer|cad|re → viewer|cad|re (모르면 null). @param {unknown} raw */
export function normalizeTier(raw) {
  const t = String(raw ?? "").trim().toLowerCase();
  if (t === "viewer" || t === "lite") return "viewer";
  if (t === "cad" || t === "std" || t === "standard") return "cad";
  if (t === "re" || t === "pro" || t === "professional") return "re";
  return null;
}

export function tierRank(tier) {
  return TIER_RANK[normalizeTier(tier) ?? "cad"];
}

/**
 * 좌석 행 + 코드 → 지금 자격. 좌석 행에 값이 있으면 그것(관리자가 고친 값)이 이긴다.
 * 좌석에 연도가 없으면 코드의 연도(v1 옛 코드 = 2026)를 쓴다.
 * @param {{ kind: string, expires: string|null, product_year?: number }} parsed
 * @param {Record<string, any>|null} row
 */
export function resolveEntitlement(parsed, row) {
  const tier = normalizeTier(row?.tier) ?? "cad";
  let productYear = Number(row?.productYear) || 0;
  if (!productYear) {
    // 좌석에 연도가 없으면 코드에 적힌 연도 그대로(v1 옛 코드 = 2026) — 올려 주지 않는다(무상 업그레이드 방지).
    productYear = Number(parsed?.product_year) || DEFAULT_PRODUCT_YEAR;
  }
  const kind = row?.kind === "perpetual" || row?.kind === "term" ? row.kind : parsed.kind;
  const expires = kind === "term" ? (row?.kind ? row.expires ?? null : parsed.expires ?? null) : null;
  return { tier, productYear, kind, expires };
}

/** 기간제 만료(오늘 > 만료일)인가. */
export function entitlementExpired(ent) {
  return ent.kind === "term" && !!ent.expires && todayLocalIso() > ent.expires;
}

/** 앱 연도 ≥ 라이선스 연도면 못 쓴다 — 라이선스 연도 ≥ 앱 연도여야 한다(상위 → 하위 호환). */
export function entitlementCoversApp(ent, appYear) {
  const y = Number(appYear) || 0;
  return !y || ent.productYear >= y;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 관리자 수정 입력 검사 → { fields } 또는 { error }.
 * @param {Record<string, unknown>} input  { tier?, productYear?, kind?, expires?, note? }
 * @param {{ tier: string, productYear: number, kind: string, expires: string|null }} current
 */
export function validateEntitlementEdit(input, current) {
  const next = { ...current };
  if (input.tier != null) {
    const t = normalizeTier(input.tier);
    if (!t) return { error: "등급은 Lite·STD·Pro 중 하나입니다." };
    next.tier = t;
  }
  if (input.productYear != null && input.productYear !== "") {
    const y = Number(input.productYear);
    if (!Number.isInteger(y) || y < MIN_PRODUCT_YEAR || y > MAX_PRODUCT_YEAR)
      return { error: `제품 연도는 ${MIN_PRODUCT_YEAR}~${MAX_PRODUCT_YEAR} 사이 정수입니다.` };
    next.productYear = y;
  }
  if (input.kind != null) {
    const k = String(input.kind).trim().toLowerCase();
    if (k !== "perpetual" && k !== "term") return { error: "종류는 영구 또는 기간제입니다." };
    next.kind = k;
  }
  if (next.kind === "term") {
    const e = input.expires != null ? String(input.expires).trim() : next.expires || "";
    if (!ISO_DATE.test(e) || Number.isNaN(new Date(`${e}T00:00:00Z`).getTime()))
      return { error: "기간제는 만료일(YYYY-MM-DD)이 필요합니다." };
    next.expires = e;
  } else {
    next.expires = null;
  }
  const fields = { tier: next.tier, productYear: next.productYear, kind: next.kind, expires: next.expires };
  if (input.note != null) {
    const note = String(input.note).trim();
    if (note.length > 300) return { error: "메모는 300자 이내입니다." };
    fields.note = note;
  }
  return { fields, next };
}

/** 사람이 읽는 바뀐 항목 목록 — 이력 표에 그대로 보인다. */
export function describeChanges(before, after) {
  const out = [];
  const label = (k, v) => {
    if (k === "tier") return TIER_LABEL[v] || v || "—";
    if (k === "kind") return v === "perpetual" ? "영구" : v === "term" ? "기간제" : v || "—";
    return v == null || v === "" ? "—" : String(v);
  };
  const names = { tier: "등급", productYear: "제품 연도", kind: "종류", expires: "만료일", note: "메모" };
  for (const k of Object.keys(names)) {
    if (!(k in after)) continue;
    const a = before[k] ?? null;
    const b = after[k] ?? null;
    if (String(a ?? "") !== String(b ?? "")) out.push({ field: k, label: names[k], from: label(k, a), to: label(k, b) });
  }
  return out;
}
