/**
 * NEXCAD license API — https://www.nexvia.co.kr/api/license/v1/*
 * Contract matches Nexvia-CAD-Viewer license-server/server.py
 */
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { isMongoConfigured } from "../lib/mongo.js";
import {
  OFFLINE_LEASE_DAYS,
  formatDisplay,
  issueFloating,
  leaseUntilIso,
  makeEntitlementToken,
  normalizeMachineId,
  parseCode,
  todayLocalIso,
  utcNowIso,
} from "../lib/licenseCrypto.js";
import {
  clearSeat,
  deleteRevocation,
  findRevocation,
  findSeat,
  findSeatByMachine,
  listAudit,
  listRevocations,
  listSeats,
  upsertRevocation,
  upsertSeatActivated,
  upsertSeatIssued,
  writeAudit,
} from "../lib/licenseStore.js";

const router = Router();

const ADMIN_TOKEN = String(process.env.NEXVIA_LICENSE_ADMIN_TOKEN || "").trim();

const licenseLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "rate_limited" },
});

const adminLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "rate_limited" },
});

function requireMongo(res) {
  if (!isMongoConfigured()) {
    res.status(503).json({
      ok: false,
      error: "mongo_unconfigured",
      message: "MONGODB_URI 가 backend/.env 에 설정되지 않았습니다.",
    });
    return false;
  }
  return true;
}

function requireAdmin(req, res) {
  if (!ADMIN_TOKEN || (process.env.NODE_ENV === "production" && ADMIN_TOKEN.length < 24)) {
    res.status(503).json({ ok: false, error: "admin_disabled" });
    return false;
  }
  const token = String(req.headers["x-admin-token"] ?? "").trim();
  if (!token || token !== ADMIN_TOKEN) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return false;
  }
  return true;
}

router.get("/v1/health", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    service: "nexvia-license",
    seats: "1_per_key",
    offline_lease_days: OFFLINE_LEASE_DAYS,
    base: "/api/license",
    mongo: isMongoConfigured(),
  });
});

router.post("/v1/admin/issue", adminLimiter, async (req, res) => {
  if (!requireAdmin(req, res) || !requireMongo(res)) return;
  try {
    const kind = String(req.body?.kind || "perpetual").toLowerCase();
    const expiresS = req.body?.expires ? String(req.body.expires).trim() : null;
    let expires = null;
    if (expiresS) {
      const d = new Date(`${expiresS}T00:00:00.000Z`);
      if (Number.isNaN(d.getTime())) {
        return res.status(400).json({ ok: false, error: "invalid expires" });
      }
      expires = d;
    }
    if (kind !== "perpetual" && kind !== "term") {
      return res.status(400).json({ ok: false, error: "kind must be perpetual|term" });
    }
    const code = issueFloating(kind, expires);
    const parsed = parseCode(code);
    const now = utcNowIso();
    await upsertSeatIssued({
      codeBody: parsed.body,
      kind: parsed.kind,
      expires: parsed.expires,
      updatedAt: now,
    });
    await writeAudit("issue", {
      license_code: code,
      kind: parsed.kind,
      expires: parsed.expires,
    });
    return res.json({
      ok: true,
      license_code: code,
      kind: parsed.kind,
      expires: parsed.expires,
    });
  } catch (e) {
    return res.status(400).json({ ok: false, error: String(e?.message || e) });
  }
});

router.post("/v1/admin/force-return", adminLimiter, async (req, res) => {
  if (!requireAdmin(req, res) || !requireMongo(res)) return;
  try {
    const code = req.body?.license_code || req.body?.code || "";
    let machineId = normalizeMachineId(req.body?.machine_id);
    const now = utcNowIso();
    let body = null;
    let row = null;

    if (code) {
      const parsed = parseCode(String(code));
      body = parsed.body;
      row = await findSeat(body);
    } else if (machineId) {
      row = await findSeatByMachine(machineId);
      if (row) body = row.codeBody;
    } else {
      return res.status(400).json({ ok: false, error: "license_code or machine_id required" });
    }

    if (!row) {
      return res.status(404).json({ ok: false, error: "not_found" });
    }

    const mid = machineId || row.machineId || "";
    if (mid) {
      await upsertRevocation({
        codeBody: body,
        machineId: mid,
        revokedAt: now,
        reason: String(req.body?.reason || "admin_force_return"),
      });
    }
    await clearSeat(body, now);
    await writeAudit("force-return", {
      license_code: formatDisplay(body),
      machine_id: mid || null,
      reason: req.body?.reason || "admin_force_return",
    });
    return res.json({
      ok: true,
      message: "forced_return",
      license_code: body ? formatDisplay(body) : null,
      machine_id: mid || null,
    });
  } catch (e) {
    return res.status(400).json({ ok: false, error: String(e?.message || e) });
  }
});

router.get("/v1/admin/seats", adminLimiter, async (req, res) => {
  if (!requireAdmin(req, res) || !requireMongo(res)) return;
  const limit = Number(req.query.limit) || 200;
  const seats = await listSeats(limit);
  return res.json({
    ok: true,
    seats: seats.map((s) => ({
      license_code: formatDisplay(s.codeBody),
      kind: s.kind,
      expires: s.expires ?? null,
      machine_id: s.machineId ?? null,
      activated_at: s.activatedAt ?? null,
      updated_at: s.updatedAt ?? null,
    })),
  });
});

router.get("/v1/admin/revocations", adminLimiter, async (req, res) => {
  if (!requireAdmin(req, res) || !requireMongo(res)) return;
  const limit = Number(req.query.limit) || 100;
  const rows = await listRevocations(limit);
  return res.json({
    ok: true,
    revocations: rows.map((r) => ({
      license_code: formatDisplay(r.codeBody),
      machine_id: r.machineId,
      revoked_at: r.revokedAt,
      reason: r.reason ?? null,
    })),
  });
});

router.get("/v1/admin/audit", adminLimiter, async (req, res) => {
  if (!requireAdmin(req, res) || !requireMongo(res)) return;
  const limit = Number(req.query.limit) || 100;
  const rows = await listAudit(limit);
  return res.json({ ok: true, audit: rows });
});

router.post("/v1/activate", licenseLimiter, async (req, res) => {
  if (!requireMongo(res)) return;
  try {
    const code = req.body?.license_code || req.body?.code || "";
    const machineId = normalizeMachineId(req.body?.machine_id);
    if (machineId.length !== 64) {
      return res.status(400).json({ ok: false, error: "machine_id must be 64 hex chars" });
    }
    const parsed = parseCode(String(code));
    if (!parsed.floating) {
      return res.status(400).json({ ok: false, error: "floating key required" });
    }
    if (parsed.kind === "term" && parsed.expires) {
      if (todayLocalIso() > parsed.expires) {
        return res.status(403).json({ ok: false, error: "license expired" });
      }
    }

    const body = parsed.body;
    const now = utcNowIso();
    const row = await findSeat(body);
    if (row) {
      const bound = row.machineId;
      if (bound && bound !== machineId) {
        return res.status(409).json({
          ok: false,
          error: "seat_in_use",
          message: "Already activated on another PC. Return or force-return first.",
        });
      }
    }

    await upsertSeatActivated({
      codeBody: body,
      kind: parsed.kind,
      expires: parsed.expires,
      machineId,
      activatedAt: now,
      updatedAt: now,
    });
    await deleteRevocation(body, machineId);

    const lease = leaseUntilIso();
    const entitlement = {
      v: 1,
      license_code: parsed.display,
      machine_id: machineId,
      kind: parsed.kind,
      expires: parsed.expires,
      activated_at: now,
      lease_until: lease,
      offline_lease_days: OFFLINE_LEASE_DAYS,
    };
    const token = makeEntitlementToken(entitlement);
    await writeAudit("activate", {
      license_code: parsed.display,
      machine_id: machineId,
    });
    return res.json({
      ok: true,
      entitlement,
      token,
      lease_until: lease,
    });
  } catch (e) {
    return res.status(400).json({ ok: false, error: String(e?.message || e) });
  }
});

router.post("/v1/deactivate", licenseLimiter, async (req, res) => {
  if (!requireMongo(res)) return;
  try {
    const code = req.body?.license_code || req.body?.code || "";
    const machineId = normalizeMachineId(req.body?.machine_id);
    const parsed = parseCode(String(code));
    const body = parsed.body;
    const now = utcNowIso();
    const row = await findSeat(body);
    if (!row || !row.machineId) {
      return res.json({ ok: true, message: "already_free" });
    }
    if (machineId && row.machineId !== machineId) {
      return res.status(403).json({
        ok: false,
        error: "machine_mismatch",
        message: "Only the activated PC can return this seat.",
      });
    }
    await clearSeat(body, now);
    await writeAudit("deactivate", {
      license_code: parsed.display,
      machine_id: machineId || row.machineId,
    });
    return res.json({ ok: true, message: "returned" });
  } catch (e) {
    return res.status(400).json({ ok: false, error: String(e?.message || e) });
  }
});

router.post("/v1/status", licenseLimiter, async (req, res) => {
  if (!requireMongo(res)) return;
  try {
    const code = req.body?.license_code || req.body?.code || "";
    const machineId = normalizeMachineId(req.body?.machine_id);
    if (machineId.length !== 64) {
      return res.status(400).json({ ok: false, error: "machine_id must be 64 hex chars" });
    }
    const parsed = parseCode(String(code));
    const body = parsed.body;

    const [rev, row] = await Promise.all([findRevocation(body, machineId), findSeat(body)]);

    if (rev && (!row || !row.machineId || row.machineId !== machineId)) {
      return res.json({
        ok: true,
        state: "forced_return",
        message: "License was force-returned by administrator.",
        offline_lease_days: OFFLINE_LEASE_DAYS,
      });
    }

    if (!row || !row.machineId) {
      return res.json({
        ok: true,
        state: "not_active",
        message: "Not registered on this seat.",
        offline_lease_days: OFFLINE_LEASE_DAYS,
      });
    }

    if (row.machineId !== machineId) {
      return res.json({
        ok: true,
        state: "seat_mismatch",
        message: "Seat is bound to another machine.",
        offline_lease_days: OFFLINE_LEASE_DAYS,
      });
    }

    if (parsed.kind === "term" && parsed.expires) {
      if (todayLocalIso() > parsed.expires) {
        return res.json({
          ok: true,
          state: "expired",
          message: "License term expired.",
          offline_lease_days: OFFLINE_LEASE_DAYS,
        });
      }
    }

    const lease = leaseUntilIso();
    return res.json({
      ok: true,
      state: "active",
      message: "Registered",
      lease_until: lease,
      offline_lease_days: OFFLINE_LEASE_DAYS,
      kind: parsed.kind,
      expires: parsed.expires,
    });
  } catch (e) {
    return res.status(400).json({ ok: false, error: String(e?.message || e) });
  }
});

export default router;
