import test from "node:test";
import assert from "node:assert/strict";
import { calculateOrder, maintenancePeriod } from "../lib/nexgeomCatalog.js";

test("maintenance and license prices use the stated quantities and VAT", () => {
  assert.deepEqual(calculateOrder({ plan: "Standard", period: "yearly", quantity: 2, maintenance: "three_year" }),
    { licenseSupply: 2400000, maintenanceSupply: 3600000, supply: 6000000, vat: 600000, total: 6600000 });
  assert.equal(calculateOrder({ plan: "Lite", period: "perpetual", quantity: 1, maintenance: "after_third_year" }).total, 1111000);
  assert.throws(() => calculateOrder({ plan: "Lite", period: "monthly", quantity: 0 }));
  assert.throws(() => calculateOrder({ plan: "Lite", period: "monthly", quantity: 1, maintenance: "unknown" }));
});

test("maintenance begins on the Korea payment date and includes its last day", () => {
  assert.deepEqual(maintenancePeriod("annual", new Date("2026-11-30T15:30:00Z")), { startDate: "2026-12-01", endDate: "2027-11-30" });
  assert.deepEqual(maintenancePeriod("three_year", new Date("2026-11-30T01:00:00Z")), { startDate: "2026-11-30", endDate: "2029-11-29" });
  assert.deepEqual(maintenancePeriod("none", new Date("2026-11-30T01:00:00Z")), { startDate: null, endDate: null });
});
