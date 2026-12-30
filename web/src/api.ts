import { useCallback, useEffect, useState } from "react";
import type { Role, Status, StepName } from "../../src/workflow.ts";

export type Session = {
  userId: string; clinicId: string; roles: Role[]; stage: "mfa" | "setup" | "ready"; name: string; email: string;
  mfaEnabled: boolean; clinicName: string; timeZone: string; clinics: { id: string; name: string }[];
};
export type Clinic = { id: string; name: string; city: string };
export type Patient = { id: string; name: string; date_of_birth: string; phone: string | null; email: string | null };
export type Row = {
  id: string; code: string; status: Status; urgency: string; specialty: string; reason: string; updated_at: string;
  appointment_at: string | null; patient_name: string; other_clinic: string; assigned_name: string | null;
};
export type Referral = {
  id: string; code: string; status: Status; version: number; urgency: string; specialty: string; reason: string; summary: string; report: string | null;
  patient_id: string; patient_name: string; date_of_birth: string; patient_phone: string | null; patient_email: string | null;
  from_clinic: string; to_clinic: string; to_clinic_id: string; to_time_zone: string; assigned_to: string | null; assigned_name: string | null;
  appointment_at: string | null; created_name: string; own: boolean; steps: StepName[]; clinicians: { id: string; name: string }[];
  events: { id: string; action: string; detail: string | null; created_at: string; user_name: string; clinic_name: string }[];
  messages: { id: string; body: string; internal: boolean; created_at: string; own_clinic: boolean; user_name: string; clinic_name: string }[];
};
export type Member = { id: string; name: string; email: string; mfa: boolean; roles: Role[]; active: boolean };
export type Team = { members: Member[]; invitations: { id: string; name: string; email: string; roles: Role[]; expires_at: string }[] };
export type AuditPage = { entries: { id: string; at: string; action: string; referral_id: string | null; detail: Record<string, unknown> | null; ip: string; user_name: string }[]; more: boolean };

/** Set by the app, to go back to sign-in when a session ends. */
export const onSignedOut = { current: () => {} };

export async function api<T = void>(method: string, path: string, body?: object): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  } catch {
    throw new Error("Can't reach Referral Desk. Check your connection and try again.");
  }
  if (response.status === 204) return undefined as T;
  const result = await response.json().catch(() => ({
    // The app always answers in JSON. A 403 that isn't comes from the firewall in front of it, and trying again won't help.
    error: response.status === 403
      ? "A security filter blocked this. If you typed or pasted text, remove any code or file paths, such as <script> or ../, and try again."
      : "Something went wrong. Try again in a few minutes.",
  }));
  if (response.ok) return result as T;
  if (response.status === 401 && path !== "/session" && path !== "/session/mfa") onSignedOut.current();
  throw new Error(result.error);
}

/** Loads something when the page opens or "key" changes. */
export function useLoad<T>(load: () => Promise<T>, key: string) {
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    load().then(
      (data) => current && setState({ key, data }),
      (error: Error) => current && setState({ key, error: error.message }),
    );
    return () => { current = false; };
  }, [key, round]);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  return { ...state, loading: state.key !== key || (!state.data && !state.error), reload };
}

/** Runs a form's action, showing its error and blocking a second click. */
export function useAction() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, run };
}

export const date = (value: string, timeZone?: string) =>
  new Date(value.length === 10 ? `${value}T12:00:00Z` : value).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: value.length === 10 ? "UTC" : timeZone });
export const dateTime = (value: string, timeZone?: string) =>
  new Date(value).toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...(timeZone && { timeZone, timeZoneName: "short" }) });

export const STATUS: Record<Status, string> = {
  draft: "Draft", sent: "Waiting for review", info_requested: "Needs information", accepted: "Accepted",
  scheduled: "Scheduled", completed: "Completed", declined: "Declined", cancelled: "Cancelled",
};
export const ROLE: Record<Role, string> = { referrer: "Referrer", coordinator: "Coordinator", clinician: "Clinician", admin: "Admin" };
