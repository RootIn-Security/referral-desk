import { randomInt } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Services } from "../app.ts";
import { transaction } from "../db.ts";
import { audit, body, email, idParam, Problem, sessionOf, text, uuid } from "../http.ts";
import { availableSteps, SPECIALTIES, STATUSES, type Status, STEP_NAMES, STEPS, type StepName } from "../workflow.ts";

const PAGE_SIZE = 25;
const NOT_FOUND = "Referral not found.";
const CHANGED = "Someone changed this referral while you were looking at it. Reload it and try again.";

// No letters or digits that look alike.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
export const newCode = () => `RD-${Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;

/** For ILIKE: matches what was typed, not patterns. */
const contains = (query: string) => `%${query.trim().replace(/[\\%_]/g, "\\$&")}%`;

const realDate = (value: string) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

const draft = {
  to_clinic_id: uuid, patient_id: uuid,
  specialty: { enum: SPECIALTIES }, urgency: { enum: ["routine", "urgent"] },
  reason: text(200), summary: text(5000),
};
type Draft = { to_clinic_id: string; patient_id: string; specialty: string; urgency: string; reason: string; summary: string };
const draftValues = (d: Draft) => [d.to_clinic_id, d.patient_id, d.specialty, d.urgency, d.reason.trim(), d.summary.trim()];

type Referral = Draft & {
  id: string; code: string; status: Status; version: number; from_clinic_id: string; assigned_to: string | null;
};

// Every query here runs as the signed-in person, and the database leaves out what they may not see.
// So a referral that exists but belongs to someone else looks exactly like one that doesn't exist.
export function referralRoutes(app: FastifyInstance, { pool }: Services) {
  app.get("/clinics", async (request) => {
    const { rows } = await pool.query("SELECT id, name, city FROM clinics WHERE id <> $1 ORDER BY name", [sessionOf(request).clinicId]);
    return rows;
  });

  // Searches are POST, because names in a URL would end up in the load balancer's logs.
  app.post<{ Body: { query: string } }>(
    "/patients/search", { config: { access: "referrer" }, schema: body({ query: { type: "string", maxLength: 100 } }) },
    async (request) => {
      const who = sessionOf(request);
      return transaction(pool, who, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          "SELECT id, name, date_of_birth, phone, email FROM patients WHERE clinic_id = $1 AND name ILIKE $2 ORDER BY lower(name) LIMIT 10",
          [who.clinicId, contains(request.body.query)],
        );
        if (rows.length) await audit(client, request, who, { action: "patient.search", detail: { patients: rows.map((row) => row.id) } });
        return rows;
      });
    },
  );

  app.post<{ Body: { name: string; date_of_birth: string; phone?: string; email?: string } }>(
    "/patients",
    { config: { access: "referrer" }, schema: body({ name: text(100), date_of_birth: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, phone: text(30), email }, ["phone", "email"]) },
    async (request, reply) => {
      const who = sessionOf(request);
      const { name, date_of_birth: born, phone, email } = request.body;
      if (!realDate(born) || born < "1900-01-01" || Date.parse(born) > Date.now()) throw new Problem(400, "Enter a real date of birth.");
      const patient = await transaction(pool, who, async (client) => {
        const { rows: [row] } = await client.query<{ id: string }>(
          "INSERT INTO patients (clinic_id, name, date_of_birth, phone, email) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, date_of_birth, phone, email",
          [who.clinicId, name.trim(), born, phone, email],
        );
        await audit(client, request, who, { action: "patient.created", patientId: row!.id });
        return row;
      });
      return reply.code(201).send(patient);
    },
  );

  app.post<{ Body: { box: "sent" | "received"; status?: Status | "open"; query?: string; page?: number } }>(
    "/referrals/search",
    {
      schema: body({
        box: { enum: ["sent", "received"] }, status: { enum: ["open", ...STATUSES] },
        query: { type: "string", maxLength: 100 }, page: { type: "integer", minimum: 1, maximum: 10_000 },
      }, ["status", "query", "page"]),
    },
    async (request) => {
      const who = sessionOf(request);
      const { box, status, query = "", page = 1 } = request.body;
      const statuses = status === "open" ? STATUSES.filter((s) => !["completed", "declined", "cancelled"].includes(s)) : status ? [status] : STATUSES;
      return transaction(pool, who, async (client) => {
        const from = `FROM referrals r JOIN patients p ON p.id = r.patient_id
          WHERE r.${box === "sent" ? "from_clinic_id" : "to_clinic_id"} = $1 AND r.status = ANY ($2) AND (p.name ILIKE $3 OR r.code ILIKE $3)`;
        const values = [who.clinicId, statuses, contains(query)];
        const { rows: [count] } = await client.query<{ total: number }>(`SELECT count(*)::int AS total ${from}`, values);
        // Urgent referrals that nobody has reviewed come first.
        const { rows } = await client.query<{ id: string }>(
          `SELECT r.id, r.code, r.status, r.urgency, r.specialty, r.reason, r.updated_at, r.appointment_at, p.name AS patient_name,
             (SELECT name FROM clinics WHERE id = r.${box === "sent" ? "to_clinic_id" : "from_clinic_id"}) AS other_clinic,
             (SELECT name FROM users WHERE id = r.assigned_to) AS assigned_name
           ${from} ORDER BY ${box === "received" ? "(r.status = 'sent' AND r.urgency = 'urgent') DESC," : ""} r.updated_at DESC, r.id LIMIT ${PAGE_SIZE} OFFSET $4`,
          [...values, (page - 1) * PAGE_SIZE],
        );
        // The list shows patient names, so it counts as viewing them.
        if (rows.length) await audit(client, request, who, { action: "referral.listed", detail: { referrals: rows.map((row) => row.id) } });
        return { referrals: rows, total: count!.total, page_size: PAGE_SIZE };
      });
    },
  );

  app.post<{ Body: Draft }>("/referrals", { config: { access: "referrer" }, schema: body(draft) }, async (request, reply) => {
    const who = sessionOf(request);
    const created = await transaction(pool, who, async (client) => {
      await checkDraft(client, who.clinicId, request.body);
      const { rows: [row] } = await client.query<{ id: string }>(
        `INSERT INTO referrals (code, from_clinic_id, created_by, to_clinic_id, patient_id, specialty, urgency, reason, summary)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, version`,
        [newCode(), who.clinicId, who.userId, ...draftValues(request.body)],
      );
      await addEvent(client, who, row!.id, "created");
      await audit(client, request, who, { action: "referral.created", referralId: row!.id, patientId: request.body.patient_id });
      return row;
    });
    return reply.code(201).send(created);
  });

  app.put<{ Params: { id: string }; Body: Draft & { version: number } }>(
    "/referrals/:id", { config: { access: "referrer" }, schema: { ...idParam, ...body({ ...draft, version: { type: "integer" } }) } },
    async (request) => {
      const who = sessionOf(request);
      return transaction(pool, who, async (client) => {
        const current = await lock(client, request.params.id, request.body.version);
        if (current.status !== "draft") throw new Problem(409, "This referral was already sent, so it can't be edited.");
        await checkDraft(client, who.clinicId, request.body);
        const { rows: [row] } = await client.query(
          `UPDATE referrals SET to_clinic_id = $2, patient_id = $3, specialty = $4, urgency = $5, reason = $6, summary = $7
           WHERE id = $1 RETURNING id, version`,
          [current.id, ...draftValues(request.body)],
        );
        await audit(client, request, who, { action: "referral.edited", referralId: current.id, patientId: request.body.patient_id });
        return row;
      });
    },
  );

  app.get<{ Params: { id: string } }>("/referrals/:id", { schema: idParam }, async (request) => {
    const who = sessionOf(request);
    return transaction(pool, who, async (client) => {
      const { rows: [referral] } = await client.query<Referral>(
        `SELECT r.*, p.name AS patient_name, p.date_of_birth, p.phone AS patient_phone, p.email AS patient_email,
           f.name AS from_clinic, t.name AS to_clinic, t.time_zone AS to_time_zone, a.name AS assigned_name, c.name AS created_name
         FROM referrals r JOIN patients p ON p.id = r.patient_id
           JOIN clinics f ON f.id = r.from_clinic_id JOIN clinics t ON t.id = r.to_clinic_id
           JOIN users c ON c.id = r.created_by LEFT JOIN users a ON a.id = r.assigned_to
         WHERE r.id = $1`,
        [request.params.id],
      );
      if (!referral) throw new Problem(404, NOT_FOUND);
      const { rows: events } = await client.query(
        `SELECT e.id, e.action, e.detail, e.created_at, u.name AS user_name, c.name AS clinic_name
         FROM referral_events e JOIN users u ON u.id = e.user_id JOIN clinics c ON c.id = e.clinic_id WHERE e.referral_id = $1 ORDER BY e.id`,
        [referral.id],
      );
      const { rows: messages } = await client.query(
        `SELECT m.id, m.body, m.internal, m.created_at, m.clinic_id = $2 AS own_clinic, u.name AS user_name, c.name AS clinic_name
         FROM messages m JOIN users u ON u.id = m.user_id JOIN clinics c ON c.id = m.clinic_id WHERE m.referral_id = $1 ORDER BY m.id`,
        [referral.id, who.clinicId],
      );
      const steps = availableSteps(referral, who);
      const { rows: clinicians } = steps.includes("assign")
        ? await client.query(
            `SELECT u.id, u.name FROM memberships m JOIN users u ON u.id = m.user_id
             WHERE m.clinic_id = $1 AND m.active AND 'clinician' = ANY (m.roles) ORDER BY u.name`, [who.clinicId])
        : { rows: [] };
      await audit(client, request, who, { action: "referral.viewed", referralId: referral.id, patientId: referral.patient_id });
      return { ...referral, own: referral.from_clinic_id === who.clinicId, events, messages, steps, clinicians };
    });
  });

  app.post<{ Params: { id: string }; Body: { step: StepName; version: number; note?: string; clinician_id?: string; appointment?: string } }>(
    "/referrals/:id/steps",
    {
      schema: {
        ...idParam,
        ...body({
          step: { enum: STEP_NAMES }, version: { type: "integer" }, note: text(5000), clinician_id: uuid,
          appointment: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T([01]\\d|2[0-3]):[0-5]\\d$" },
        }, ["note", "clinician_id", "appointment"]),
      },
    },
    async (request) => {
      const who = sessionOf(request);
      const { step: name, version, note, clinician_id: clinician, appointment } = request.body;
      const step: { to: Status | null; needs?: string } = STEPS[name];
      return transaction(pool, who, async (client) => {
        const current = await lock(client, request.params.id, version);
        if (!availableSteps(current, who).includes(name)) throw new Problem(403, "You can't do that with this referral right now.");
        if (step.needs === "note" && !note) throw new Problem(400, "Write a short explanation.");

        let detail = note?.trim();
        let assignedTo = current.assigned_to;
        let visit: Date | undefined;
        if (step.needs === "clinician") {
          const { rows: [person] } = await client.query<{ name: string }>(
            `SELECT u.name FROM memberships m JOIN users u ON u.id = m.user_id
             WHERE m.clinic_id = $1 AND m.user_id = $2 AND m.active AND 'clinician' = ANY (m.roles)`, [who.clinicId, clinician],
          );
          if (!person) throw new Problem(400, "Choose a clinician from your clinic.");
          assignedTo = clinician!;
          detail = person.name;
        }
        if (step.needs === "appointment") {
          if (!appointment || !realDate(appointment.slice(0, 10))) throw new Problem(400, "Choose a date and time.");
          // The time is the specialist clinic's, wherever the person typing it is.
          const { rows: [time] } = await client.query<{ at: Date; past: boolean }>(
            "SELECT $1::timestamp AT TIME ZONE $2 AS at, $1::timestamp AT TIME ZONE $2 < now() AS past", [appointment, who.timeZone],
          );
          if (time!.past) throw new Problem(400, "Choose a time in the future.");
          visit = time!.at;
          detail = visit.toISOString();
        }

        const { rows: [updated] } = await client.query(
          `UPDATE referrals SET status = coalesce($2, status), assigned_to = $3, appointment_at = coalesce($4, appointment_at), report = $5
           WHERE id = $1 RETURNING id, status, version`,
          [current.id, step.to, assignedTo, visit, name === "complete" ? detail : null],
        );
        // The report has its own place, so the history doesn't repeat it.
        await addEvent(client, who, current.id, name, name === "complete" ? undefined : detail);
        await audit(client, request, who, { action: `referral.${name}`, referralId: current.id, patientId: current.patient_id });
        return updated;
      });
    },
  );

  app.post<{ Params: { id: string }; Body: { body: string; internal: boolean } }>(
    "/referrals/:id/messages", { schema: { ...idParam, ...body({ body: text(5000), internal: { type: "boolean" } }) } },
    async (request, reply) => {
      const who = sessionOf(request);
      await transaction(pool, who, async (client) => {
        const { rows: [referral] } = await client.query<Referral>("SELECT * FROM referrals WHERE id = $1", [request.params.id]);
        if (!referral) throw new Problem(404, NOT_FOUND);
        await client.query("INSERT INTO messages (referral_id, clinic_id, user_id, internal, body) VALUES ($1, $2, $3, $4, $5)", [
          referral.id, who.clinicId, who.userId, request.body.internal, request.body.body.trim(),
        ]);
        await audit(client, request, who, { action: "message.added", referralId: referral.id, patientId: referral.patient_id, detail: { internal: request.body.internal } });
      });
      return reply.code(204).send();
    },
  );
}

type Client = Parameters<Parameters<typeof transaction>[2]>[0];

/** Holds the referral until this transaction ends, if it's still the version the person saw. */
async function lock(client: Client, id: string, version: number): Promise<Referral> {
  const { rows: [referral] } = await client.query<Referral>("SELECT * FROM referrals WHERE id = $1 FOR UPDATE", [id]);
  if (!referral) throw new Problem(404, NOT_FOUND);
  if (referral.version !== version) throw new Problem(409, CHANGED);
  return referral;
}

async function checkDraft(client: Client, clinicId: string, d: Draft): Promise<void> {
  if (d.to_clinic_id === clinicId) throw new Problem(400, "Choose another clinic to refer to.");
  const { rows: [found] } = await client.query<{ clinic: boolean; patient: boolean }>(
    "SELECT EXISTS (SELECT FROM clinics WHERE id = $1) AS clinic, EXISTS (SELECT FROM patients WHERE id = $2 AND clinic_id = $3) AS patient",
    [d.to_clinic_id, d.patient_id, clinicId],
  );
  if (!found!.clinic) throw new Problem(400, "Choose a clinic.");
  if (!found!.patient) throw new Problem(400, "Choose a patient of your clinic.");
}

async function addEvent(client: Client, who: { clinicId: string; userId: string }, referralId: string, action: string, detail?: string) {
  await client.query("INSERT INTO referral_events (referral_id, clinic_id, user_id, action, detail) VALUES ($1, $2, $3, $4, $5)", [
    referralId, who.clinicId, who.userId, action, detail,
  ]);
}
