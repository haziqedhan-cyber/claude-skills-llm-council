-- Role used for every household request. It owns nothing and cannot bypass row level security.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'duitkita_app') THEN CREATE ROLE duitkita_app NOLOGIN NOBYPASSRLS; END IF;
  EXECUTE format('GRANT duitkita_app TO %I', current_user);
END $$;

-- Tables managed by better-auth.
CREATE TABLE "user" (
  id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, "emailVerified" boolean NOT NULL DEFAULT false, image text,
  "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE "session" (
  id text PRIMARY KEY, "expiresAt" timestamptz NOT NULL, token text NOT NULL UNIQUE, "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "ipAddress" text, "userAgent" text, "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE);
CREATE INDEX session_by_user ON "session"("userId");
CREATE TABLE "account" (
  id text PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL, "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, scope text, password text,
  "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now());
CREATE INDEX account_by_user ON "account"("userId");
CREATE TABLE "verification" (
  id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, "expiresAt" timestamptz NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now());

CREATE TABLE app_secret (name text PRIMARY KEY, value text NOT NULL);

CREATE TABLE household (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, rev bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE member (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  user_id text UNIQUE REFERENCES "user"(id) ON DELETE SET NULL, name text NOT NULL, role text NOT NULL CHECK (role IN ('owner','partner')),
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (household_id, role), UNIQUE (household_id, id));
CREATE TABLE invitation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE, member_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, accepted_at timestamptz, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, member_id) REFERENCES member(household_id, id) ON DELETE CASCADE);

-- Settings-like records (accounts, cards, commitments...). Shape is validated by shared/schema.ts; versions stop lost updates.
CREATE TABLE doc (
  household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE, id text NOT NULL, type text NOT NULL, data jsonb NOT NULL, version int NOT NULL DEFAULT 1,
  deleted boolean NOT NULL DEFAULT false, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (household_id, id));

CREATE TABLE import_batch (
  id uuid PRIMARY KEY, household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE, kind text NOT NULL, file_name text NOT NULL, file_hash text NOT NULL, summary jsonb NOT NULL,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), cancelled_at timestamptz, UNIQUE (household_id, id));

CREATE TABLE tx (
  household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE, id uuid NOT NULL, date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('expense','income','transfer','card_payment','refund','charge','set_aside')),
  amount bigint NOT NULL CHECK (amount > 0), account_id text, to_account_id text, card_id text, category_id text, member_id uuid, income_id text, task_key text,
  credited_on date, on_behalf boolean NOT NULL DEFAULT false, reserve_of text, note text NOT NULL DEFAULT '', source text NOT NULL DEFAULT 'manual', import_id uuid,
  version int NOT NULL DEFAULT 1, voided boolean NOT NULL DEFAULT false, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, id),
  FOREIGN KEY (household_id, account_id) REFERENCES doc(household_id, id), FOREIGN KEY (household_id, to_account_id) REFERENCES doc(household_id, id),
  FOREIGN KEY (household_id, card_id) REFERENCES doc(household_id, id), FOREIGN KEY (household_id, category_id) REFERENCES doc(household_id, id),
  FOREIGN KEY (household_id, income_id) REFERENCES doc(household_id, id), FOREIGN KEY (household_id, reserve_of) REFERENCES doc(household_id, id),
  FOREIGN KEY (household_id, member_id) REFERENCES member(household_id, id), FOREIGN KEY (household_id, import_id) REFERENCES import_batch(household_id, id),
  CHECK (credited_on IS NULL OR (kind = 'card_payment' AND credited_on >= date)), CHECK (account_id IS DISTINCT FROM to_account_id OR account_id IS NULL));
CREATE INDEX tx_date ON tx(household_id, date);
-- Every imported bank line, and the one transaction it belongs to. The key makes a repeated import harmless.
CREATE TABLE bank_line (
  household_id uuid NOT NULL, hash text NOT NULL, tx_id uuid NOT NULL, import_id uuid, PRIMARY KEY (household_id, hash),
  FOREIGN KEY (household_id, tx_id) REFERENCES tx(household_id, id) ON DELETE CASCADE, FOREIGN KEY (household_id, import_id) REFERENCES import_batch(household_id, id));

CREATE TABLE task_state (
  household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE, key text NOT NULL, amount bigint CHECK (amount >= 0), due date, note text NOT NULL DEFAULT '', waived text,
  version int NOT NULL DEFAULT 1, PRIMARY KEY (household_id, key));
CREATE TABLE task_mark (
  household_id uuid NOT NULL, key text NOT NULL, member_id uuid NOT NULL, at timestamptz NOT NULL DEFAULT now(), note text NOT NULL DEFAULT '',
  PRIMARY KEY (household_id, key, member_id), FOREIGN KEY (household_id, member_id) REFERENCES member(household_id, id) ON DELETE CASCADE);

CREATE TABLE history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE, member_id uuid, label text NOT NULL, changes jsonb NOT NULL,
  import_id uuid, undone_at timestamptz, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX history_at ON history(household_id, at DESC);

CREATE TABLE push_sub (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE, member_id uuid NOT NULL, endpoint text NOT NULL UNIQUE, keys jsonb NOT NULL,
  show_amounts boolean NOT NULL DEFAULT false, last_sent date, FOREIGN KEY (household_id, member_id) REFERENCES member(household_id, id) ON DELETE CASCADE);

-- Household isolation, enforced by the database itself.
CREATE FUNCTION app_household() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
  $$ SELECT household_id FROM public.member WHERE user_id = nullif(current_setting('app.user_id', true), '') $$;
CREATE FUNCTION app_is_owner() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
  $$ SELECT EXISTS (SELECT 1 FROM public.member WHERE user_id = nullif(current_setting('app.user_id', true), '') AND role = 'owner') $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['household','member','invitation','doc','import_batch','tx','bank_line','task_state','task_mark','history','push_sub'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['doc','import_batch','tx','bank_line','task_state','task_mark','history','push_sub'] LOOP
    EXECUTE format('CREATE POLICY own_household ON %I TO duitkita_app USING (household_id = app_household()) WITH CHECK (household_id = app_household())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO duitkita_app', t);
  END LOOP;
END $$;
CREATE POLICY own_household ON household TO duitkita_app USING (id = app_household()) WITH CHECK (id = app_household());
CREATE POLICY read_members ON member FOR SELECT TO duitkita_app USING (household_id = app_household());
CREATE POLICY owner_invites ON invitation TO duitkita_app USING (household_id = app_household() AND app_is_owner()) WITH CHECK (household_id = app_household() AND app_is_owner());
GRANT USAGE ON SCHEMA public TO duitkita_app;
GRANT SELECT, UPDATE ON household TO duitkita_app;
GRANT SELECT ON member TO duitkita_app;
GRANT UPDATE (name) ON member TO duitkita_app;
CREATE POLICY rename_members ON member FOR UPDATE TO duitkita_app USING (household_id = app_household() AND app_is_owner());
GRANT SELECT, INSERT, UPDATE ON invitation TO duitkita_app;
REVOKE ALL ON FUNCTION app_household(), app_is_owner() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_household(), app_is_owner() TO duitkita_app;
