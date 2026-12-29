import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, NavLink, Route, Routes } from "react-router";
import { Audit, Team } from "./admin.tsx";
import { api, onSignedOut, type Session } from "./api.ts";
import { Account, Invitation, Mfa, MfaSetup, SignIn } from "./auth.tsx";
import { ReferralForm, ReferralList, ReferralPage } from "./referrals.tsx";
import "./style.css";

function App() {
  // Undefined while loading, null when signed out.
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [notice, setNotice] = useState("");
  const refresh = () => api<Session>("GET", "/session").then((s) => { setSession(s); setNotice(""); }, () => setSession(null));
  useEffect(() => {
    onSignedOut.current = () => { setNotice("You were signed out to protect patient data. Sign in to continue."); setSession(null); };
    refresh();
  }, []);

  if (location.pathname === "/invitation") return <Invitation />;
  if (session === undefined) return null;
  if (!session) return <SignIn notice={notice} done={refresh} />;
  if (session.stage === "mfa") return <Mfa done={refresh} />;

  const signOut = () => api("DELETE", "/session").finally(() => setSession(null));
  if (session.stage === "setup") return <MfaSetup done={refresh} signOut={signOut} />;

  const has = (...roles: string[]) => session.roles.some((role) => roles.includes(role));
  const received = has("coordinator", "clinician");
  const home = received ? "/received" : has("referrer") ? "/sent" : "/team";
  const switchClinic = async (id: string) => { await api("PUT", "/session/clinic", { clinic_id: id }); location.assign("/"); };
  return (
    <>
      <header>
        <strong>Referral Desk</strong>
        <nav aria-label="Main">
          {received && <NavLink to="/received">Received</NavLink>}
          {has("referrer") && <NavLink to="/sent">Sent</NavLink>}
          {has("admin") && <NavLink to="/team">Team</NavLink>}
          {has("admin") && <NavLink to="/audit">Audit log</NavLink>}
        </nav>
        {session.clinics.length > 1 ? (
          <select aria-label="Clinic" value={session.clinicId} onChange={(e) => switchClinic(e.target.value)}>
            {session.clinics.map((clinic) => <option key={clinic.id} value={clinic.id}>{clinic.name}</option>)}
          </select>
        ) : <span className="muted">{session.clinicName}</span>}
        <NavLink to="/account">{session.name}</NavLink>
        <button type="button" className="link" onClick={signOut}>Sign out</button>
      </header>
      <main>
        <Routes>
          {received && <Route path="/received" element={<ReferralList key="received" box="received" />} />}
          {has("referrer") && <Route path="/sent" element={<ReferralList key="sent" box="sent" />} />}
          {has("referrer") && <Route path="/referrals/new" element={<ReferralForm />} />}
          {has("referrer") && <Route path="/referrals/:id/edit" element={<ReferralForm />} />}
          <Route path="/referrals/:id" element={<ReferralPage session={session} />} />
          {has("admin") && <Route path="/team" element={<Team session={session} />} />}
          {has("admin") && <Route path="/audit" element={<Audit />} />}
          <Route path="/account" element={<Account session={session} />} />
          <Route path="*" element={<Navigate to={home} replace />} />
        </Routes>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<BrowserRouter><App /></BrowserRouter>);
