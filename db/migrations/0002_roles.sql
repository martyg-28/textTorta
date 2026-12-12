-- Runtime database roles. They are cluster-wide, so this migration must be idempotent and safe when
-- several databases on one cluster are migrated at the same time. Both are NOLOGIN group roles with
-- NOBYPASSRLS; login roles are provisioned separately (`npm run db:provision-logins`) and made members.
--
-- Roles are created in a fixed order (tt_app, then tt_system) so that two concurrent migrations
-- cannot deadlock on each other's uncommitted role rows; the loser of the race waits for the winner
-- to commit, gets a unique_violation, and carries on.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['tt_app', 'tt_system'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      BEGIN
        EXECUTE format(
          'CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION',
          role_name
        );
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL;
      END;
    END IF;
    -- A pre-existing role with unsafe attributes must never be adopted silently.
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles
      WHERE rolname = role_name
        AND (rolsuper OR rolbypassrls OR rolcanlogin OR rolcreatedb OR rolcreaterole OR rolreplication)
    ) THEN
      RAISE EXCEPTION 'role % exists with unsafe attributes (must be NOLOGIN NOSUPERUSER NOBYPASSRLS)', role_name;
    END IF;
  END LOOP;
END
$$;

-- Database hardening. By default every role may create temporary tables (and so a temporary schema that
-- shadows objects on the search path) and, on PostgreSQL before 15, create objects in schema public.
-- Runtime roles get neither. The migration role (the database owner) keeps both.
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
