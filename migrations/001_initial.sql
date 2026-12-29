-- Who may see what is decided here, not only in the app. Each request states who is asking
-- (see src/db.ts), and row-level security hides everything else. With nothing stated, nothing shows.

-- What the running app may do. The login that holds it is created in src/migrate.ts.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'referral_app') THEN CREATE ROLE referral_app NOLOGIN; END IF;
END $$;

CREATE SCHEMA app;
GRANT USAGE ON SCHEMA app, public TO referral_app;

CREATE FUNCTION app.clinic_id() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.clinic_id', true), '')::uuid $$;
CREATE FUNCTION app.user_id() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;
CREATE FUNCTION app.has_role(role text) RETURNS boolean LANGUAGE sql STABLE
  AS $$ SELECT role = ANY (string_to_array(coalesce(current_setting('app.roles', true), ''), ',')) $$;
-- Hash of the invitation link being used, for people who can't sign in yet.
CREATE FUNCTION app.invitation() RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.invitation', true), '') $$;

CREATE TABLE clinics (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE,
  city       text NOT NULL,
  time_zone  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           text NOT NULL UNIQUE CHECK (email = lower(email)),
  name            text NOT NULL,
  password_hash   text NOT NULL,
  totp_secret     text, -- Encrypted by the app.
  totp_enabled    boolean NOT NULL DEFAULT false,
  totp_last_step  bigint NOT NULL DEFAULT 0, -- A code works once.
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT totp_enabled OR totp_secret IS NOT NULL)
);

CREATE TABLE memberships (
  clinic_id  uuid NOT NULL REFERENCES clinics (id),
  user_id    uuid NOT NULL REFERENCES users (id),
  roles      text[] NOT NULL CHECK (cardinality(roles) > 0 AND roles <@ ARRAY['referrer', 'coordinator', 'clinician', 'admin']),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clinic_id, user_id)
);
CREATE INDEX memberships_user ON memberships (user_id);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY, -- A copy of this table can't be used to sign in.
  user_id    uuid NOT NULL REFERENCES users (id),
  clinic_id  uuid NOT NULL REFERENCES clinics (id),
  mfa_passed boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE invitations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  text NOT NULL UNIQUE,
  clinic_id   uuid NOT NULL REFERENCES clinics (id),
  email       text NOT NULL CHECK (email = lower(email)),
  name        text NOT NULL,
  roles       text[] NOT NULL,
  invited_by  uuid NOT NULL REFERENCES users (id),
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invitations_clinic ON invitations (clinic_id);

CREATE TABLE patients (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id     uuid NOT NULL REFERENCES clinics (id),
  name          text NOT NULL,
  date_of_birth date NOT NULL,
  phone         text,
  email         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, clinic_id)
);
CREATE INDEX patients_clinic_name ON patients (clinic_id, lower(name));

CREATE TABLE referrals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code           text NOT NULL UNIQUE, -- Safe to say out loud or put in a URL. Random, so it reveals no volumes.
  from_clinic_id uuid NOT NULL REFERENCES clinics (id),
  to_clinic_id   uuid NOT NULL REFERENCES clinics (id),
  patient_id     uuid NOT NULL,
  specialty      text NOT NULL,
  urgency        text NOT NULL CHECK (urgency IN ('routine', 'urgent')),
  reason         text NOT NULL,
  summary        text NOT NULL,
  status         text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'info_requested', 'accepted', 'scheduled', 'completed', 'declined', 'cancelled')),
  assigned_to    uuid,
  appointment_at timestamptz,
  report         text,
  created_by     uuid NOT NULL REFERENCES users (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  version        integer NOT NULL DEFAULT 1,
  CHECK (from_clinic_id <> to_clinic_id),
  CHECK (status NOT IN ('scheduled', 'completed') OR (appointment_at IS NOT NULL AND assigned_to IS NOT NULL)),
  CHECK ((status = 'completed') = (report IS NOT NULL)),
  -- Foreign keys ignore row-level security, so these stop a clinic from referring someone else's
  -- patient, or assigning someone from another clinic.
  FOREIGN KEY (patient_id, from_clinic_id) REFERENCES patients (id, clinic_id),
  FOREIGN KEY (to_clinic_id, assigned_to) REFERENCES memberships (clinic_id, user_id)
);
CREATE INDEX referrals_from ON referrals (from_clinic_id, updated_at DESC);
CREATE INDEX referrals_to ON referrals (to_clinic_id, updated_at DESC);
CREATE INDEX referrals_patient ON referrals (patient_id);

-- What the other clinic received can't be rewritten later, and a closed referral can't change.
CREATE FUNCTION app.protect_referral() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('completed', 'declined', 'cancelled') THEN
    RAISE EXCEPTION 'a closed referral cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.id, NEW.code, NEW.from_clinic_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.code, OLD.from_clinic_id, OLD.created_by, OLD.created_at)
     OR (OLD.status <> 'draft' AND (NEW.to_clinic_id, NEW.patient_id, NEW.specialty, NEW.urgency, NEW.reason, NEW.summary)
     IS DISTINCT FROM (OLD.to_clinic_id, OLD.patient_id, OLD.specialty, OLD.urgency, OLD.reason, OLD.summary)) THEN
    RAISE EXCEPTION 'a sent referral cannot be rewritten' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER protect_referral BEFORE UPDATE ON referrals FOR EACH ROW EXECUTE FUNCTION app.protect_referral();

CREATE TABLE referral_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  referral_id uuid NOT NULL REFERENCES referrals (id),
  clinic_id   uuid NOT NULL REFERENCES clinics (id),
  user_id     uuid NOT NULL REFERENCES users (id),
  action      text NOT NULL,
  detail      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX referral_events_referral ON referral_events (referral_id, id);

CREATE TABLE messages (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  referral_id uuid NOT NULL REFERENCES referrals (id),
  clinic_id   uuid NOT NULL REFERENCES clinics (id),
  user_id     uuid NOT NULL REFERENCES users (id),
  internal    boolean NOT NULL, -- Hidden from the other clinic.
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_referral ON messages (referral_id, id);

-- Who did or saw what. IDs only, no patient details. No foreign keys, so nothing here depends on other rows.
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  clinic_id   uuid NOT NULL,
  user_id     uuid NOT NULL,
  action      text NOT NULL,
  referral_id uuid,
  patient_id  uuid,
  detail      jsonb,
  ip          text,
  request_id  text
);
CREATE INDEX audit_log_clinic ON audit_log (clinic_id, id DESC);
CREATE INDEX audit_log_referral ON audit_log (referral_id, id DESC);

-- Resetting someone's MFA affects every clinic they belong to, so an admin may do it only for people who
-- are in no other clinic. Admins can't see other clinics' members, so this looks for them.
CREATE FUNCTION app.only_in_this_clinic(member uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT NOT EXISTS (SELECT FROM public.memberships WHERE user_id = member AND clinic_id IS DISTINCT FROM app.clinic_id()) $$;
REVOKE EXECUTE ON FUNCTION app.only_in_this_clinic FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.only_in_this_clinic TO referral_app;

-- Lets an admin look up who opened a referral by its code, without being able to open it themselves.
CREATE FUNCTION app.referral_id(wanted text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT id FROM public.referrals WHERE code = wanted $$;
REVOKE EXECUTE ON FUNCTION app.referral_id FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.referral_id TO referral_app;

ALTER TABLE memberships     ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations     ENABLE ROW LEVEL SECURITY;
ALTER TABLE patients        ENABLE ROW LEVEL SECURITY;
ALTER TABLE referrals       ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages        ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log       ENABLE ROW LEVEL SECURITY;

-- (SELECT ...) makes PostgreSQL evaluate the function once per query instead of once per row.
CREATE POLICY see ON referrals FOR SELECT USING (
  (from_clinic_id = (SELECT app.clinic_id()) AND (SELECT app.has_role('referrer')))
  OR (to_clinic_id = (SELECT app.clinic_id()) AND status <> 'draft' AND (
    (SELECT app.has_role('coordinator'))
    OR ((SELECT app.has_role('clinician')) AND assigned_to = (SELECT app.user_id()))
  ))
);
CREATE POLICY create_own ON referrals FOR INSERT WITH CHECK (
  from_clinic_id = (SELECT app.clinic_id()) AND created_by = (SELECT app.user_id())
  AND (SELECT app.has_role('referrer')) AND status = 'draft'
);
-- Applies on top of "see": only rows you can see can be changed.
CREATE POLICY change ON referrals FOR UPDATE USING ((SELECT app.clinic_id()) IN (from_clinic_id, to_clinic_id));

-- The referral lookup is itself limited by the policy above.
CREATE POLICY see ON patients FOR SELECT USING (
  (clinic_id = (SELECT app.clinic_id()) AND (SELECT app.has_role('referrer')))
  OR EXISTS (SELECT FROM referrals r WHERE r.patient_id = patients.id)
);
CREATE POLICY create_own ON patients FOR INSERT WITH CHECK (
  clinic_id = (SELECT app.clinic_id()) AND (SELECT app.has_role('referrer'))
);

CREATE POLICY see ON referral_events FOR SELECT USING (EXISTS (SELECT FROM referrals r WHERE r.id = referral_id));
CREATE POLICY add_own ON referral_events FOR INSERT WITH CHECK (
  clinic_id = (SELECT app.clinic_id()) AND user_id = (SELECT app.user_id())
  AND EXISTS (SELECT FROM referrals r WHERE r.id = referral_id)
);

CREATE POLICY see ON messages FOR SELECT USING (
  (clinic_id = (SELECT app.clinic_id()) OR NOT internal) AND EXISTS (SELECT FROM referrals r WHERE r.id = referral_id)
);
CREATE POLICY add_own ON messages FOR INSERT WITH CHECK (
  clinic_id = (SELECT app.clinic_id()) AND user_id = (SELECT app.user_id())
  AND EXISTS (SELECT FROM referrals r WHERE r.id = referral_id)
);

CREATE POLICY see ON memberships FOR SELECT USING (
  clinic_id = (SELECT app.clinic_id()) OR user_id = (SELECT app.user_id())
);
CREATE POLICY manage ON memberships FOR UPDATE USING (
  clinic_id = (SELECT app.clinic_id()) AND (SELECT app.has_role('admin'))
);
CREATE POLICY see ON invitations FOR SELECT USING (
  (clinic_id = (SELECT app.clinic_id()) AND (SELECT app.has_role('admin'))) OR token_hash = (SELECT app.invitation())
);
CREATE POLICY create_own ON invitations FOR INSERT WITH CHECK (
  clinic_id = (SELECT app.clinic_id()) AND invited_by = (SELECT app.user_id()) AND (SELECT app.has_role('admin'))
);
CREATE POLICY accept ON invitations FOR UPDATE USING (token_hash = (SELECT app.invitation()));

-- Someone holding an invitation may join that clinic, with exactly the roles in it.
CREATE POLICY join_invited ON memberships FOR INSERT WITH CHECK (
  user_id = (SELECT app.user_id()) AND EXISTS (
    SELECT FROM invitations i WHERE i.token_hash = (SELECT app.invitation())
      AND i.clinic_id = memberships.clinic_id AND i.roles = memberships.roles
      AND i.accepted_at IS NULL AND i.expires_at > now()
  )
);
CREATE POLICY rejoin_invited ON memberships FOR UPDATE USING (
  user_id = (SELECT app.user_id()) AND EXISTS (SELECT FROM invitations i WHERE i.clinic_id = memberships.clinic_id)
) WITH CHECK (
  user_id = (SELECT app.user_id()) AND EXISTS (
    SELECT FROM invitations i WHERE i.token_hash = (SELECT app.invitation())
      AND i.clinic_id = memberships.clinic_id AND i.roles = memberships.roles
      AND i.accepted_at IS NULL AND i.expires_at > now()
  )
);

CREATE POLICY see ON audit_log FOR SELECT USING (
  clinic_id = (SELECT app.clinic_id()) AND (SELECT app.has_role('admin'))
);
CREATE POLICY add_own ON audit_log FOR INSERT WITH CHECK (
  clinic_id = (SELECT app.clinic_id()) AND user_id = (SELECT app.user_id())
);

-- Nothing may be deleted except sessions. Events, messages and the audit log can't be edited either.
GRANT SELECT ON clinics TO referral_app;
GRANT SELECT, INSERT, UPDATE ON users TO referral_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO referral_app;
GRANT SELECT, INSERT ON memberships, invitations, patients, referrals, referral_events, messages, audit_log TO referral_app;
GRANT UPDATE (roles, active) ON memberships TO referral_app;
GRANT UPDATE (accepted_at) ON invitations TO referral_app;
GRANT UPDATE (to_clinic_id, patient_id, specialty, urgency, reason, summary, status, assigned_to, appointment_at, report)
  ON referrals TO referral_app;
