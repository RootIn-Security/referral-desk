import { useState } from "react";
import { ROLES, type Role } from "../../src/workflow.ts";
import { api, type AuditPage, date, dateTime, type Member, ROLE, type Session, type Team as TeamData, useAction, useLoad } from "./api.ts";
import { ErrorText, Field } from "./ui.tsx";

function RolePicker({ roles, change }: { roles: Role[]; change: (roles: Role[]) => void }) {
  return (
    <fieldset><legend>Roles</legend>
      {ROLES.map((role) => <label key={role}><input type="checkbox" checked={roles.includes(role)} onChange={(e) => change(e.target.checked ? [...roles, role] : roles.filter((r) => r !== role))} /> {ROLE[role]}</label>)}
    </fieldset>
  );
}

export function Team({ session }: { session: Session }) {
  const { data, error, reload } = useLoad(() => api<TeamData>("GET", "/team"), "team");
  const [editing, setEditing] = useState<string>();
  return (
    <>
      <h1>Team</h1>
      <ErrorText>{error}</ErrorText>
      {data && (
        <div className="table"><table>
          <thead><tr><th>Name</th><th>Roles</th><th>MFA</th><th>Access</th><th /></tr></thead>
          <tbody>
            {data.members.map((member) => editing === member.id
              ? <tr key={member.id}><td colSpan={5}><EditMember member={member} self={member.id === session.userId} done={() => { setEditing(undefined); reload(); }} close={() => setEditing(undefined)} /></td></tr>
              : <tr key={member.id}><td>{member.name}<small>{member.email}</small></td><td>{member.roles.map((role) => ROLE[role]).join(", ")}</td><td>{member.mfa ? "On" : "Off"}</td><td>{member.active ? "Active" : "Removed"}</td><td><button type="button" className="link" aria-label={`Edit ${member.name}`} onClick={() => setEditing(member.id)}>Edit</button></td></tr>)}
            {data.invitations.map((invited) => <tr key={invited.id}><td>{invited.name}<small>{invited.email}</small></td><td>{invited.roles.map((role) => ROLE[role]).join(", ")}</td><td>–</td><td>Invited, until {date(invited.expires_at)}</td><td /></tr>)}
          </tbody>
        </table></div>
      )}
      <Invite done={reload} />
    </>
  );
}

function EditMember({ member, self, done, close }: { member: Member; self: boolean; done: () => void; close: () => void }) {
  const { error, busy, run } = useAction();
  const [roles, setRoles] = useState(member.roles);
  const save = (active: boolean) => run(async () => { await api("PUT", `/team/${member.id}`, { roles, active }); done(); });
  return (
    <>
      <strong>{member.name}</strong>
      <RolePicker roles={roles} change={setRoles} />
      <ErrorText>{error}</ErrorText>
      <button type="button" disabled={busy || !roles.length} onClick={() => save(member.active)}>Save</button>{" "}
      {!self && <button type="button" className="secondary danger" disabled={busy || !roles.length} onClick={() => save(!member.active)}>{member.active ? "Remove access" : "Restore access"}</button>}{" "}
      {!self && member.mfa && <button type="button" className="secondary danger" disabled={busy} onClick={() => run(async () => { await api("DELETE", `/team/${member.id}/mfa`); done(); })}>Reset MFA</button>}{" "}
      <button type="button" className="link" onClick={close}>Close</button>
    </>
  );
}

function Invite({ done }: { done: () => void }) {
  const { error, busy, run } = useAction();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [roles, setRoles] = useState<Role[]>([]);
  const [link, setLink] = useState("");
  return (
    <section>
      <h2>Invite someone</h2>
      <form onSubmit={(e) => { e.preventDefault(); run(async () => {
        if (!roles.length) throw new Error("Choose at least one role.");
        const { token } = await api<{ token: string }>("POST", "/team/invitations", { name, email: email.trim(), roles });
        setLink(`${location.origin}/invitation#${token}`); setName(""); setEmail(""); setRoles([]); done();
      }); }}>
        <div className="two">
          <Field label="Full name"><input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required /></Field>
          <Field label="Work email"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} required /></Field>
        </div>
        <RolePicker roles={roles} change={setRoles} />
        <ErrorText>{error}</ErrorText>
        <button disabled={busy}>Create invitation</button>
      </form>
      {link && <div className="notice" role="status"><p>Send this link to them yourself. It works once, for 7 days, and won't be shown again.</p><input readOnly value={link} aria-label="Invitation link" onFocus={(e) => e.target.select()} /></div>}
    </section>
  );
}

const ACTION: Record<string, string> = {
  "sign_in": "Signed in", "sign_in.failed": "Failed to sign in", "sign_in.locked": "Tried to sign in while locked", "mfa.enabled": "Turned on MFA", "mfa.reset": "Reset someone's MFA",
  "password.changed": "Changed their password", "invitation.created": "Invited someone", "invitation.accepted": "Joined", "member.changed": "Changed someone's access", "audit.viewed": "Opened the audit log",
  "patient.search": "Searched patients", "patient.created": "Added a patient", "referral.listed": "Listed referrals", "referral.created": "Created a referral", "referral.edited": "Edited a draft", "referral.viewed": "Opened a referral",
  "referral.send": "Sent a referral", "referral.answer": "Answered a question", "referral.cancel": "Cancelled a referral", "referral.assign": "Assigned a referral", "referral.accept": "Accepted a referral",
  "referral.request_info": "Asked for information", "referral.decline": "Declined a referral", "referral.schedule": "Scheduled a visit", "referral.complete": "Sent a report", "message.added": "Added a message",
};

export function Audit() {
  const [typed, setTyped] = useState("");
  const [filter, setFilter] = useState<{ code: string; before?: string }>({ code: "" });
  const query = new URLSearchParams({ ...(filter.code && { code: filter.code }), ...(filter.before && { before: filter.before }) });
  const { data, error, loading } = useLoad(() => api<AuditPage>("GET", `/audit?${query}`), query.toString());
  const count = (detail: Record<string, unknown> | null) => ((detail?.referrals ?? detail?.patients) as string[] | undefined)?.length;
  return (
    <>
      <h1>Audit log</h1>
      <p className="muted">What people at your clinic did and which records they saw. Nobody can edit or delete it here.</p>
      <form className="filters" onSubmit={(e) => { e.preventDefault(); setFilter({ code: typed.trim() }); }}>
        <Field label="Referral code"><input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="RD-…" maxLength={20} /></Field>
        <button className="secondary">Search</button>
      </form>
      <ErrorText>{error}</ErrorText>
      {data && (
        <div className={loading ? "table loading" : "table"}>
          <table>
            <thead><tr><th>When</th><th>Who</th><th>What</th><th>Address</th></tr></thead>
            <tbody>{data.entries.map((entry) => <tr key={entry.id}><td className="nowrap">{dateTime(entry.at)}</td><td>{entry.user_name}</td><td>{ACTION[entry.action] ?? entry.action}{count(entry.detail) !== undefined && ` (${count(entry.detail)} shown)`}</td><td>{entry.ip}</td></tr>)}</tbody>
          </table>
          {!data.entries.length && <p className="empty">Nothing recorded.</p>}
          <div className="pages">
            {filter.before && <button type="button" className="secondary" onClick={() => setFilter({ code: filter.code })}>Newest</button>}
            {data.more && <button type="button" className="secondary" onClick={() => setFilter({ code: filter.code, before: data.entries.at(-1)!.id })}>Older</button>}
          </div>
        </div>
      )}
    </>
  );
}
