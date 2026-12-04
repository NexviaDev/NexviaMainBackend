/**
 * 실결제 주문 → 실제 라이선스 발급 (2026-12-03).
 *
 * 토스 결제가 승인(DONE)되면 주문 수량만큼 코드를 만든다(코드 1개 = PC 1대).
 *   상품 Lite/Standard/Pro → 등급 viewer/cad/re, 제품 연도 = DEFAULT_PRODUCT_YEAR(2027)
 *   영구 → perpetual · 연간 → 결제일부터 1년 · 월간 → 결제일부터 1개월 (term, 만료일 = 시작일 + 기간 − 1일)
 * 좌석(license_seats)과 이력(license_audit)에 남기므로 관리 화면 「라이선스」·「수정·이력」·인증서와 그대로 이어진다.
 */
import { DEFAULT_PRODUCT_YEAR, issueFloating, parseCode, utcNowIso } from "./licenseCrypto.js";
import { insertSeatIssued, writeAudit } from "./licenseStore.js";

export const PLAN_TIER = { Lite: "viewer", Standard: "cad", Pro: "re" };
const PLAN_LABEL = { Lite: "LITE", Standard: "STD", Pro: "PRO" };

/** 결제 시각(KST 날짜) → 기간 만료일. perpetual 이면 null. */
export function orderExpiry(period, paidAt) {
  if (period === "perpetual") return null;
  const months = period === "monthly" ? 1 : 12;
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(paidAt);
  const [y, m, d] = ymd.split("-").map(Number);
  const end = new Date(Date.UTC(y, m - 1 + months, d) - 86400000);
  return end.toISOString().slice(0, 10);
}

/**
 * @param {{ _id: string, plan: string, period: string, quantity: number, buyer: object }} order
 * @param {Date} paidAt
 * @returns {Promise<{ codes: string[], tier: string, kind: string, expires: string|null, productYear: number }>}
 */
export async function issueOrderLicenses(order, paidAt) {
  const tier = PLAN_TIER[order.plan];
  if (!tier) throw new Error("unknown plan");
  const kind = order.period === "perpetual" ? "perpetual" : "term";
  const expires = orderExpiry(order.period, paidAt);
  const productYear = DEFAULT_PRODUCT_YEAR;
  const now = utcNowIso();
  const buyer = {
    name: order.buyer?.name || "", email: order.buyer?.email || "", company: order.buyer?.company || "",
    address: order.buyer?.address || "", phone: order.buyer?.phone || "", industry: order.buyer?.industry || "",
  };
  const codes = [];
  for (let i = 0; i < order.quantity; i++) {
    const code = issueFloating(kind, expires ? new Date(`${expires}T00:00:00Z`) : null, productYear);
    const parsed = parseCode(code);
    await insertSeatIssued({
      codeBody: parsed.body, kind, expires, tier, productYear, buyer,
      note: `주문 ${order._id}`, issuedBy: "toss-order", updatedAt: now,
    });
    await writeAudit("issue-by-order", {
      license_code: parsed.display, order_id: order._id, tier, product_year: productYear, kind, expires, by: "toss-order",
      changes: [{ field: "issue", label: "결제 발급", from: "—", to: `NEXGEOM ${productYear} ${PLAN_LABEL[order.plan]} · ${kind === "perpetual" ? "영구" : `기간제 ~${expires}`}` }],
    });
    codes.push(parsed.display);
  }
  return { codes, tier, kind, expires, productYear };
}
