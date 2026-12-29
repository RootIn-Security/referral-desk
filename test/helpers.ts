import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import type { RouteOptions } from "fastify";
import { buildApp } from "../src/app.ts";
import { appDatabase } from "../src/config.ts";
import { createVault, hashPassword, hashToken, newToken, totp } from "../src/crypto.ts";
import { createPool } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import type { Role } from "../src/workflow.ts";

// The tests erase this database, so they only run against one meant for testing.
const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://owner:owner@localhost:5434/referral_desk_test");
if (!url.pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a database ending in _test");

export const owner = { host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), user: url.username, password: url.password };
export const appPassword = "test-app-database-password";
const appKey = "test-key-that-is-long-enough-to-use-here";
const vault = createVault(appKey);

const admin = createPool({ ...owner, database: "postgres" }, 1);
await admin.query(`DROP DATABASE IF EXISTS ${owner.database} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${owner.database}`);
await admin.end();
await migrate(owner, appPassword);

/** Skips row-level security, for setting up and checking. */
export const ownerPool = createPool(owner);
export const pool = createPool(appDatabase(owner, appPassword));
export const logs: string[] = [];
export const routes: RouteOptions[] = [];
export const app = await buildApp({
  pool, appKey, onRoute: (route) => routes.push(route), maxInFlight: 20,
  logger: { stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }) },
});

export async function close() {
  await app.close();
  await pool.end();
  await ownerPool.end();
}

export const PASSWORD = "a-long-test-password";
const passwordHash = await hashPassword(PASSWORD);
let count = 0;

export async function clinic(name = "Clinic") {
  const { rows: [row] } = await ownerPool.query<{ id: string; name: string }>("INSERT INTO clinics (name, city, time_zone) VALUES ($1, 'Town', 'America/New_York') RETURNING id, name", [`${name} ${++count}`]);
  return row!;
}

export type Person = { id: string; clinicId: string; email: string; roles: Role[]; cookie: string; secret: Buffer };

/** Someone already signed in, with MFA on. */
export async function person(clinicId: string, ...roles: Role[]): Promise<Person> {
  const email = `person${++count}@test.example`;
  const secret = randomBytes(20);
  const { rows: [user] } = await ownerPool.query<{ id: string }>("INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id", [email, `Person ${count}`, passwordHash]);
  await ownerPool.query("UPDATE users SET totp_secret = $2, totp_enabled = true WHERE id = $1", [user!.id, vault.seal(secret, user!.id)]);
  await ownerPool.query("INSERT INTO memberships (clinic_id, user_id, roles) VALUES ($1, $2, $3)", [clinicId, user!.id, roles]);
  const token = newToken();
  await ownerPool.query("INSERT INTO sessions (token_hash, user_id, clinic_id, mfa_passed) VALUES ($1, $2, $3, true)", [hashToken(token), user!.id, clinicId]);
  return { id: user!.id, clinicId, email, roles, cookie: token, secret };
}

export const codeFor = (secret: Buffer, offset = 0) => totp(secret, Math.floor(Date.now() / 30_000) + offset);

type Method = "GET" | "POST" | "PUT" | "DELETE";
export async function call(who: { cookie: string } | null, method: Method, path: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${path}`, ...(payload && { payload }), ...(who && { cookies: { session: who.cookie } }) });
  return { status: response.statusCode, body: response.body ? response.json() : null, cookie: response.cookies.find((cookie) => cookie.name === "session")?.value };
}

/** Two clinics with staff, one patient and one referral between them. */
export async function scene() {
  const from = await clinic("Family");
  const to = await clinic("Specialists");
  const referrer = await person(from.id, "referrer");
  const coordinator = await person(to.id, "coordinator");
  const clinician = await person(to.id, "clinician");
  const patient = (await call(referrer, "POST", "/patients", { name: `Zebulon Quill ${++count}`, date_of_birth: "1980-02-29", phone: "555-0100" })).body as { id: string; name: string };
  const draft = { to_clinic_id: to.id, patient_id: patient.id, specialty: "Cardiology", urgency: "routine", reason: "Secretreason", summary: "Secretsummary" };
  const { id } = (await call(referrer, "POST", "/referrals", draft)).body as { id: string };
  return { from, to, referrer, coordinator, clinician, patient, draft, id };
}

export async function take(who: Person, id: string, step: string, more: object = {}) {
  const { rows: [row] } = await ownerPool.query<{ version: number }>("SELECT version FROM referrals WHERE id = $1", [id]);
  return call(who, "POST", `/referrals/${id}/steps`, { step, version: row!.version, ...more });
}
