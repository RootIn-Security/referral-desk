import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Services } from "../app.ts";
import { base32, hashPassword, hashToken, newToken, totpStep, verifyPassword } from "../crypto.ts";
import { identify, transaction } from "../db.ts";
import { audit, body, email, Problem, type Session, sessionOf, text, uuid } from "../http.ts";
import type { Role } from "../workflow.ts";

const IDLE_MINUTES = 15;
const MAX_HOURS = 12;
const MAX_ATTEMPTS = 5;
const WRONG = "Email or password is incorrect, or the account is locked for a few minutes.";
const WRONG_CODE = "That code didn't work. Wait for the next one and try again.";

const password = { type: "string", minLength: 12, maxLength: 128 };
const code = { type: "string", pattern: "^\\d{6}$" };
// By address, and loose, because a whole clinic can share one. The account lock does the real work.
const limited = { rateLimit: { max: 100, timeWindow: "10 minutes" } };

type User = { id: string; name: string; password_hash: string; totp_secret: string | null; totp_enabled: boolean };
type Member = { clinic_id: string; name: string; time_zone: string; roles: Role[] };

export async function loadSession({ pool }: Services, request: FastifyRequest): Promise<Session | null> {
  const token = request.cookies.session;
  if (!token) return null;
  const tokenHash = hashToken(token);
  return transaction(pool, {}, async (client) => {
    const { rows: [session] } = await client.query<{
      user_id: string; clinic_id: string; mfa_passed: boolean; stale: boolean; name: string; email: string; totp_enabled: boolean;
    }>(
      `SELECT s.user_id, s.clinic_id, s.mfa_passed, s.last_seen < now() - interval '1 minute' AS stale, u.name, u.email, u.totp_enabled
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.last_seen > now() - make_interval(mins => $2) AND s.created_at > now() - make_interval(hours => $3)`,
      [tokenHash, IDLE_MINUTES, MAX_HOURS],
    );
    if (!session) return null;
    // At most one write a minute per session.
    if (session.stale) await client.query("UPDATE sessions SET last_seen = now() WHERE token_hash = $1", [tokenHash]);
    // Read on every request, so removing someone or changing their role applies at once.
    await identify(client, { userId: session.user_id });
    const members = await memberships(client);
    const current = members.find((member) => member.clinic_id === session.clinic_id);
    if (!current) return null;
    return {
      tokenHash, userId: session.user_id, clinicId: current.clinic_id, roles: current.roles,
      stage: !session.mfa_passed ? "mfa" : !session.totp_enabled ? "setup" : "ready",
      name: session.name, email: session.email, mfaEnabled: session.totp_enabled, clinicName: current.name, timeZone: current.time_zone,
      clinics: members.map((member) => ({ id: member.clinic_id, name: member.name })),
    };
  });
}

type Client = Parameters<Parameters<typeof transaction>[2]>[0];

/** The clinics of the person this transaction runs as. */
async function memberships(client: Client): Promise<Member[]> {
  const { rows } = await client.query<Member>(
    `SELECT m.clinic_id, c.name, c.time_zone, m.roles FROM memberships m JOIN clinics c ON c.id = m.clinic_id
     WHERE m.user_id = app.user_id() AND m.active ORDER BY c.name`,
  );
  return rows;
}

export function authRoutes(app: FastifyInstance, { pool, vault }: Services) {
  /** Counts an attempt before checking it, so many guesses sent at once can't get around the limit. */
  async function startAttempt(userId: string): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE users SET
         failed_attempts = CASE WHEN locked_until IS NULL THEN failed_attempts + 1 ELSE 1 END,
         locked_until = CASE WHEN locked_until IS NULL AND failed_attempts + 1 >= $2 THEN now() + interval '15 minutes' END
       WHERE id = $1 AND (locked_until IS NULL OR locked_until < now())`,
      [userId, MAX_ATTEMPTS],
    );
    return rowCount === 1;
  }
  /** A correct answer takes back its own attempt. Only a complete sign-in clears the rest, or someone who
   *  knows the password could reset the count and guess codes forever. */
  const attemptPassed = (userId: string, signedIn: boolean) =>
    pool.query(
      "UPDATE users SET failed_attempts = CASE WHEN $2 THEN 0 ELSE greatest(failed_attempts - 1, 0) END, locked_until = NULL WHERE id = $1",
      [userId, signedIn],
    );

  /** Records sign-in results where each of the person's clinics can see them. */
  async function auditEverywhere(request: FastifyRequest, userId: string, action: string) {
    await transaction(pool, { userId }, async (client) => {
      for (const { clinic_id: clinicId } of await memberships(client)) {
        await identify(client, { userId, clinicId });
        await audit(client, request, { userId, clinicId }, { action });
      }
    });
  }

  function setCookie(request: FastifyRequest, reply: FastifyReply, token: string) {
    reply.setCookie("session", token, {
      httpOnly: true, sameSite: "strict", secure: request.protocol === "https", path: "/", maxAge: MAX_HOURS * 3600,
    });
  }

  app.post<{ Body: { email: string; password: string } }>(
    "/session",
    { config: { access: "public", ...limited }, schema: body({ email, password: { type: "string", maxLength: 128 } }) },
    async (request, reply) => {
      const { rows: [user] } = await pool.query<User>("SELECT * FROM users WHERE email = $1", [request.body.email.toLowerCase()]);
      const allowed = user ? await startAttempt(user.id) : false;
      const correct = await verifyPassword(request.body.password, user?.password_hash);
      if (!user || !allowed || !correct) {
        if (user) await auditEverywhere(request, user.id, allowed ? "sign_in.failed" : "sign_in.locked");
        throw new Problem(401, WRONG);
      }
      await attemptPassed(user.id, !user.totp_enabled);
      const token = newToken();
      await transaction(pool, { userId: user.id }, async (client) => {
        const [first] = await memberships(client);
        if (!first) throw new Problem(403, "Your account isn't active at any clinic. Ask your clinic's admin.");
        await client.query("DELETE FROM sessions WHERE user_id = $1 AND (last_seen < now() - make_interval(mins => $2) OR created_at < now() - make_interval(hours => $3))", [user.id, IDLE_MINUTES, MAX_HOURS]);
        await client.query("INSERT INTO sessions (token_hash, user_id, clinic_id, mfa_passed) VALUES ($1, $2, $3, $4)", [hashToken(token), user.id, first.clinic_id, !user.totp_enabled]);
      });
      if (!user.totp_enabled) await auditEverywhere(request, user.id, "sign_in");
      setCookie(request, reply, token);
      return reply.code(204).send();
    },
  );

  /** Accepts a code once. Two requests with the same code can't both win. */
  async function useCode(userId: string, sealed: string, given: string): Promise<boolean> {
    const step = totpStep(vault.open(sealed, userId), given);
    if (step === null) return false;
    const { rowCount } = await pool.query("UPDATE users SET totp_last_step = $2 WHERE id = $1 AND totp_last_step < $2 AND totp_secret = $3", [userId, step, sealed]);
    return rowCount === 1;
  }

  app.post<{ Body: { code: string } }>("/session/mfa", { config: { access: "session", ...limited }, schema: body({ code }) }, async (request, reply) => {
    const session = sessionOf(request);
    if (session.stage !== "mfa") throw new Problem(409, "You are already signed in.");
    const { rows: [user] } = await pool.query<User>("SELECT * FROM users WHERE id = $1", [session.userId]);
    const allowed = await startAttempt(session.userId);
    if (!allowed || !user?.totp_secret || !(await useCode(session.userId, user.totp_secret, request.body.code))) {
      await auditEverywhere(request, session.userId, allowed ? "sign_in.failed" : "sign_in.locked");
      throw new Problem(401, allowed ? WRONG_CODE : "Too many attempts. Try again in 15 minutes.");
    }
    await attemptPassed(session.userId, true);
    // A new token, so one captured before this step is worthless.
    const token = newToken();
    await pool.query("UPDATE sessions SET mfa_passed = true, token_hash = $2 WHERE token_hash = $1", [session.tokenHash, hashToken(token)]);
    await auditEverywhere(request, session.userId, "sign_in");
    setCookie(request, reply, token);
    return reply.code(204).send();
  });

  app.get("/session", { config: { access: "session" } }, async (request) => {
    const { tokenHash: _, ...session } = sessionOf(request);
    return session;
  });

  app.delete("/session", { config: { access: "session" } }, async (request, reply) => {
    await pool.query("DELETE FROM sessions WHERE token_hash = $1", [sessionOf(request).tokenHash]);
    return reply.clearCookie("session", { path: "/" }).code(204).send();
  });

  app.put<{ Body: { clinic_id: string } }>("/session/clinic", { config: { access: "session" }, schema: body({ clinic_id: uuid }) }, async (request, reply) => {
    const session = sessionOf(request);
    if (session.stage === "mfa") throw new Problem(403, "Finish signing in first.");
    if (!session.clinics.some((clinic) => clinic.id === request.body.clinic_id)) throw new Problem(404, "Not found.");
    await pool.query("UPDATE sessions SET clinic_id = $2 WHERE token_hash = $1", [session.tokenHash, request.body.clinic_id]);
    return reply.code(204).send();
  });

  app.post("/account/mfa/start", { config: { access: "session" } }, async (request) => {
    const session = sessionOf(request);
    if (session.stage === "mfa") throw new Problem(403, "Finish signing in first.");
    const secret = randomBytes(20);
    const { rowCount } = await pool.query("UPDATE users SET totp_secret = $2 WHERE id = $1 AND NOT totp_enabled", [session.userId, vault.seal(secret, session.userId)]);
    if (!rowCount) throw new Problem(409, "MFA is already on. To change phones, ask your clinic's admin to reset it.");
    const key = base32(secret);
    return { key, uri: `otpauth://totp/${encodeURIComponent(`Referral Desk:${session.email}`)}?secret=${key}&issuer=Referral%20Desk` };
  });

  app.post<{ Body: { code: string } }>("/account/mfa/confirm", { config: { access: "session", ...limited }, schema: body({ code }) }, async (request, reply) => {
    const session = sessionOf(request);
    if (session.stage === "mfa") throw new Problem(403, "Finish signing in first.");
    const { rows: [user] } = await pool.query<User>("SELECT * FROM users WHERE id = $1 AND NOT totp_enabled", [session.userId]);
    if (!user?.totp_secret) throw new Problem(409, "Start the MFA setup again.");
    if (!(await useCode(user.id, user.totp_secret, request.body.code))) throw new Problem(400, WRONG_CODE);
    await transaction(pool, { userId: user.id }, async (client) => {
      await client.query("UPDATE users SET totp_enabled = true WHERE id = $1", [user.id]);
      await client.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [user.id, session.tokenHash]);
    });
    await auditEverywhere(request, user.id, "mfa.enabled");
    return reply.code(204).send();
  });

  app.put<{ Body: { current: string; new: string } }>(
    "/account/password",
    { config: limited, schema: body({ current: { type: "string", maxLength: 128 }, new: password }) },
    async (request, reply) => {
      const session = sessionOf(request);
      const { rows: [user] } = await pool.query<User>("SELECT * FROM users WHERE id = $1", [session.userId]);
      if (!(await startAttempt(session.userId)) || !(await verifyPassword(request.body.current, user?.password_hash))) {
        throw new Problem(400, "Your current password is incorrect, or the account is locked for a few minutes.");
      }
      await attemptPassed(session.userId, false);
      const hash = await hashPassword(request.body.new);
      await transaction(pool, { userId: session.userId }, async (client) => {
        await client.query("UPDATE users SET password_hash = $2 WHERE id = $1", [session.userId, hash]);
        await client.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [session.userId, session.tokenHash]);
      });
      await auditEverywhere(request, session.userId, "password.changed");
      return reply.code(204).send();
    },
  );

  // Invitations. The token arrives in the body, because URLs end up in logs.
  type Invitation = { clinic_id: string; clinic_name: string; email: string; name: string; roles: Role[] };
  async function findInvitation(client: Client): Promise<Invitation> {
    const { rows: [invitation] } = await client.query<Invitation>(
      `SELECT i.clinic_id, c.name AS clinic_name, i.email, i.name, i.roles FROM invitations i JOIN clinics c ON c.id = i.clinic_id
       WHERE i.token_hash = app.invitation() AND i.accepted_at IS NULL AND i.expires_at > now()`,
    );
    if (!invitation) throw new Problem(404, "This invitation has expired or was already used. Ask for a new one.");
    return invitation;
  }
  const token = { type: "string", maxLength: 100 };

  app.post<{ Body: { token: string } }>("/invitations/view", { config: { access: "public", ...limited }, schema: body({ token }) }, async (request) =>
    transaction(pool, { invitation: hashToken(request.body.token) }, async (client) => {
      const { clinic_name, email, name } = await findInvitation(client);
      const { rowCount } = await client.query("SELECT FROM users WHERE email = $1", [email]);
      return { clinic_name, email, name, has_account: rowCount === 1 };
    }),
  );

  app.post<{ Body: { token: string; password: string } }>(
    "/invitations/accept",
    { config: { access: "public", ...limited }, schema: body({ token, password }) },
    async (request, reply) => {
      const invitation = hashToken(request.body.token);
      const invited = await transaction(pool, { invitation }, findInvitation);
      const { rows: [existing] } = await pool.query<User>("SELECT * FROM users WHERE email = $1", [invited.email]);
      // Someone with an account must prove it's theirs. Otherwise an invitation could take over any account.
      if (existing) {
        if (!(await startAttempt(existing.id)) || !(await verifyPassword(request.body.password, existing.password_hash))) {
          throw new Problem(400, "You already have an account. Enter its password.");
        }
        await attemptPassed(existing.id, false);
      }
      const hash = existing ? "" : await hashPassword(request.body.password);
      await transaction(pool, { invitation }, async (client) => {
        await findInvitation(client);
        const userId = existing?.id ?? (await client.query<{ id: string }>(
          "INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id", [invited.email, invited.name, hash],
        )).rows[0]!.id;
        await identify(client, { userId, clinicId: invited.clinic_id, invitation });
        await client.query(
          `INSERT INTO memberships (clinic_id, user_id, roles) VALUES ($1, $2, $3)
           ON CONFLICT (clinic_id, user_id) DO UPDATE SET roles = excluded.roles, active = true`,
          [invited.clinic_id, userId, invited.roles],
        );
        // Checked again here, so using the same link twice at once can't work.
        const { rowCount } = await client.query("UPDATE invitations SET accepted_at = now() WHERE token_hash = app.invitation() AND accepted_at IS NULL");
        if (!rowCount) throw new Problem(409, "This invitation was already used.");
        await audit(client, request, { userId, clinicId: invited.clinic_id }, { action: "invitation.accepted", detail: { roles: invited.roles } });
      });
      return reply.code(204).send();
    },
  );
}
