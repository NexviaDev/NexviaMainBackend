/**
 * NEXCAD license seats / revocations / audit — MongoDB.
 */
import { getDb, isMongoConfigured } from "./mongo.js";

const SEATS = "license_seats";
const REVOCATIONS = "license_revocations";
const AUDIT = "license_audit";

let indexesReady = false;

async function col(name) {
  if (!isMongoConfigured()) {
    const err = new Error("MONGODB_URI is not configured");
    err.code = "mongo_unconfigured";
    throw err;
  }
  const db = await getDb();
  return db.collection(name);
}

export async function ensureLicenseIndexes() {
  if (indexesReady) return;
  const seats = await col(SEATS);
  const revs = await col(REVOCATIONS);
  const audit = await col(AUDIT);
  await Promise.all([
    seats.createIndex({ codeBody: 1 }, { unique: true }),
    seats.createIndex({ machineId: 1 }, { sparse: true }),
    revs.createIndex({ codeBody: 1, machineId: 1 }, { unique: true }),
    revs.createIndex({ revokedAt: -1 }),
    audit.createIndex({ at: -1 }),
  ]);
  indexesReady = true;
}

/** @param {string} action @param {Record<string, unknown>} detail */
export async function writeAudit(action, detail = {}) {
  try {
    const c = await col(AUDIT);
    await c.insertOne({ action, ...detail, at: new Date().toISOString() });
  } catch {
    /* audit must not break API */
  }
}

/** @param {string} codeBody */
export async function findSeat(codeBody) {
  await ensureLicenseIndexes();
  return col(SEATS).then((c) => c.findOne({ codeBody }));
}

/** @param {string} machineId */
export async function findSeatByMachine(machineId) {
  await ensureLicenseIndexes();
  return col(SEATS).then((c) => c.findOne({ machineId }));
}

/**
 * Upsert seat row (admin issue). Clears any existing machine binding.
 * @param {{ codeBody: string, kind: string, expires: string|null, updatedAt: string }} row
 */
export async function upsertSeatIssued(row) {
  await ensureLicenseIndexes();
  const c = await col(SEATS);
  await c.updateOne(
    { codeBody: row.codeBody },
    {
      $set: {
        codeBody: row.codeBody,
        kind: row.kind,
        expires: row.expires,
        machineId: null,
        activatedAt: null,
        updatedAt: row.updatedAt,
      },
    },
    { upsert: true }
  );
}

/**
 * Activate / re-activate seat for machine.
 * @param {{ codeBody: string, kind: string, expires: string|null, machineId: string, activatedAt: string, updatedAt: string }} row
 */
export async function upsertSeatActivated(row) {
  await ensureLicenseIndexes();
  const c = await col(SEATS);
  await c.updateOne(
    { codeBody: row.codeBody },
    {
      $set: {
        kind: row.kind,
        expires: row.expires,
        machineId: row.machineId,
        activatedAt: row.activatedAt,
        updatedAt: row.updatedAt,
      },
      $setOnInsert: { codeBody: row.codeBody },
    },
    { upsert: true }
  );
}

/** @param {string} codeBody @param {string} updatedAt */
export async function clearSeat(codeBody, updatedAt) {
  await ensureLicenseIndexes();
  const c = await col(SEATS);
  await c.updateOne(
    { codeBody },
    { $set: { machineId: null, activatedAt: null, updatedAt } }
  );
}

/** @param {string} codeBody @param {string} machineId */
export async function deleteRevocation(codeBody, machineId) {
  await ensureLicenseIndexes();
  const c = await col(REVOCATIONS);
  await c.deleteOne({ codeBody, machineId });
}

/**
 * @param {{ codeBody: string, machineId: string, revokedAt: string, reason: string }} row
 */
export async function upsertRevocation(row) {
  await ensureLicenseIndexes();
  const c = await col(REVOCATIONS);
  await c.updateOne(
    { codeBody: row.codeBody, machineId: row.machineId },
    {
      $set: {
        revokedAt: row.revokedAt,
        reason: row.reason,
      },
      $setOnInsert: {
        codeBody: row.codeBody,
        machineId: row.machineId,
      },
    },
    { upsert: true }
  );
}

/** @param {string} codeBody @param {string} machineId */
export async function findRevocation(codeBody, machineId) {
  await ensureLicenseIndexes();
  return col(REVOCATIONS).then((c) => c.findOne({ codeBody, machineId }));
}

export async function listSeats(limit = 200) {
  await ensureLicenseIndexes();
  const c = await col(SEATS);
  return c.find({}).sort({ updatedAt: -1 }).limit(Math.min(limit, 500)).toArray();
}

export async function listRevocations(limit = 100) {
  await ensureLicenseIndexes();
  const c = await col(REVOCATIONS);
  return c.find({}).sort({ revokedAt: -1 }).limit(Math.min(limit, 500)).toArray();
}

export async function listAudit(limit = 100) {
  await ensureLicenseIndexes();
  const c = await col(AUDIT);
  return c.find({}).sort({ at: -1 }).limit(Math.min(limit, 500)).toArray();
}
