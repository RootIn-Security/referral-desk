import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { SPECIALTIES, STATUSES, STEPS, type StepName } from "../../src/workflow.ts";
import { api, type Clinic, date, dateTime, type Patient, type Referral, type Row, type Session, STATUS, useAction, useLoad } from "./api.ts";
import { ErrorText, Field, Pill, Urgent } from "./ui.tsx";

export function ReferralList({ box }: { box: "sent" | "received" }) {
  const [filter, setFilter] = useState({ status: "open", query: "", page: 1 });
  const [typed, setTyped] = useState("");
  const { data, error, loading } = useLoad(
    () => api<{ referrals: Row[]; total: number; page_size: number }>("POST", "/referrals/search", { box, page: filter.page, query: filter.query, ...(filter.status && { status: filter.status }) }),
    JSON.stringify(filter),
  );
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;
  return (
    <>
      <div className="title"><h1>{box === "sent" ? "Sent referrals" : "Received referrals"}</h1>{box === "sent" && <Link className="button" to="/referrals/new">New referral</Link>}</div>
      <form className="filters" onSubmit={(e) => { e.preventDefault(); setFilter({ ...filter, query: typed, page: 1 }); }}>
        <Field label="Status">
          <select value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value, page: 1 })}>
            <option value="open">All open</option><option value="">Everything</option>
            {STATUSES.filter((status) => box === "sent" || status !== "draft").map((status) => <option key={status} value={status}>{STATUS[status]}</option>)}
          </select>
        </Field>
        <Field label="Patient or code"><input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={100} /></Field>
        <button className="secondary">Search</button>
      </form>
      <ErrorText>{error}</ErrorText>
      {data && (
        <div className={loading ? "table loading" : "table"}>
          <table>
            <thead><tr><th>Patient</th><th>Reason</th><th>{box === "sent" ? "To" : "From"}</th><th>Status</th><th>{box === "sent" ? "Visit" : "Clinician"}</th><th>Updated</th></tr></thead>
            <tbody>
              {data.referrals.map((row) => (
                <tr key={row.id}>
                  <td><Link to={`/referrals/${row.id}`}>{row.patient_name}</Link><small>{row.code}</small></td>
                  <td>{row.reason}<small>{row.specialty}</small></td>
                  <td>{row.other_clinic}</td>
                  <td><Pill status={row.status} /> <Urgent urgency={row.urgency} /></td>
                  <td className={box === "sent" ? "nowrap" : ""}>{box === "sent" ? (row.appointment_at ? date(row.appointment_at) : "–") : (row.assigned_name ?? "–")}</td>
                  <td className="nowrap">{date(row.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!data.referrals.length && <p className="empty">No referrals match.</p>}
          <div className="pages">
            <span className="muted">{data.total.toLocaleString("en-US")} {data.total === 1 ? "referral" : "referrals"} · page {filter.page} of {pages}</span>
            <button type="button" className="secondary" disabled={filter.page <= 1} onClick={() => setFilter({ ...filter, page: filter.page - 1 })}>Previous</button>
            <button type="button" className="secondary" disabled={filter.page >= pages} onClick={() => setFilter({ ...filter, page: filter.page + 1 })}>Next</button>
          </div>
        </div>
      )}
    </>
  );
}

function PatientPicker({ chosen, choose }: { chosen: Patient | undefined; choose: (patient?: Patient) => void }) {
  const search = useAction();
  const create = useAction();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Patient[]>();
  const [adding, setAdding] = useState(false);
  const [details, setDetails] = useState({ name: "", date_of_birth: "", phone: "", email: "" });
  if (chosen) return <p>{chosen.name}, born {date(chosen.date_of_birth)} <button type="button" className="link" onClick={() => choose(undefined)}>Change</button></p>;
  const set = (name: string) => (e: { target: { value: string } }) => setDetails({ ...details, [name]: e.target.value });
  if (adding) return (
    <form onSubmit={(e) => { e.preventDefault(); create.run(async () => choose(await api<Patient>("POST", "/patients", Object.fromEntries(Object.entries(details).filter(([, value]) => value))))); }}>
      <div className="two">
        <Field label="Full name"><input value={details.name} onChange={set("name")} maxLength={100} required autoFocus /></Field>
        <Field label="Date of birth"><input type="date" value={details.date_of_birth} onChange={set("date_of_birth")} min="1900-01-01" max={new Date().toISOString().slice(0, 10)} required /></Field>
        <Field label="Phone (optional)"><input type="tel" value={details.phone} onChange={set("phone")} maxLength={30} /></Field>
        <Field label="Email (optional)"><input type="email" value={details.email} onChange={set("email")} maxLength={200} /></Field>
      </div>
      <ErrorText>{create.error}</ErrorText>
      <button className="secondary" disabled={create.busy}>Add patient</button> <button type="button" className="link" onClick={() => setAdding(false)}>Back to search</button>
    </form>
  );
  return (
    <>
      <form className="filters" onSubmit={(e) => { e.preventDefault(); search.run(async () => setFound(await api<Patient[]>("POST", "/patients/search", { query }))); }}>
        <Field label="Find a patient by name"><input type="search" value={query} onChange={(e) => setQuery(e.target.value)} maxLength={100} required /></Field>
        <button className="secondary" disabled={search.busy}>Search</button>
      </form>
      <ErrorText>{search.error}</ErrorText>
      {found && (found.length
        ? <ul className="picks">{found.map((patient) => <li key={patient.id}><button type="button" className="link" onClick={() => choose(patient)}>{patient.name}</button> <span className="muted">born {date(patient.date_of_birth)}</span></li>)}</ul>
        : <p className="muted">Nobody by that name.</p>)}
      <button type="button" className="link" onClick={() => { setAdding(true); setDetails({ ...details, name: query }); }}>Add a new patient</button>
    </>
  );
}

export function ReferralForm() {
  const { id } = useParams();
  const { data, error } = useLoad(
    async () => ({ clinics: await api<Clinic[]>("GET", "/clinics"), referral: id ? await api<Referral>("GET", `/referrals/${id}`) : undefined }), id ?? "new",
  );
  if (!data) return <ErrorText>{error}</ErrorText>;
  return <Editor clinics={data.clinics} referral={data.referral} />;
}

function Editor({ clinics, referral }: { clinics: Clinic[]; referral: Referral | undefined }) {
  const navigate = useNavigate();
  const { error, busy, run } = useAction();
  const [patient, setPatient] = useState<Patient | undefined>(referral && { id: referral.patient_id, name: referral.patient_name, date_of_birth: referral.date_of_birth, phone: null, email: null });
  const [form, setForm] = useState({
    to_clinic_id: referral?.to_clinic_id ?? "", specialty: referral?.specialty ?? "", urgency: referral?.urgency ?? "routine", reason: referral?.reason ?? "", summary: referral?.summary ?? "",
  });
  // Kept after the first save, so trying again after a failed "Send" doesn't create a second referral.
  const [saved, setSaved] = useState(referral && { id: referral.id, version: referral.version });
  const set = (name: string) => (e: { target: { value: string } }) => setForm({ ...form, [name]: e.target.value });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const send = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "send";
    run(async () => {
      if (!patient) throw new Error("Choose a patient first.");
      const body = { ...form, patient_id: patient.id };
      const result = saved
        ? await api<{ id: string; version: number }>("PUT", `/referrals/${saved.id}`, { ...body, version: saved.version })
        : await api<{ id: string; version: number }>("POST", "/referrals", body);
      setSaved({ id: result.id, version: result.version });
      if (send) await api("POST", `/referrals/${result.id}/steps`, { step: "send", version: result.version });
      navigate(`/referrals/${result.id}`);
    });
  };
  return (
    <div className="narrow">
      <h1>{referral ? `Edit ${referral.code}` : "New referral"}</h1>
      <section><h2>Patient</h2><PatientPicker chosen={patient} choose={setPatient} /></section>
      <section>
        <h2>Referral</h2>
        <form onSubmit={submit}>
          <div className="two">
            <Field label="Refer to"><select value={form.to_clinic_id} onChange={set("to_clinic_id")} required><option value="">Choose a clinic</option>{clinics.map((clinic) => <option key={clinic.id} value={clinic.id}>{clinic.name}, {clinic.city}</option>)}</select></Field>
            <Field label="Specialty"><select value={form.specialty} onChange={set("specialty")} required><option value="">Choose a specialty</option>{SPECIALTIES.map((name) => <option key={name}>{name}</option>)}</select></Field>
          </div>
          <fieldset><legend>Urgency</legend>{["routine", "urgent"].map((value) => <label key={value}><input type="radio" name="urgency" value={value} checked={form.urgency === value} onChange={set("urgency")} /> {value === "urgent" ? "Urgent" : "Routine"}</label>)}</fieldset>
          <Field label="Reason"><input value={form.reason} onChange={set("reason")} maxLength={200} required /></Field>
          <Field label="Clinical summary" hint="History, findings, treatment so far, and what you're asking for."><textarea rows={8} value={form.summary} onChange={set("summary")} maxLength={5000} required /></Field>
          <ErrorText>{error}</ErrorText>
          <button value="send" disabled={busy}>Send referral</button> <button value="save" className="secondary" disabled={busy}>Save draft</button>
        </form>
      </section>
    </div>
  );
}

const STEP: Record<StepName, { label: string; note?: string; danger?: true }> = {
  send: { label: "Send referral" }, answer: { label: "Send answer", note: "Your answer" }, cancel: { label: "Cancel referral", note: "Why is it cancelled?", danger: true },
  assign: { label: "Assign clinician" }, accept: { label: "Accept" }, request_info: { label: "Ask for information", note: "What do you need?" },
  decline: { label: "Decline", note: "Why are you declining?", danger: true }, schedule: { label: "Schedule visit" }, complete: { label: "Send report", note: "Report to the referring clinic" },
};
const EVENT: Record<string, string> = {
  created: "created the referral", send: "sent it", answer: "answered", cancel: "cancelled it", assign: "assigned it to", accept: "accepted it",
  request_info: "asked for information", decline: "declined it", schedule: "scheduled the visit for", complete: "sent the report",
};

export function ReferralPage({ session }: { session: Session }) {
  const { id } = useParams();
  const { data: referral, error, loading, reload } = useLoad(() => api<Referral>("GET", `/referrals/${id}`), id!);
  const [step, setStep] = useState<StepName>();
  if (error) return <><h1>Referral not available</h1><p>{error} It may not exist, or your role may not include it.</p></>;
  if (loading || !referral) return null;
  return (
    <>
      <div className="title">
        <div><h1>{referral.patient_name}</h1><p className="muted">{referral.code} · {referral.from_clinic} to {referral.to_clinic}</p></div>
        <div><Pill status={referral.status} /> <Urgent urgency={referral.urgency} /></div>
      </div>
      {referral.steps.length > 0 && (
        <div className="steps">
          {referral.status === "draft" && <Link className="button secondary" to={`/referrals/${referral.id}/edit`}>Edit</Link>}
          {referral.steps.map((name) => <button key={name} type="button" aria-expanded={step === name} className={STEP[name].danger ? "secondary danger" : ["assign", "request_info"].includes(name) ? "secondary" : ""} onClick={() => setStep(step === name ? undefined : name)}>{name === "schedule" && referral.status === "scheduled" ? "Change visit" : STEP[name].label}</button>)}
          {referral.steps.includes("assign") && !referral.assigned_to && referral.status === "accepted" && <span className="muted">Assign a clinician to schedule the visit.</span>}
        </div>
      )}
      {step && referral.steps.includes(step) && <StepForm key={step} name={step} referral={referral} timeZone={session.timeZone} close={() => setStep(undefined)} done={() => { setStep(undefined); reload(); }} />}
      <div className="columns">
        <div>
          <section>
            <h2>{referral.reason}</h2>
            <p className="muted">{referral.specialty}, referred by {referral.created_name}</p>
            <p className="prose">{referral.summary}</p>
          </section>
          {referral.report && <section><h2>Report</h2><p className="muted">{referral.assigned_name}, {referral.to_clinic}</p><p className="prose">{referral.report}</p></section>}
          <Messages referral={referral} done={reload} />
        </div>
        <aside>
          <section>
            <h2>Details</h2>
            <dl>
              <dt>Born</dt><dd>{date(referral.date_of_birth)}</dd>
              <dt>Phone</dt><dd>{referral.patient_phone ?? "–"}</dd>
              <dt>Email</dt><dd>{referral.patient_email ?? "–"}</dd>
              <dt>Clinician</dt><dd>{referral.assigned_name ?? "Not assigned"}</dd>
              <dt>Visit</dt><dd>{referral.appointment_at ? dateTime(referral.appointment_at, referral.to_time_zone) : "Not scheduled"}</dd>
            </dl>
          </section>
          <section>
            <h2>History</h2>
            <ol className="history">
              {referral.events.map((event) => (
                <li key={event.id}>
                  <strong>{event.user_name}</strong> {EVENT[event.action]}{" "}
                  {event.detail && (event.action === "schedule" ? dateTime(event.detail, referral.to_time_zone) : event.action === "assign" ? event.detail : <q>{event.detail}</q>)}
                  <small>{event.clinic_name}, {dateTime(event.created_at)}</small>
                </li>
              ))}
            </ol>
          </section>
        </aside>
      </div>
    </>
  );
}

function StepForm({ name, referral, timeZone, close, done }: { name: StepName; referral: Referral; timeZone: string; close: () => void; done: () => void }) {
  const { error, busy, run } = useAction();
  const [value, setValue] = useState("");
  const { note, label } = STEP[name];
  const needs = "needs" in STEPS[name] ? (STEPS[name] as { needs: string }).needs : undefined;
  const field = needs === "clinician" ? "clinician_id" : needs === "appointment" ? "appointment" : "note";
  const change = (e: { target: { value: string } }) => setValue(e.target.value);
  return (
    <section className="step">
      <form onSubmit={(e) => { e.preventDefault(); run(async () => { await api("POST", `/referrals/${referral.id}/steps`, { step: name, version: referral.version, ...(needs && { [field]: value }) }); done(); }); }}>
        {note && <Field label={note}><textarea rows={name === "complete" ? 8 : 3} value={value} onChange={change} maxLength={5000} required autoFocus /></Field>}
        {needs === "clinician" && <Field label="Clinician"><select value={value} onChange={change} required autoFocus><option value="">Choose someone</option>{referral.clinicians.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></Field>}
        {needs === "appointment" && <Field label="Date and time" hint={`In your clinic's time zone, ${timeZone.replace("_", " ")}.`}><input type="datetime-local" value={value} onChange={change} required autoFocus /></Field>}
        {!needs && <p>{name === "send" ? `${referral.to_clinic} will be able to see this patient's details. You can't edit the referral afterwards.` : "The referring clinic will see that you accepted."}</p>}
        <ErrorText>{error}</ErrorText>
        <button disabled={busy}>{label}</button> <button type="button" className="link" onClick={close}>Close</button>
      </form>
    </section>
  );
}

function Messages({ referral, done }: { referral: Referral; done: () => void }) {
  const { error, busy, run } = useAction();
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(true);
  const other = referral.own ? referral.to_clinic : referral.from_clinic;
  return (
    <section>
      <h2>Messages</h2>
      {referral.messages.map((message) => (
        <article key={message.id} className={message.internal ? "message internal" : "message"}>
          <p className="prose">{message.body}</p>
          <small>{message.user_name}, {message.clinic_name}, {dateTime(message.created_at)}{message.internal && " · Only your clinic can see this"}</small>
        </article>
      ))}
      <form onSubmit={(e) => { e.preventDefault(); run(async () => { await api("POST", `/referrals/${referral.id}/messages`, { body, internal }); setBody(""); done(); }); }}>
        <Field label="New message"><textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} maxLength={5000} required /></Field>
        {/* Internal by default, so nothing is shared by accident. */}
        <fieldset><legend>Who can see it</legend>
          <label><input type="radio" name="internal" checked={internal} onChange={() => setInternal(true)} /> Only my clinic</label>
          <label><input type="radio" name="internal" checked={!internal} onChange={() => setInternal(false)} /> {other} too</label>
        </fieldset>
        <ErrorText>{error}</ErrorText>
        <button className="secondary" disabled={busy}>Add message</button>
      </form>
    </section>
  );
}
