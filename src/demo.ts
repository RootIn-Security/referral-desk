// Made-up clinics, people and referrals, for trying the app out.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { hashPassword } from "./crypto.ts";
import { createPool } from "./db.ts";
import { newCode } from "./routes/referrals.ts";
import { type Role, SPECIALTIES, type Status } from "./workflow.ts";

const REFERRALS = 5000;

// The same data every time, apart from IDs and codes.
let state = 42;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

const first = ["Amara", "Ben", "Carmen", "Daniel", "Elena", "Farid", "Grace", "Hiro", "Ines", "Jonas", "Kavya", "Liam", "Mei", "Noor", "Omar", "Priya", "Quinn", "Rosa", "Samuel", "Tala", "Uma", "Victor", "Wen", "Yusuf", "Zoe"];
const last = ["Abara", "Bianchi", "Castillo", "Dubois", "Eriksen", "Fofana", "Garcia", "Haddad", "Ito", "Jensen", "Kowalski", "Larsen", "Mbeki", "Nguyen", "Okafor", "Patel", "Reyes", "Silva", "Tanaka", "Vargas", "Weber", "Yilmaz"];
const places = [
  ["Riverside", "Columbus", "America/New_York"], ["Lakeview", "Chicago", "America/Chicago"], ["Hillcrest", "Denver", "America/Denver"],
  ["Bayside", "San Diego", "America/Los_Angeles"], ["Maple Grove", "Cleveland", "America/New_York"], ["Oak Park", "Dallas", "America/Chicago"],
  ["Cedar Point", "Phoenix", "America/Phoenix"], ["Northgate", "Seattle", "America/Los_Angeles"], ["Summit", "Boise", "America/Boise"], ["Harbor", "Boston", "America/New_York"],
] as const;
const reasons: Record<string, [string, string]> = {
  Cardiology: ["Chest tightness on exertion", "Three weeks of tightness when climbing stairs, settles with rest. Resting ECG normal."],
  Dermatology: ["Changing mole on left shoulder", "Darker and wider over four months, now 8 mm with an uneven border."],
  Endocrinology: ["Poorly controlled type 2 diabetes", "HbA1c 9.4% on two oral medicines. Good adherence."],
  Gastroenterology: ["Persistent reflux", "Symptoms daily for six months despite treatment. No weight loss."],
  Neurology: ["New migraine with aura", "Four episodes in two months with visual changes. Normal exam between episodes."],
  Oncology: ["Abnormal imaging, needs review", "Incidental 14 mm nodule on chest CT. No symptoms."],
  Ophthalmology: ["Gradual vision loss, right eye", "Blurring over a year. Family history of glaucoma."],
  Orthopedics: ["Knee pain after a fall", "Swelling and instability for five weeks. X-ray shows no fracture."],
  Pulmonology: ["Chronic cough", "Dry cough for ten weeks. Clear chest X-ray, never smoked."],
  Rheumatology: ["Joint pain and morning stiffness", "Both hands, stiffness over an hour each morning. Raised CRP."],
};
const statuses: Status[] = ["draft", "sent", "sent", "info_requested", "accepted", "scheduled", "scheduled", "completed", "completed", "completed", "completed", "declined", "cancelled"];
const people: [string, Role[]][] = [["admin", ["admin"]], ["referrer", ["referrer"]], ["coordinator", ["coordinator"]], ["clinician", ["clinician"]], ["doctor", ["referrer", "clinician"]]];

/** Fills an empty database, as its main user. Returns false, and changes nothing, if it has any clinic. */
export async function loadDemo(owner: pg.PoolConfig, password: string): Promise<boolean> {
  const pool = createPool(owner, 1);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Several copies of the app can start at once. Only the first adds the data.
    await client.query("SELECT pg_advisory_xact_lock(727003)");
    const { rowCount } = await client.query("SELECT FROM clinics LIMIT 1");
    if (rowCount) return false;

    const hash = await hashPassword(password);
    const now = Date.now();
    const day = 86_400_000;
    const clinics = places.flatMap(([name, city, zone], i) =>
      ["Family Practice", "Specialists"].map((kind, j) => ({ id: randomUUID(), slug: `${name.toLowerCase().replace(" ", "")}${j ? "-specialists" : ""}`, name: `${name} ${kind}`, city, time_zone: zone, i })),
    );
    const staff = clinics.flatMap((clinic) => people.map(([job, roles]) => ({
      id: randomUUID(), clinic_id: clinic.id, roles, job, email: `${job}@${clinic.slug}.example`, name: `${pick(first)} ${pick(last)}`, password_hash: hash,
    })));
    const member = (clinicId: string, job: string) => staff.find((person) => person.clinic_id === clinicId && person.job === job)!;

    const patients: object[] = [], referrals: object[] = [], events: { referral_id: string; clinic_id: string; user_id: string; action: string; detail?: string; created_at: Date }[] = [];
    for (let n = 0; n < REFERRALS; n++) {
      const from = pick(clinics.filter((clinic) => clinic.name.endsWith("Practice")));
      const to = pick(clinics.filter((clinic) => clinic.name.endsWith("Specialists")));
      const patient = { id: randomUUID(), clinic_id: from.id, name: `${pick(first)} ${pick(last)}`, date_of_birth: new Date(now - (18 + random() * 70) * 365.25 * day).toISOString().slice(0, 10), phone: `555-01${String(Math.floor(random() * 100)).padStart(2, "0")}`, email: `patient${n}@example.com` };
      const specialty = pick(SPECIALTIES), status = pick(statuses), [reason, summary] = reasons[specialty]!;
      const closed = ["completed", "declined", "cancelled"].includes(status);
      const created = new Date(now - (closed ? 15 + random() * 300 : random() * 14) * day);
      const at = (hours: number) => new Date(Math.min(created.getTime() + hours * 3_600_000, now));
      const referrer = member(from.id, "referrer"), coordinator = member(to.id, "coordinator"), clinician = member(to.id, "clinician");
      const visited = status === "scheduled" || status === "completed";
      const appointment = visited ? new Date(Math.floor((status === "completed" ? created.getTime() + 10 * day : now + (1 + random() * 30) * day) / 1_800_000) * 1_800_000) : null;
      const id = randomUUID();
      let hours = 0;
      const event = (by: typeof referrer, action: string, detail?: string) => events.push({ referral_id: id, clinic_id: by.clinic_id, user_id: by.id, action, ...(detail && { detail }), created_at: at(hours++) });
      event(referrer, "created");
      if (status !== "draft" && status !== "cancelled") event(referrer, "send");
      if (status === "info_requested") event(coordinator, "request_info", "Please add the latest blood results.");
      if (status === "declined") event(coordinator, "decline", "We don't have this service at the moment.");
      if (status === "cancelled") event(referrer, "cancel", "The patient chose another clinic.");
      if (status === "accepted" || visited) event(coordinator, "accept");
      if (visited) { event(coordinator, "assign", clinician.name); event(coordinator, "schedule", appointment!.toISOString()); }
      if (status === "completed") { hours = 241; event(clinician, "complete"); }
      patients.push({ ...patient, created_at: created });
      referrals.push({
        id, code: newCode(), from_clinic_id: from.id, to_clinic_id: to.id, patient_id: patient.id, specialty, urgency: random() < 0.15 ? "urgent" : "routine", reason, summary, status,
        assigned_to: visited ? clinician.id : null, appointment_at: appointment, report: status === "completed" ? "Seen in clinic. Findings discussed with the patient. Continue current care and review in three months." : null,
        created_by: referrer.id, created_at: created, updated_at: events.at(-1)!.created_at,
      });
    }

    const insert = async (table: string, columns: string, rows: object[]) => {
      for (let i = 0; i < rows.length; i += 1000) {
        await client.query(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1)`, [JSON.stringify(rows.slice(i, i + 1000))]);
      }
    };
    await insert("clinics", "id, name, city, time_zone", clinics);
    await insert("users", "id, email, name, password_hash", staff);
    await insert("memberships", "clinic_id, user_id, roles", staff.map((person) => ({ ...person, user_id: person.id })));
    await insert("patients", "id, clinic_id, name, date_of_birth, phone, email, created_at", patients);
    await insert("referrals", "id, code, from_clinic_id, to_clinic_id, patient_id, specialty, urgency, reason, summary, status, assigned_to, appointment_at, report, created_by, created_at, updated_at", referrals);
    await insert("referral_events", "referral_id, clinic_id, user_id, action, detail, created_at", events);
    await client.query("COMMIT");
    await client.query("ANALYZE");
    return true;
  } finally {
    // Closing undoes anything not committed.
    client.release(true);
    await pool.end();
  }
}
