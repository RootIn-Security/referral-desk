import assert from "node:assert/strict";
import { after, test } from "node:test";
import { migrate } from "../src/migrate.ts";
import { app, appPassword, call, close, logs, owner, ownerPool, person, scene, take } from "./helpers.ts";

after(close);
const nextYear = new Date().getFullYear() + 1;

test("migrations run once, even when started together", async () => {
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => migrate(owner, appPassword)))).flat(), []);
});

test("a referral goes from draft to report", async () => {
  const s = await scene();
  const ok = async (...args: Parameters<typeof take>) => assert.equal((await take(...args)).status, 200, args[2]);
  await ok(s.referrer, s.id, "send");
  await ok(s.coordinator, s.id, "request_info", { note: "Latest ECG?" });
  await ok(s.referrer, s.id, "answer", { note: "Normal last week." });
  await ok(s.coordinator, s.id, "accept");
  assert.equal((await take(s.coordinator, s.id, "schedule", { appointment: `${nextYear}-01-15T09:30` })).status, 403, "needs a clinician first");
  await ok(s.coordinator, s.id, "assign", { clinician_id: s.clinician.id });
  await ok(s.coordinator, s.id, "schedule", { appointment: `${nextYear}-01-15T09:30` });
  await ok(s.clinician, s.id, "complete", { note: "All clear." });

  const { body } = await call(s.referrer, "GET", `/referrals/${s.id}`);
  assert.equal(body.status, "completed");
  assert.equal(body.report, "All clear.");
  assert.equal(body.appointment_at, `${nextYear}-01-15T14:30:00.000Z`, "typed in the clinic's time zone");
  assert.deepEqual(body.events.map((event: { action: string }) => event.action), ["created", "send", "request_info", "answer", "accept", "assign", "schedule", "complete"]);
  assert.deepEqual(body.steps, []);
});

test("each side can only take its own steps", async () => {
  const s = await scene();
  await take(s.referrer, s.id, "send");
  for (const step of ["accept", "decline", "assign", "schedule", "complete"]) assert.equal((await take(s.referrer, s.id, step, { note: "x" })).status, 403, step);
  for (const step of ["cancel", "answer", "send"]) assert.equal((await take(s.coordinator, s.id, step, { note: "x" })).status, 403, step);
  assert.equal((await take(s.coordinator, s.id, "decline")).status, 400, "needs a reason");
  assert.equal((await take(s.coordinator, s.id, "assign", { clinician_id: s.referrer.id })).status, 400, "not from this clinic");
});

test("visits must be real times in the future", async () => {
  const s = await scene();
  await take(s.referrer, s.id, "send");
  await take(s.coordinator, s.id, "accept");
  await take(s.coordinator, s.id, "assign", { clinician_id: s.clinician.id });
  for (const appointment of ["2020-01-01T10:00", `${nextYear}-02-30T10:00`, undefined]) {
    assert.equal((await take(s.coordinator, s.id, "schedule", appointment ? { appointment } : {})).status, 400, appointment);
  }
});

test("two people acting at once can't overwrite each other", async () => {
  const s = await scene();
  await take(s.referrer, s.id, "send");
  const results = await Promise.all(["accept", "decline"].map((step) => call(s.coordinator, "POST", `/referrals/${s.id}/steps`, { step, version: 2, note: "x" })));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
});

test("drafts can be edited, and sent referrals can't be rewritten", async () => {
  const s = await scene();
  assert.equal((await call(s.referrer, "PUT", `/referrals/${s.id}`, { ...s.draft, reason: "Better", version: 1 })).status, 200);
  assert.equal((await call(s.referrer, "PUT", `/referrals/${s.id}`, { ...s.draft, version: 1 })).status, 409, "old version");
  await take(s.referrer, s.id, "send");
  assert.equal((await call(s.referrer, "PUT", `/referrals/${s.id}`, { ...s.draft, version: 3 })).status, 409);
  await assert.rejects(ownerPool.query("UPDATE referrals SET summary = 'x' WHERE id = $1", [s.id]), /cannot be rewritten/);
  await take(s.coordinator, s.id, "decline", { note: "Full" });
  await assert.rejects(ownerPool.query("UPDATE referrals SET status = 'sent' WHERE id = $1", [s.id]), /closed referral/);
});

test("bad input is refused without repeating it", async () => {
  const s = await scene();
  const patient = { name: "Ana", date_of_birth: "1980-01-01" };
  for (const bad of [{ ...patient, name: "  " }, { ...patient, date_of_birth: "1980-02-30" }, { ...patient, date_of_birth: "2999-01-01" }, { ...patient, clinic_id: s.to.id }, { name: "Ana" }, { ...patient, email: "nope" }]) {
    assert.equal((await call(s.referrer, "POST", "/patients", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call(s.referrer, "GET", "/referrals/not-an-id")).status, 400);
});

test("search treats wildcards as text", async () => {
  const s = await scene();
  assert.equal((await call(s.referrer, "POST", "/patients/search", { query: "%" })).body.length, 0);
  assert.equal((await call(s.referrer, "POST", "/patients/search", { query: "zebulon" })).body.length, 1);
  assert.equal((await call(s.referrer, "POST", "/referrals/search", { box: "sent", status: "open", query: "ZEBULON" })).body.total, 1);
});

test("urgent referrals waiting for review come first", async () => {
  const s = await scene();
  const { body: { id: urgent } } = await call(s.referrer, "POST", "/referrals", { ...s.draft, urgency: "urgent" });
  await take(s.referrer, urgent, "send");
  await take(s.referrer, s.id, "send");
  const { body } = await call(s.coordinator, "POST", "/referrals/search", { box: "received" });
  assert.deepEqual(body.referrals.map((row: { id: string }) => row.id), [urgent, s.id]);
});

test("every view of a patient is in the audit log, and admins can find it by code", async () => {
  const s = await scene();
  const admin = await person(s.to.id, "admin");
  await take(s.referrer, s.id, "send");
  const { body: referral } = await call(s.coordinator, "GET", `/referrals/${s.id}`);
  await call(s.coordinator, "POST", "/referrals/search", { box: "received" });
  const { body } = await call(admin, "GET", `/audit?code=${referral.code.toLowerCase()}`);
  assert.deepEqual(body.entries.map((entry: { action: string }) => entry.action), ["referral.listed", "referral.viewed"]);
  assert.equal((await call(admin, "GET", "/audit?code=RD-UNKNOWN")).body.entries.length, 0);
  const { rows } = await ownerPool.query("SELECT * FROM audit_log WHERE clinic_id = ANY ($1)", [[s.from.id, s.to.id]]);
  assert.doesNotMatch(JSON.stringify(rows), /Zebulon|Secret/, "IDs only");
});

test("if the audit log can't be written, the patient isn't shown", async () => {
  const s = await scene();
  await ownerPool.query("REVOKE INSERT ON audit_log FROM referral_app");
  try {
    const { status, body } = await call(s.referrer, "GET", `/referrals/${s.id}`);
    assert.equal(status, 500);
    assert.deepEqual(Object.keys(body), ["error"]);
  } finally {
    await ownerPool.query("GRANT INSERT ON audit_log TO referral_app");
  }
});

test("patient details never reach the logs, even from database errors", async () => {
  const s = await scene();
  await call(s.referrer, "GET", `/referrals/${s.id}`);
  await ownerPool.query("ALTER TABLE patients ADD CONSTRAINT test_only CHECK (name <> 'Leaky Name')");
  assert.equal((await call(s.referrer, "POST", "/patients", { name: "Leaky Name", date_of_birth: "1980-01-01" })).status, 500);
  await ownerPool.query("ALTER TABLE patients DROP CONSTRAINT test_only");
  const all = logs.join("");
  assert.match(all, /test_only/, "the cause is logged");
  assert.doesNotMatch(all, /Leaky|Zebulon|Secret|@test\.example/);
});

test("when full, the app refuses quickly and stays healthy", async () => {
  const s = await scene();
  const [health, ...results] = await Promise.all([app.inject("/healthz"), ...Array.from({ length: 60 }, () => call(s.referrer, "GET", `/referrals/${s.id}`))]);
  const count = (status: number) => results.filter((result) => result.status === status).length;
  assert.equal(count(200) + count(503), 60);
  assert.ok(count(503) > 0 && count(200) >= 20, `${count(200)} served, ${count(503)} refused`);
  assert.equal(health!.statusCode, 200);
  assert.equal((await call(s.referrer, "GET", `/referrals/${s.id}`)).status, 200, "recovers");
});
