import { toDataURL } from "qrcode";
import { type ReactNode, useEffect, useState } from "react";
import { api, ROLE, type Session, useAction } from "./api.ts";
import { ErrorText, Field } from "./ui.tsx";

const Card = ({ title, children }: { title: string; children: ReactNode }) => (
  <main className="card"><p className="brand">Referral Desk</p><h1>{title}</h1>{children}</main>
);

function CodeField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <Field label="6-digit code">
      <input value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" required autoFocus />
    </Field>
  );
}

export function SignIn({ notice, done }: { notice: string; done: () => void }) {
  const { error, busy, run } = useAction();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  return (
    <Card title="Sign in">
      {notice && <p className="notice">{notice}</p>}
      <form onSubmit={(e) => { e.preventDefault(); run(async () => { await api("POST", "/session", { email: email.trim(), password }); done(); }); }}>
        <Field label="Email"><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></Field>
        <Field label="Password"><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
        <ErrorText>{error}</ErrorText>
        <button disabled={busy}>Sign in</button>
      </form>
    </Card>
  );
}

export function Mfa({ done }: { done: () => void }) {
  const { error, busy, run } = useAction();
  const [code, setCode] = useState("");
  return (
    <Card title="Enter your code">
      <p>Open your authenticator app and enter the code for Referral Desk.</p>
      <form onSubmit={(e) => { e.preventDefault(); run(async () => { await api("POST", "/session/mfa", { code }); done(); }); }}>
        <CodeField value={code} onChange={setCode} />
        <ErrorText>{error}</ErrorText>
        <button disabled={busy}>Continue</button>
      </form>
      <button type="button" className="link" onClick={() => api("DELETE", "/session").finally(done)}>Use another account</button>
    </Card>
  );
}

function MfaForm({ done }: { done: () => void }) {
  const { error, busy, run } = useAction();
  const [setup, setSetup] = useState<{ key: string; image: string }>();
  const [code, setCode] = useState("");
  const start = () => run(async () => {
    const { key, uri } = await api<{ key: string; uri: string }>("POST", "/account/mfa/start");
    setSetup({ key, image: await toDataURL(uri, { width: 200, margin: 1 }) });
  });
  if (!setup) return <><ErrorText>{error}</ErrorText><button type="button" disabled={busy} onClick={start}>Set up MFA</button></>;
  return (
    <form onSubmit={(e) => { e.preventDefault(); run(async () => { await api("POST", "/account/mfa/confirm", { code }); done(); }); }}>
      <p>Scan this with an authenticator app, such as Google Authenticator or 1Password.</p>
      <img src={setup.image} alt="QR code with your setup key" width={200} height={200} />
      <p className="muted">Can't scan it? Enter this key: <code>{setup.key.match(/.{4}/g)!.join(" ")}</code></p>
      <CodeField value={code} onChange={setCode} />
      <ErrorText>{error}</ErrorText>
      <button disabled={busy}>Turn on MFA</button>
    </form>
  );
}

export function MfaSetup({ done, signOut }: { done: () => void; signOut: () => void }) {
  return (
    <Card title="Protect your account">
      <p>Everyone needs a second step to sign in, so a stolen password isn't enough to see patient records.</p>
      <MfaForm done={done} />
      <button type="button" className="link" onClick={signOut}>Sign out</button>
    </Card>
  );
}

export function Account({ session }: { session: Session }) {
  const { error, busy, run } = useAction();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [saved, setSaved] = useState(false);
  return (
    <div className="narrow">
      <h1>{session.name}</h1>
      <p className="muted">{session.email} · {session.clinicName} · {session.roles.map((role) => ROLE[role]).join(", ")}</p>
      <section>
        <h2>Two-step sign-in (MFA)</h2>
        <p>On. To change phones, ask your clinic's admin to reset it.</p>
      </section>
      <section>
        <h2>Change password</h2>
        <form onSubmit={(e) => { e.preventDefault(); setSaved(false); run(async () => { await api("PUT", "/account/password", { current, new: next }); setCurrent(""); setNext(""); setSaved(true); }); }}>
          <Field label="Current password"><input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required /></Field>
          <Field label="New password" hint="At least 12 characters."><input type="password" autoComplete="new-password" minLength={12} maxLength={128} value={next} onChange={(e) => setNext(e.target.value)} required /></Field>
          <ErrorText>{error}</ErrorText>
          {saved && <p className="notice" role="status">Password changed. You were signed out everywhere else.</p>}
          <button disabled={busy}>Change password</button>
        </form>
      </section>
    </div>
  );
}

export function Invitation() {
  // After the #, so it never reaches the server's logs.
  const [token] = useState(() => location.hash.slice(1));
  const { error, busy, run } = useAction();
  const [invited, setInvited] = useState<{ clinic_name: string; email: string; name: string; has_account: boolean }>();
  const [password, setPassword] = useState("");
  const [done, setDone] = useState(false);
  useEffect(() => { run(async () => setInvited(await api("POST", "/invitations/view", { token }))); }, []);
  if (done) return <Card title="You're in"><p>Sign in with {invited?.email} to continue.</p><a className="button" href="/">Sign in</a></Card>;
  if (!invited) return <Card title="Invitation"><ErrorText>{error}</ErrorText></Card>;
  return (
    <Card title={`Join ${invited.clinic_name}`}>
      <form onSubmit={(e) => { e.preventDefault(); run(async () => { await api("POST", "/invitations/accept", { token, password }); setDone(true); }); }}>
        <Field label="Email"><input value={invited.email} autoComplete="username" readOnly /></Field>
        <Field label={invited.has_account ? "Your current password" : "Choose a password"} hint={invited.has_account ? "You already have an account." : "At least 12 characters."}>
          <input type="password" autoComplete={invited.has_account ? "current-password" : "new-password"} minLength={12} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
        </Field>
        <ErrorText>{error}</ErrorText>
        <button disabled={busy}>Join</button>
      </form>
    </Card>
  );
}
