// The steps of a referral, shared by the server and the interface.

export const ROLES = ["referrer", "coordinator", "clinician", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const STATUSES = ["draft", "sent", "info_requested", "accepted", "scheduled", "completed", "declined", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

export const SPECIALTIES = [
  "Cardiology", "Dermatology", "Endocrinology", "Gastroenterology", "Neurology",
  "Oncology", "Ophthalmology", "Orthopedics", "Pulmonology", "Rheumatology",
] as const;

type Step = {
  from: Status[];
  to: Status | null; // Null keeps the status.
  side: "sender" | "receiver";
  roles: Role[];
  needs?: "note" | "appointment" | "clinician";
};

export const STEPS = {
  send: { from: ["draft"], to: "sent", side: "sender", roles: ["referrer"] },
  answer: { from: ["info_requested"], to: "sent", side: "sender", roles: ["referrer"], needs: "note" },
  cancel: { from: ["draft", "sent", "info_requested", "accepted", "scheduled"], to: "cancelled", side: "sender", roles: ["referrer"], needs: "note" },
  assign: { from: ["sent", "info_requested", "accepted", "scheduled"], to: null, side: "receiver", roles: ["coordinator"], needs: "clinician" },
  accept: { from: ["sent"], to: "accepted", side: "receiver", roles: ["coordinator", "clinician"] },
  request_info: { from: ["sent"], to: "info_requested", side: "receiver", roles: ["coordinator", "clinician"], needs: "note" },
  decline: { from: ["sent"], to: "declined", side: "receiver", roles: ["coordinator", "clinician"], needs: "note" },
  schedule: { from: ["accepted", "scheduled"], to: "scheduled", side: "receiver", roles: ["coordinator"], needs: "appointment" },
  complete: { from: ["scheduled"], to: "completed", side: "receiver", roles: ["clinician"], needs: "note" },
} satisfies Record<string, Step>;

export type StepName = keyof typeof STEPS;
export const STEP_NAMES = Object.keys(STEPS) as StepName[];

type Viewer = { userId: string; clinicId: string; roles: Role[] };
type Subject = { status: Status; from_clinic_id: string; assigned_to: string | null };

/** What this person can do with this referral now. */
export function availableSteps(referral: Subject, viewer: Viewer): StepName[] {
  const side = referral.from_clinic_id === viewer.clinicId ? "sender" : "receiver";
  return STEP_NAMES.filter((name) => {
    const step: Step = STEPS[name];
    if (step.side !== side || !step.from.includes(referral.status) || !step.roles.some((role) => viewer.roles.includes(role))) return false;
    // A visit needs someone to do it, and only that person can report on it.
    if (name === "schedule") return referral.assigned_to !== null;
    if (name === "complete") return referral.assigned_to === viewer.userId;
    return true;
  });
}
