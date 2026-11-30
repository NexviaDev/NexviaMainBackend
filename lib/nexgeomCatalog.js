export const licensePrices = {
  Lite: { perpetual: 750000, yearly: 300000, monthly: 30000 },
  Standard: { perpetual: 3000000, yearly: 1200000, monthly: 120000 },
  Pro: { perpetual: 5000000, yearly: 2000000, monthly: 200000 },
};

export const maintenanceOptions = {
  none: { label: "선택 안 함", years: 0, prices: { Lite: 0, Standard: 0, Pro: 0 } },
  annual: { label: "연간 유지보수", years: 1, prices: { Lite: 150000, Standard: 600000, Pro: 1000000 } },
  three_year: { label: "3년 유지보수", years: 3, prices: { Lite: 450000, Standard: 1800000, Pro: 3000000 } },
  after_third_year: { label: "4년 차 이후 연간", years: 1, prices: { Lite: 260000, Standard: 1050000, Pro: 1750000 } },
};

export function calculateOrder({ plan, period, quantity, maintenance = "none" }) {
  if (!Object.hasOwn(licensePrices, plan) || !Object.hasOwn(licensePrices[plan], period) ||
      !Object.hasOwn(maintenanceOptions, maintenance) || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
    throw new Error("상품 또는 수량을 확인해 주세요.");
  }
  const licenseSupply = licensePrices[plan][period] * quantity;
  const maintenanceSupply = maintenanceOptions[maintenance].prices[plan] * quantity;
  const supply = licenseSupply + maintenanceSupply;
  const vat = Math.round(supply * 0.1);
  return { licenseSupply, maintenanceSupply, supply, vat, total: supply + vat };
}

export function maintenancePeriod(option, paidAt) {
  const selected = maintenanceOptions[option];
  if (!selected || !selected.years) return { startDate: null, endDate: null };
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(paidAt);
  const get = (key) => Number(parts.find((part) => part.type === key)?.value);
  const year = get("year"), month = get("month"), day = get("day");
  const lastDay = new Date(Date.UTC(year + selected.years, month, 0)).getUTCDate();
  const end = new Date(Date.UTC(year + selected.years, month - 1, Math.min(day, lastDay) - 1));
  return { startDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`, endDate: end.toISOString().slice(0, 10) };
}
