import type { FastifyInstance } from "fastify";
import type { Services } from "../app.ts";
import { hashToken, newToken } from "../crypto.ts";
import { transaction } from "../db.ts";
import { audit, body, email, idParam, Problem, sessionOf, text } from "../http.ts";
import { ROLES, type Role } from "../workflow.ts";

const roles = { type: "array", items: { enum: ROLES }, minItems: 1, uniqueItems: true };
const INVITE_DAYS = 7;
const AUDIT_PAGE = 50;

// Managing people doesn't include seeing patients. An admin who also treats them needs that role too.
export function adminRoutes(app: FastifyInstance, { pool }: Services) {
  const config = { access: "admin" } as const;

  app.get("/team", { config }, async (request) => {
    const who = sessionOf(request);
    return transaction(pool, who, async (client) => {
      const { rows: members } = await client.query(
        `SELECT u.id, u.name, u.email, u.totp_enabled AS mfa, m.roles, m.active FROM memberships m JOIN users u ON u.id = m.user_id
         WHERE m.clinic_id = $1 ORDER BY m.active DESC, u.name`, [who.clinicId],
      );
      const { rows: invitations } = await client.query(
        "SELECT id, name, email, roles, expires_at FROM invitations WHERE clinic_id = $1 AND accepted_at IS NULL AND expires_at > now() ORDER BY created_at DESC",
        [who.clinicId],
      );
      return { members, invitations };
    });
  });

  app.post<{ Body: { name: string; email: string; roles: Role[] } }>(
    "/team/invitations", { config, schema: body({ name: text(100), email, roles }) },
    async (request, reply) => {
      const who = sessionOf(request);
      const token = newToken();
      await transaction(pool, who, async (client) => {
        await client.query(
          "INSERT INTO invitations (token_hash, clinic_id, email, name, roles, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))",
          [hashToken(token), who.clinicId, request.body.email.toLowerCase(), request.body.name.trim(), request.body.roles, who.userId, INVITE_DAYS],
        );
        await audit(client, request, who, { action: "invitation.created", detail: { roles: request.body.roles } });
      });
      // Shown once. Only its hash is stored.
      return reply.code(201).send({ token });
    },
  );

  app.put<{ Params: { id: string }; Body: { roles: Role[]; active: boolean } }>(
    "/team/:id", { config, schema: { ...idParam, ...body({ roles, active: { type: "boolean" } }) } },
    async (request, reply) => {
      const who = sessionOf(request);
      const { roles, active } = request.body;
      if (request.params.id === who.userId && (!active || !roles.includes("admin"))) {
        throw new Problem(400, "You can't remove your own admin access. Ask another admin.");
      }
      await transaction(pool, who, async (client) => {
        const { rowCount } = await client.query("UPDATE memberships SET roles = $3, active = $4 WHERE clinic_id = $1 AND user_id = $2", [who.clinicId, request.params.id, roles, active]);
        if (!rowCount) throw new Problem(404, "Person not found.");
        await audit(client, request, who, { action: "member.changed", detail: { user: request.params.id, roles, active } });
      });
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: { id: string } }>("/team/:id/mfa", { config, schema: idParam }, async (request, reply) => {
    const who = sessionOf(request);
    if (request.params.id === who.userId) throw new Problem(400, "Ask another admin to reset your MFA.");
    await transaction(pool, who, async (client) => {
      const { rows: [member] } = await client.query<{ only_here: boolean }>(
        "SELECT app.only_in_this_clinic(user_id) AS only_here FROM memberships WHERE clinic_id = $1 AND user_id = $2", [who.clinicId, request.params.id],
      );
      if (!member) throw new Problem(404, "Person not found.");
      if (!member.only_here) throw new Problem(409, "This person also works at another clinic, so one clinic can't reset their MFA.");
      await client.query("UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE id = $1", [request.params.id]);
      await client.query("DELETE FROM sessions WHERE user_id = $1", [request.params.id]);
      await audit(client, request, who, { action: "mfa.reset", detail: { user: request.params.id } });
    });
    return reply.code(204).send();
  });

  app.get<{ Querystring: { before?: string; code?: string } }>(
    "/audit",
    { config, schema: { querystring: { type: "object", additionalProperties: false, properties: { before: { type: "string", pattern: "^\\d{1,18}$" }, code: { type: "string", maxLength: 20 } } } } },
    async (request) => {
      const who = sessionOf(request);
      const { before, code } = request.query;
      const wanted = code ? await referralId(code) : null;
      return transaction(pool, who, async (client) => {
        // An admin often can't see the referral itself, so the entry's ID is all they get unless they search by code.
        const { rows } = await client.query<{ id: string }>(
          `SELECT a.id, a.at, a.action, a.referral_id, a.detail, a.ip, u.name AS user_name FROM audit_log a JOIN users u ON u.id = a.user_id
           WHERE a.clinic_id = $1 AND ($2::bigint IS NULL OR a.id < $2)
             AND ($3::uuid IS NULL OR a.referral_id = $3 OR a.detail->'referrals' ? $3::text)
           ORDER BY a.id DESC LIMIT ${AUDIT_PAGE + 1}`,
          [who.clinicId, before ?? null, wanted],
        );
        if (!before) await audit(client, request, who, { action: "audit.viewed" });
        return { entries: rows.slice(0, AUDIT_PAGE), more: rows.length > AUDIT_PAGE };
      });
    },
  );

  async function referralId(code: string): Promise<string> {
    const { rows: [found] } = await pool.query<{ id: string | null }>("SELECT app.referral_id($1) AS id", [code.trim().toUpperCase()]);
    // An ID that matches nothing, so an unknown code gives an empty list.
    return found?.id ?? "00000000-0000-0000-0000-000000000000";
  }
}
