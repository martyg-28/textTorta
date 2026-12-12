-- Tenancy schema: agencies, users, memberships, invites, audit_log, with row-level security.
-- Policies are written for tt_app. The migration role (the table owner) gets an explicit policy so that
-- the SECURITY DEFINER functions in 0004 and 0005 and the triggers below, which run as that owner, are not
-- blinded by FORCE ROW LEVEL SECURITY. The owner role is never used at runtime (the pool posture check
-- rejects it). Note the trade-off: a definer function is a full RLS bypass for whatever it contains, so
-- every such function derives its tenant from the session settings or its arguments explicitly.

-- A new function must never be executable by PUBLIC by accident.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- The one place email addresses are normalised: trim, ASCII lower-case, reject anything that is not a
-- plain ASCII address. Non-ASCII addresses are refused rather than case-folded because folding is
-- locale- and Unicode-version-dependent, and a mismatch between the folding of two components is how
-- invite and identity checks get bypassed. Lower-casing is done with translate() so it cannot depend on
-- the database locale (Turkish dotless i). Raises SQLSTATE TT001 with a stable message.
CREATE FUNCTION normalize_email(p_email text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v text;
BEGIN
  IF p_email IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_email';
  END IF;
  v := btrim(p_email, E' \t\r\n');
  IF v ~ '[^\x01-\x7F]' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'email_not_ascii';
  END IF;
  v := translate(v, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz');
  IF length(v) > 254 OR v !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_email';
  END IF;
  RETURN v;
END
$$;

-- Trim ALL leading and trailing whitespace ([[:space:]]: space, tab, newline, carriage return, form feed,
-- vertical tab), not only spaces. A name made of nothing but whitespace trims to '' and is rejected by the
-- length check wherever this is used. Used by the table CHECK and by the functions that write a name, so
-- they cannot disagree.
CREATE FUNCTION normalize_name(p_name text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT regexp_replace(p_name, '^[[:space:]]+|[[:space:]]+$', '', 'g')
$$;

CREATE TABLE agencies (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text        NOT NULL CHECK (name = normalize_name(name) AND char_length(name) BETWEEN 1 AND 200),
  slug                 text        NOT NULL UNIQUE
                                   CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$'),
  live_sending_enabled boolean     NOT NULL DEFAULT false,
  -- Bumped by internal_lock_agency() on every membership, invite and owner-affecting change. Updating the
  -- row (not only locking it) makes concurrent REPEATABLE READ / SERIALIZABLE transactions fail with a
  -- serialization error instead of acting on a stale snapshot.
  change_seq           bigint      NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- Global identity table: one row per person, not a tenant table.
CREATE TABLE users (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_subject text        NOT NULL UNIQUE CHECK (auth_subject <> ''),
  email        text        NOT NULL CHECK (email = normalize_email(email)),
  -- As asserted by the identity provider; only system_upsert_user writes it, together with the email.
  email_verified boolean     NOT NULL DEFAULT false,
  created_at   timestamptz   NOT NULL DEFAULT now()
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
  email       text        NOT NULL CHECK (email = normalize_email(email)),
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

-- Actor verification for row-level security -------------------------------------------------------
-- The tenant policies below must not trust app.agency_id alone: a removed member, or a member of another
-- agency, could otherwise read an agency by setting (or keeping) its id. This helper tells a policy who
-- is acting, from the three transaction-local settings withTenant sets:
--   app.agency_id   the agency the transaction works in;
--   app.user_id     the acting person ('' for no actor);
--   app.actor_kind  'user', or 'system' for the explicit no-actor variant (background reads).
-- It returns 'member' when app.user_id is an ACTIVE member of app.agency_id, 'system' when there is no
-- user and the explicit marker is set, and NULL otherwise: an empty user id WITHOUT the marker sees
-- nothing, so a bug that loses the user id fails closed instead of becoming a system context.
-- SECURITY DEFINER (owned by the migration role, which has the owner_access policy) so that reading
-- memberships here is not itself subject to the memberships policy, which would recurse. STABLE, one
-- primary-key lookup, and called from policies as an uncorrelated sub-select so it runs once per query,
-- not once per row. It takes no arguments and reads only the caller's own settings.
CREATE FUNCTION internal_actor_access() RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid := nullif(current_setting('app.agency_id', true), '')::uuid;
  v_user uuid := nullif(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF v_agency IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_user IS NULL THEN
    IF current_setting('app.actor_kind', true) = 'system' THEN
      RETURN 'system';
    END IF;
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.agency_id = v_agency AND m.user_id = v_user AND m.status = 'active'
  ) THEN
    RETURN 'member';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION internal_actor_access() FROM PUBLIC;
-- Policies run with the privileges of the querying role, so tt_app needs EXECUTE.
GRANT EXECUTE ON FUNCTION internal_actor_access() TO tt_app;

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

-- A row is visible to tt_app only in the current agency AND to an active member of it. The explicit
-- system actor (no user, app.actor_kind = 'system') gets a separate FOR SELECT policy: reads only. Because
-- the policies are permissive and OR together, SELECT passes for a member or the system actor, while
-- INSERT, UPDATE and DELETE (the FOR ALL policy alone) pass only for an active member; the system actor
-- can write nothing even if a careless grant ever gave tt_app a write privilege.
-- With no app.agency_id set (or ''), nullif yields NULL and no row matches.
CREATE POLICY tenant_isolation ON agencies FOR ALL TO tt_app
  USING (id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'member')
  WITH CHECK (id = nullif(current_setting('app.agency_id', true), '')::uuid
              AND (SELECT public.internal_actor_access()) = 'member');
CREATE POLICY tenant_system_read ON agencies FOR SELECT TO tt_app
  USING (id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'system');
CREATE POLICY tenant_isolation ON memberships FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'member')
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
              AND (SELECT public.internal_actor_access()) = 'member');
CREATE POLICY tenant_system_read ON memberships FOR SELECT TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'system');
CREATE POLICY tenant_isolation ON invites FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'member')
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
              AND (SELECT public.internal_actor_access()) = 'member');
CREATE POLICY tenant_system_read ON invites FOR SELECT TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'system');
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'member')
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
              AND (SELECT public.internal_actor_access()) = 'member');
CREATE POLICY tenant_system_read ON audit_log FOR SELECT TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'system');

-- users is global. tt_app sees only people who have an ACTIVE membership in the current agency (removed
-- members stop being visible), and only to an authorised actor; the subquery on memberships is itself
-- subject to memberships' policies. No INSERT/UPDATE/DELETE policy grants anything because tt_app has no
-- such privilege on users.
CREATE POLICY agency_members_only ON users FOR ALL TO tt_app
  USING ((SELECT public.internal_actor_access()) = 'member' AND EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.user_id = users.id
      AND m.agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
      AND m.status = 'active'
  ))
  WITH CHECK (false);
CREATE POLICY system_read_members ON users FOR SELECT TO tt_app
  USING ((SELECT public.internal_actor_access()) = 'system' AND EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.user_id = users.id
      AND m.agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
      AND m.status = 'active'
  ));

-- Definer-function access for the table owner.
CREATE POLICY owner_access ON agencies    FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON users       FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON memberships FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON invites     FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_access ON audit_log   FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);

-- Privileges: tt_app gets read access only. Every write goes through a SECURITY DEFINER function ------
-- (0005_app_functions: app_*, executed by tt_app; 0004_system_functions: system_*, executed by
-- tt_system), because a column-level UPDATE or INSERT grant cannot express "owners may promote, admins
-- may not". tt_system gets no table access at all.
GRANT USAGE ON SCHEMA public TO tt_app, tt_system;

-- agencies: read the own row, column by column, so a column added later (a credential, a provider key) is
-- NOT readable by default and needs an explicit grant. live_sending_enabled is a compliance gate and is
-- not tenant-writable.
GRANT SELECT (id, name, slug, live_sending_enabled, change_seq, created_at) ON agencies TO tt_app;
-- users: read identity of members of the current agency; never auth_subject.
GRANT SELECT (id, email, created_at) ON users TO tt_app;
GRANT SELECT ON memberships TO tt_app;
-- invites: list, never token_hash.
GRANT SELECT (id, agency_id, email, role, expires_at, accepted_at, revoked_at, invited_by, created_at)
  ON invites TO tt_app;
GRANT SELECT ON audit_log TO tt_app;

-- Serialisation ------------------------------------------------------------------------------------
-- Every change to who belongs to an agency, who may invite and which invites are pending starts by
-- calling this. FOR NO KEY UPDATE makes such changes within one agency strictly sequential; the UPDATE that
-- follows makes a REPEATABLE READ or SERIALIZABLE transaction that started before another one committed
-- fail with SQLSTATE 40001 instead of deciding on a stale snapshot. Not executable by any runtime role;
-- only the definer functions and triggers below call it.
--
-- Why NO KEY UPDATE and not FOR UPDATE: every insert into a table with a foreign key to agencies (a
-- 200,000-row contact import, a campaign, a message) takes FOR KEY SHARE on the agency row. FOR UPDATE
-- conflicts with FOR KEY SHARE, so an uncommitted membership change would block, and could deadlock with,
-- every such insert for the whole agency. FOR NO KEY UPDATE conflicts with itself, FOR SHARE and FOR UPDATE
-- but NOT with FOR KEY SHARE, so managers are still strictly serialised while foreign-key inserts flow.
-- The change_seq bump is an UPDATE of a column in no unique index, which PostgreSQL also takes as NO KEY
-- UPDATE (never UPDATE), so it does not block foreign-key inserts either. Keep it that way: never update
-- agencies.id or agencies.slug (or any column in a unique index) inside these paths. A tiny advisory lock
-- was the alternative; a row lock is preferred because it also drives the 40001 failure above.
CREATE FUNCTION internal_lock_agency(p_agency_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.agencies a WHERE a.id = p_agency_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  UPDATE public.agencies SET change_seq = change_seq + 1 WHERE id = p_agency_id;
END
$$;
REVOKE ALL ON FUNCTION internal_lock_agency(uuid) FROM PUBLIC;

-- Last-owner guarantee ------------------------------------------------------------------------------
-- An agency always keeps at least one active owner, at any isolation level. The trigger takes the agency
-- lock before counting, so two concurrent removals/demotions of different owners cannot both pass: under
-- READ COMMITTED the second waits and then counts against the first one's committed result (the count is a
-- separate statement with a fresh snapshot); under REPEATABLE READ or SERIALIZABLE the second fails with a
-- serialization error because the agency row changed after its snapshot.
CREATE FUNCTION memberships_keep_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.role = 'owner' AND OLD.status = 'active'
     AND (TG_OP = 'DELETE' OR NEW.role <> 'owner' OR NEW.status <> 'active'
          OR NEW.agency_id <> OLD.agency_id) THEN
    PERFORM public.internal_lock_agency(OLD.agency_id);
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

-- Invite authority follows membership. When a member is removed or demoted, the invites they issued and
-- which are still pending are revoked in the same transaction: everything when they are removed or become
-- an agent (agents may not invite), and owner invites when they stop being an owner. Doing it in a
-- trigger covers every path that changes a membership, not only the application functions.
CREATE FUNCTION memberships_revoke_invites() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.status = 'active' AND (NEW.status <> 'active' OR NEW.role <> OLD.role) THEN
    UPDATE public.invites i SET revoked_at = now()
     WHERE i.agency_id = OLD.agency_id AND i.invited_by = OLD.user_id
       AND i.accepted_at IS NULL AND i.revoked_at IS NULL
       AND (NEW.status <> 'active' OR NEW.role = 'agent'
            OR (i.role = 'owner' AND NEW.role <> 'owner'));
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION memberships_revoke_invites() FROM PUBLIC;

CREATE TRIGGER memberships_revoke_invites
  AFTER UPDATE ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_revoke_invites();

-- An agency must have an active owner by the time its creating transaction commits.
CREATE FUNCTION agencies_require_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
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
