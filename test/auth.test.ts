import assert from "node:assert/strict";
import { after, test } from "node:test";
import { totp, totpStep } from "../src/crypto.ts";
import { app, call, clinic, close, codeFor, ownerPool, PASSWORD, person } from "./helpers.ts";

after(close);
const signIn = (email: string, password = PASSWORD) => call(null, "POST", "/session", { email, password });
const noMfa = (id: string) => ownerPool.query("UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE id = $1", [id]);

test("codes match the published examples (RFC 6238)", () => {
  const secret = Buffer.from("12345678901234567890");
  for (const [time, code] of [[59, "94287082"], [1111111109, "07081804"], [1234567890, "89005924"], [20000000000, "65353130"]] as const) {
    assert.equal(totp(secret, Math.floor(time / 30), 8), code);
  }
  assert.equal(totpStep(secret, totp(secret, 100), 100 * 30_000 + 45_000), 100, "one step late is fine");
  assert.equal(totpStep(secret, totp(secret, 100), 100 * 30_000 + 75_000), null, "two is not");
});

test("signing in takes a password and a code, and the code works once", async () => {
  const user = await person((await clinic()).id, "referrer");
  const first = await signIn(user.email.toUpperCase());
  assert.equal(first.status, 204);
  const half = { cookie: first.cookie! };
  assert.equal((await call(half, "GET", "/session")).body.stage, "mfa");
  assert.equal((await call(half, "POST", "/referrals/search", { box: "sent" })).status, 403);
  assert.equal((await call(half, "POST", "/account/mfa/start")).status, 403);

  const code = codeFor(user.secret);
  const second = await call(half, "POST", "/session/mfa", { code });
  assert.equal(second.status, 204);
  assert.equal((await call({ cookie: second.cookie! }, "POST", "/referrals/search", { box: "sent" })).status, 200);
  assert.equal((await call(half, "GET", "/session")).status, 401, "the earlier cookie stops working");

  const again = await signIn(user.email);
  assert.equal((await call({ cookie: again.cookie! }, "POST", "/session/mfa", { code })).status, 401);
});

test("wrong passwords lock the account, also when sent all at once", async () => {
  const user = await person((await clinic()).id, "referrer");
  await Promise.all(Array.from({ length: 15 }, () => signIn(user.email, "wrong-password")));
  const { rows: [row] } = await ownerPool.query("SELECT failed_attempts FROM users WHERE id = $1", [user.id]);
  assert.equal(row.failed_attempts, 5, "only five were checked");
  const locked = await signIn(user.email);
  const unknown = await signIn("nobody@test.example");
  assert.equal(locked.status, 401);
  assert.deepEqual(locked.body, unknown.body, "doesn't reveal which accounts exist");
  await ownerPool.query("UPDATE users SET locked_until = now() - interval '1 second' WHERE id = $1", [user.id]);
  assert.equal((await signIn(user.email)).status, 204);
});

test("knowing the password doesn't allow endless code guesses", async () => {
  const user = await person((await clinic()).id, "referrer");
  const statuses = [];
  for (let i = 0; i < 8; i++) {
    const { status, cookie } = await signIn(user.email);
    statuses.push(status);
    if (cookie) await call({ cookie }, "POST", "/session/mfa", { code: "000000" });
  }
  assert.equal(statuses.at(-1), 401);
});

test("everyone must turn on MFA before anything else", async () => {
  const home = await clinic();
  for (const role of ["referrer", "coordinator", "clinician"] as const) {
    const user = await person(home.id, role);
    await noMfa(user.id);
    assert.equal((await call(user, "GET", "/session")).body.stage, "setup", role);
    assert.equal((await call(user, "POST", "/referrals/search", { box: "sent" })).status, 403, role);
  }
  const user = await person(home.id, "admin");
  await noMfa(user.id);
  assert.equal((await call(user, "GET", "/session")).body.stage, "setup");
  assert.equal((await call(user, "GET", "/team")).status, 403);
  const { body } = await call(user, "POST", "/account/mfa/start");
  assert.match(body.uri, /^otpauth:\/\/totp\//);
  const bits = [...(body.key as string)].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  assert.equal((await call(user, "POST", "/account/mfa/confirm", { code: codeFor(secret) })).status, 204);
  assert.equal((await call(user, "GET", "/team")).status, 200);
  assert.equal((await call(user, "POST", "/account/mfa/start")).status, 409, "can't be replaced once on");
  const { rows: [row] } = await ownerPool.query("SELECT totp_secret FROM users WHERE id = $1", [user.id]);
  assert.ok(!Buffer.from(row.totp_secret, "base64").includes(secret), "stored encrypted");
});

test("sessions end when idle, when old, and on sign-out", async () => {
  const clinicId = (await clinic()).id;
  for (const change of ["last_seen = now() - interval '16 minutes'", "created_at = now() - interval '13 hours'"]) {
    const user = await person(clinicId, "referrer");
    await ownerPool.query(`UPDATE sessions SET ${change} WHERE user_id = $1`, [user.id]);
    assert.equal((await call(user, "GET", "/session")).status, 401, change);
  }
  const user = await person(clinicId, "referrer");
  assert.equal((await call(user, "DELETE", "/session")).status, 204);
  assert.equal((await call(user, "GET", "/session")).status, 401, "a copied cookie stops working too");
});

test("removing someone or changing their role applies at once", async () => {
  const clinicId = (await clinic()).id;
  const admin = await person(clinicId, "admin");
  const user = await person(clinicId, "referrer");
  assert.equal((await call(admin, "PUT", `/team/${user.id}`, { roles: ["coordinator"], active: true })).status, 204);
  assert.equal((await call(user, "POST", "/patients/search", { query: "" })).status, 403);
  assert.equal((await call(admin, "PUT", `/team/${user.id}`, { roles: ["coordinator"], active: false })).status, 204);
  assert.equal((await call(user, "GET", "/session")).status, 401);
  assert.equal((await signIn(user.email)).status, 403);
  assert.equal((await call(admin, "PUT", `/team/${admin.id}`, { roles: ["referrer"], active: true })).status, 400, "not yourself");
});

test("an invitation creates one account, once", async () => {
  const home = await clinic();
  const admin = await person(home.id, "admin");
  const { body: { token } } = await call(admin, "POST", "/team/invitations", { name: "New Person", email: "New@test.example", roles: ["referrer"] });
  assert.equal((await call(null, "POST", "/invitations/view", { token })).body.clinic_name, home.name);
  assert.equal((await call(null, "POST", "/invitations/accept", { token, password: "short" })).status, 400);
  const results = await Promise.all([1, 2].map(() => call(null, "POST", "/invitations/accept", { token, password: "another-long-password" })));
  assert.equal(results.filter((result) => result.status === 204).length, 1);
  assert.equal((await signIn("new@test.example", "another-long-password")).status, 204);
  assert.equal((await call(null, "POST", "/invitations/view", { token })).status, 404);
});

test("an invitation can't take over an existing account", async () => {
  const user = await person((await clinic()).id, "referrer");
  const second = await clinic();
  const admin = await person(second.id, "admin");
  const { body: { token } } = await call(admin, "POST", "/team/invitations", { name: "X", email: user.email, roles: ["coordinator"] });
  assert.equal((await call(null, "POST", "/invitations/accept", { token, password: "attacker-password" })).status, 400);
  assert.equal((await call(null, "POST", "/invitations/accept", { token, password: PASSWORD })).status, 204);
  assert.equal((await call(user, "GET", "/session")).body.clinics.length, 2);
  // And now that they work in two clinics, one can't weaken their sign-in for the other.
  assert.equal((await call(admin, "DELETE", `/team/${user.id}/mfa`)).status, 409);
});

test("an admin can bring back someone who left, with a new invitation", async () => {
  const home = await clinic();
  const admin = await person(home.id, "admin");
  const user = await person(home.id, "referrer");
  await call(admin, "PUT", `/team/${user.id}`, { roles: ["referrer"], active: false });
  const { body: { token } } = await call(admin, "POST", "/team/invitations", { name: "X", email: user.email, roles: ["coordinator"] });
  assert.equal((await call(null, "POST", "/invitations/accept", { token, password: PASSWORD })).status, 204);
  assert.deepEqual((await call(user, "GET", "/session")).body.roles, ["coordinator"]);
});

test("changing a password signs out everywhere else", async () => {
  const user = await person((await clinic()).id, "referrer");
  const other = await signIn(user.email);
  assert.equal((await call(user, "PUT", "/account/password", { current: "wrong-password", new: "a-brand-new-password" })).status, 400);
  assert.equal((await call(user, "PUT", "/account/password", { current: PASSWORD, new: "a-brand-new-password" })).status, 204);
  assert.equal((await call({ cookie: other.cookie! }, "GET", "/session")).status, 401);
  assert.equal((await call(user, "GET", "/session")).status, 200);
});

test("requests from other sites are blocked, and cookies are locked down", async () => {
  const user = await person((await clinic()).id, "referrer");
  const cross = await app.inject({ method: "DELETE", url: "/api/session", cookies: { session: user.cookie }, headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(cross.statusCode, 403);
  const response = await app.inject({ method: "POST", url: "/api/session", payload: { email: user.email, password: PASSWORD }, headers: { "x-forwarded-proto": "https" } });
  assert.match(String(response.headers["set-cookie"]), /HttpOnly; Secure; SameSite=Strict/);
});
