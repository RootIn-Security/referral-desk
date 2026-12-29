// One clinic must never see another's patients, even if the app's own checks fail.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { assertIsolated, transaction } from "../src/db.ts";
import type { Role } from "../src/workflow.ts";
import { app, call, clinic, close, ownerPool, person, pool, routes, scene, take } from "./helpers.ts";

after(close);
const denied = { code: "42501" };

test("every table that belongs to a clinic has row-level security", async () => {
  const { rows } = await ownerPool.query("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT relrowsecurity ORDER BY 1");
  // Sign-in needs these before it knows who is asking. They hold no patient data. Think hard before adding to this list.
  assert.deepEqual(rows.map((row) => row.relname), ["clinics", "migrations", "sessions", "users"]);
});

test("the app refuses to run as a user that bypasses row-level security", async () => {
  await assertIsolated(pool);
  await assert.rejects(assertIsolated(ownerPool), /bypasses/);
});

test("without an identity, the database shows nothing", async () => {
  await scene();
  for (const table of ["patients", "referrals", "referral_events", "messages", "memberships", "invitations", "audit_log"]) {
    assert.equal((await pool.query(`SELECT FROM ${table}`)).rowCount, 0, table);
  }
});

test("an identity doesn't leak to the next request on the same connection", async () => {
  const { referrer } = await scene();
  await Promise.all(Array.from({ length: 10 }, () => transaction(pool, { userId: referrer.id, clinicId: referrer.clinicId, roles: ["referrer"] }, (c) => c.query("SELECT FROM patients"))));
  for (let i = 0; i < 10; i++) assert.equal((await pool.query("SELECT FROM patients")).rowCount, 0);
});

test("every API route needs a sign-in, except those listed here", async () => {
  const open: string[] = [];
  for (const { method, url } of routes) {
    if (!url.startsWith("/api/") || method === "HEAD") continue;
    const response = await app.inject({ method: method as "GET", url: url.replace(":id", "00000000-0000-0000-0000-000000000000"), ...(method === "GET" ? {} : { payload: {} }) });
    if (response.statusCode !== 401) open.push(`${method} ${url}`);
  }
  assert.deepEqual(open.sort(), ["POST /api/invitations/accept", "POST /api/invitations/view", "POST /api/session"]);
});

test("a third clinic can't see, change or find a referral", async () => {
  const s = await scene();
  await take(s.referrer, s.id, "send");
  const other = await clinic("Other");
  const outsider = await person(other.id, "referrer", "coordinator", "clinician", "admin");
  for (const [method, path, payload] of [
    ["GET", `/referrals/${s.id}`],
    ["PUT", `/referrals/${s.id}`, { ...s.draft, version: 1 }],
    ["POST", `/referrals/${s.id}/steps`, { step: "accept", version: 2 }],
    ["POST", `/referrals/${s.id}/messages`, { body: "hello", internal: false }],
  ] as const) assert.equal((await call(outsider, method, path, payload)).status, 404, `${method} ${path}`);
  for (const box of ["sent", "received"]) assert.equal((await call(outsider, "POST", "/referrals/search", { box })).body.total, 0);
  assert.deepEqual((await call(outsider, "POST", "/patients/search", { query: "" })).body, []);
  assert.equal((await call(outsider, "GET", "/audit")).body.entries.some((entry: { referral_id: string }) => entry.referral_id === s.id), false);
});

test("the database blocks a third clinic by itself", async () => {
  const s = await scene();
  await take(s.referrer, s.id, "send");
  const other = await clinic("Other");
  const outsider = await person(other.id, "referrer", "coordinator", "clinician", "admin");
  const as = { userId: outsider.id, clinicId: other.id, roles: outsider.roles };
  const run = (sql: string, values: unknown[]) => transaction(pool, as, (c) => c.query(sql, values));

  assert.equal((await run("SELECT FROM referrals WHERE id = $1", [s.id])).rowCount, 0);
  assert.equal((await run("SELECT FROM patients WHERE id = $1", [s.patient.id])).rowCount, 0);
  assert.equal((await run("SELECT FROM referral_events WHERE referral_id = $1", [s.id])).rowCount, 0);
  assert.equal((await run("UPDATE referrals SET to_clinic_id = $2 WHERE id = $1", [s.id, other.id])).rowCount, 0);
  await assert.rejects(run("INSERT INTO messages (referral_id, clinic_id, user_id, internal, body) VALUES ($1, $2, $3, false, 'x')", [s.id, other.id, outsider.id]), denied);
  await assert.rejects(run("INSERT INTO patients (clinic_id, name, date_of_birth) VALUES ($1, 'x', '2000-01-01')", [s.from.id]), denied);
  // Someone else's patient on your own referral would reveal them to both clinics.
  await assert.rejects(
    run(`INSERT INTO referrals (code, from_clinic_id, to_clinic_id, patient_id, specialty, urgency, reason, summary, created_by)
         VALUES ('RD-STOLEN', $1, $2, $3, 'x', 'routine', 'x', 'x', $4)`, [other.id, s.to.id, s.patient.id, outsider.id]),
    { code: "23503" },
  );
});

test("a referral can't use another clinic's patient or be sent to your own clinic", async () => {
  const a = await scene();
  const b = await scene();
  assert.equal((await call(a.referrer, "POST", "/referrals", { ...a.draft, patient_id: b.patient.id })).status, 400);
  assert.equal((await call(a.referrer, "POST", "/referrals", { ...a.draft, to_clinic_id: a.from.id })).status, 400);
});

test("drafts are private to the clinic writing them", async () => {
  const s = await scene();
  assert.equal((await call(s.coordinator, "GET", `/referrals/${s.id}`)).status, 404);
  await take(s.referrer, s.id, "send");
  assert.equal((await call(s.coordinator, "GET", `/referrals/${s.id}`)).status, 200);
});

test("clinicians see only what's assigned to them", async () => {
  const s = await scene();
  const colleague = await person(s.to.id, "clinician");
  await take(s.referrer, s.id, "send");
  assert.equal((await call(s.clinician, "GET", `/referrals/${s.id}`)).status, 404);
  assert.equal((await take(s.coordinator, s.id, "assign", { clinician_id: s.clinician.id })).status, 200);
  assert.equal((await call(s.clinician, "GET", `/referrals/${s.id}`)).status, 200);
  assert.equal((await call(colleague, "GET", `/referrals/${s.id}`)).status, 404);
});

test("admins manage people without seeing patients", async () => {
  const s = await scene();
  await take(s.referrer, s.id, "send");
  for (const clinicId of [s.from.id, s.to.id]) {
    const admin = await person(clinicId, "admin");
    assert.equal((await call(admin, "GET", `/referrals/${s.id}`)).status, 404);
    assert.equal((await call(admin, "POST", "/patients/search", { query: "" })).status, 403);
  }
});

test("only admins reach the team and the audit log", async () => {
  const s = await scene();
  for (const path of ["/team", "/audit"]) assert.equal((await call(s.coordinator, "GET", path)).status, 403);
  const seen = await transaction(pool, { userId: s.coordinator.id, clinicId: s.to.id, roles: ["coordinator"] as Role[] }, (c) => c.query("SELECT FROM audit_log"));
  assert.equal(seen.rowCount, 0);
});

test("internal notes stay inside the clinic that wrote them", async () => {
  const s = await scene();
  await take(s.referrer, s.id, "send");
  await call(s.coordinator, "POST", `/referrals/${s.id}/messages`, { body: "Between us", internal: true });
  await call(s.coordinator, "POST", `/referrals/${s.id}/messages`, { body: "For both", internal: false });
  const bodies = async (who: typeof s.referrer) => (await call(who, "GET", `/referrals/${s.id}`)).body.messages.map((m: { body: string }) => m.body);
  assert.deepEqual(await bodies(s.referrer), ["For both"]);
  assert.deepEqual(await bodies(s.coordinator), ["Between us", "For both"]);
});

test("someone in two clinics sees only the one they are working in", async () => {
  const a = await scene();
  const b = await scene();
  await ownerPool.query("INSERT INTO memberships (clinic_id, user_id, roles) VALUES ($1, $2, '{referrer}')", [b.from.id, a.referrer.id]);
  assert.equal((await call(a.referrer, "GET", `/referrals/${b.id}`)).status, 404);
  assert.equal((await call(a.referrer, "PUT", "/session/clinic", { clinic_id: b.from.id })).status, 204);
  assert.equal((await call(a.referrer, "GET", `/referrals/${b.id}`)).status, 200);
  assert.equal((await call(a.referrer, "GET", `/referrals/${a.id}`)).status, 404);
  assert.equal((await call(a.referrer, "PUT", "/session/clinic", { clinic_id: a.to.id })).status, 404);
});

test("nobody can edit or delete the audit log, or delete records", async () => {
  const s = await scene();
  const as = { userId: s.referrer.id, clinicId: s.from.id, roles: ["referrer", "admin"] as Role[] };
  for (const sql of ["UPDATE audit_log SET action = 'x'", "DELETE FROM audit_log", "TRUNCATE audit_log", "DELETE FROM referrals", "DELETE FROM patients", "UPDATE messages SET body = 'x'", "DELETE FROM referral_events"]) {
    await assert.rejects(transaction(pool, as, (c) => c.query(sql)), denied, sql);
  }
  // Nor write entries in someone else's name.
  await assert.rejects(transaction(pool, as, (c) => c.query("INSERT INTO audit_log (clinic_id, user_id, action) VALUES ($1, $2, 'x')", [s.from.id, s.coordinator.id])), denied);
});
