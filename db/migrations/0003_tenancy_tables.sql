-- Tenancy schema: agencies, users, memberships, invites, audit_log, with row-level security.
-- Policies are written for tt_app. The migration role (the table owner) gets an explicit policy so that
-- the SECURITY DEFINER functions in 0004 and the last-owner trigger, which run as that owner, are not
-- blinded by FORCE ROW LEVEL SECURITY. The owner role is never used at runtime (config rejects it).

CREATE TABLE agencies (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  slug                 text        NOT NULL UNIQUE
                                   CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$'),
  live_sending_enabled boolean     NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- Global identity table: one row per person, not a tenant table.
CREATE TABLE users (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_subject text        NOT NULL UNIQUE CHECK (auth_subject <> ''),
  email        text        NOT NULL CHECK (email <> '' AND email = lower(email)),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  agency_id  uuid        NOT NULL REFERENCES agencies (id),
  user_id    uuid        NOT NULL REFERENCES users (id),
  role       text        NOT NULL CHECK (role IN ('owner', 'admin', 'agent')),
  status     text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agency_id, user_id)
);
CREATE INDEX memberships_user_id_idx ON memberships (user_id);

CREATE TABLE invites (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid        NOT NULL REFERENCES agencies (id),
  email       text        NOT NULL CHECK (email <> '' AND email = lower(email)),
  role        text        NOT NULL CHECK (role IN ('owner', 'admin', 'agent')),
  token_hash  bytea       NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at  timestamptz,
  invited_by  uuid        NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invites_agency_id_idx ON invites (agency_id);

CREATE TABLE audit_log (
  id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id     uuid        NOT NULL REFERENCES agencies (id),
  actor_user_id uuid        REFERENCES users (id),
  action        text        NOT NULL CHECK (action <> ''),
  detail        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_agency_created_idx ON audit_log (agency_id, created_at DESC);

-- Row-level security -------------------------------------------------------------------------------
ALTER TABLE agencies    ENABLE ROW LEVEL SECURITY;
ALTER TABLE agencies    FORCE ROW LEVEL SECURITY;
ALTER TABLE users       ENABLE ROW LEVEL SECURITY;
ALTER TABLE users       FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE invites     ENABLE ROW LEVEL SECURITY;
ALTER TABLE invites     FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_log   ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log   FORCE ROW LEVEL SECURITY;

-- With no app.agency_id set (or set to ''), nullif yields NULL and no row matches.
CREATE POLICY tenant_isolation ON agencies FOR ALL TO tt_app
  USING (id = nullif(current_setting('app.agency_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.agency_id', true), '')::uuid);
CREATE POLICY tenant_isolation ON memberships FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid)
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid);
CREATE POLICY tenant_isolation ON invites FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid)
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid);
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid)
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid);

-- users is global. tt_app sees only people who have a membership row in the current agency; the
-- subquery on memberships is itself subject to memberships' policy. No INSERT/UPDATE/DELETE policy
-- grants anything because tt_app has no such privilege on users.
CREATE POLICY agency_members_only ON users FOR ALL TO tt_app
  USING (EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.user_id = users.id
      AND m.agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
  ))
  WITH CHECK (false);

-- Definer-function access for the table owner.
CREATE POLICY owner_access ON agencies    FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON users       FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON memberships FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON invites     FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON audit_log   FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);

-- Privileges: tt_app gets the minimum. tt_system gets no table access at all. ------------------------
GRANT USAGE ON SCHEMA public TO tt_app, tt_system;

-- agencies: read own row; rename. live_sending_enabled is a compliance gate and is not tenant-writable.
GRANT SELECT ON agencies TO tt_app;
GRANT UPDATE (name) ON agencies TO tt_app;
-- users: read identity of members of the current agency; never auth_subject.
GRANT SELECT (id, email, created_at) ON users TO tt_app;
-- memberships: read, and change role/status. New memberships arrive only via the definer functions.
GRANT SELECT ON memberships TO tt_app;
GRANT UPDATE (role, status, updated_at) ON memberships TO tt_app;
-- invites: create, list (never token_hash), revoke.
GRANT SELECT (id, agency_id, email, role, expires_at, accepted_at, revoked_at, invited_by, created_at)
  ON invites TO tt_app;
GRANT INSERT (agency_id, email, role, token_hash, expires_at, invited_by) ON invites TO tt_app;
GRANT UPDATE (revoked_at) ON invites TO tt_app;
-- audit_log: append and read only. No UPDATE, no DELETE.
GRANT SELECT ON audit_log TO tt_app;
GRANT INSERT (agency_id, actor_user_id, action, detail) ON audit_log TO tt_app;

-- A new function must never be executable by PUBLIC by accident.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Last-owner guarantee ------------------------------------------------------------------------------
-- An agency always keeps at least one active owner. The trigger serialises on the agency row, so two
-- concurrent removals/demotions of different owners cannot both pass: the second one waits, then
-- re-counts against the first one's committed result.
CREATE FUNCTION memberships_keep_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.role = 'owner' AND OLD.status = 'active'
     AND (TG_OP = 'DELETE' OR NEW.role <> 'owner' OR NEW.status <> 'active'
          OR NEW.agency_id <> OLD.agency_id) THEN
    PERFORM 1 FROM public.agencies a WHERE a.id = OLD.agency_id FOR NO KEY UPDATE;
    IF NOT EXISTS (
      SELECT 1 FROM public.memberships m
      WHERE m.agency_id = OLD.agency_id AND m.role = 'owner' AND m.status = 'active'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'TT002', MESSAGE = 'last_owner';
    END IF;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION memberships_keep_owner() FROM PUBLIC;

CREATE TRIGGER memberships_keep_owner
  AFTER UPDATE OR DELETE ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_keep_owner();

-- An agency must have an active owner by the time its creating transaction commits.
CREATE FUNCTION agencies_require_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.agency_id = NEW.id AND m.role = 'owner' AND m.status = 'active'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT002', MESSAGE = 'last_owner';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION agencies_require_owner() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER agencies_require_owner
  AFTER INSERT ON agencies
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION agencies_require_owner();
