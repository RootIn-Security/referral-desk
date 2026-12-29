import type { FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./workflow.ts";

/** An error whose message is safe to show. */
export class Problem extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** mfa: password accepted, code still needed. setup: must turn on MFA first. ready: signed in. */
export type Stage = "mfa" | "setup" | "ready";
export type Session = {
  tokenHash: string; userId: string; clinicId: string; roles: Role[]; stage: Stage;
  name: string; email: string; mfaEnabled: boolean; clinicName: string; timeZone: string;
  clinics: { id: string; name: string }[];
};

declare module "fastify" {
  interface FastifyContextConfig {
    /** Who may call this route. Left out, it needs a complete sign-in. */
    access?: "public" | "session" | Role;
  }
  interface FastifyRequest {
    session: Session | null;
  }
}

export function sessionOf(request: FastifyRequest): Session {
  if (!request.session) throw new Problem(401, "Sign in to continue.");
  return request.session;
}

type Entry = { action: string; referralId?: string | undefined; patientId?: string | undefined; detail?: object | undefined };

/** Records who did or saw what, in the same transaction, so nothing is shown that wasn't recorded. IDs only, no patient details. */
export async function audit(client: pg.PoolClient, request: FastifyRequest, who: { userId: string; clinicId: string }, entry: Entry): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (clinic_id, user_id, action, referral_id, patient_id, detail, ip, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [who.clinicId, who.userId, entry.action, entry.referralId, entry.patientId, entry.detail ? JSON.stringify(entry.detail) : null, request.ip, request.id],
  );
}

export const uuid = { type: "string", pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$" } as const;
/** Text that isn't only spaces. */
export const text = (max: number) => ({ type: "string", maxLength: max, pattern: "\\S" }) as const;
export const email = { type: "string", maxLength: 200, pattern: "^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$" } as const;
/** A body with exactly these fields. Names in "optional" may be left out. */
export function body(properties: Record<string, object>, optional: string[] = []) {
  return { body: { type: "object", additionalProperties: false, required: Object.keys(properties).filter((name) => !optional.includes(name)), properties } };
}
export const idParam = { params: { type: "object", required: ["id"], properties: { id: uuid } } };
