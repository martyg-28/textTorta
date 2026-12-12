-- Sign-out revocation. A session cookie is a sealed, self-contained value, so signing out by deleting the
-- cookie only protects the browser that did it. users.sessions_valid_after is the cut-off: a session issued at
-- or before it is refused on every device. The default of -infinity means "no cut-off".
ALTER TABLE users ADD COLUMN sessions_valid_after timestamptz NOT NULL DEFAULT '-infinity';

-- Milliseconds since the epoch (float8 so that -infinity survives) is what the application compares with the
-- session's issue time.
DROP FUNCTION system_get_user(uuid);
CREATE FUNCTION system_get_user(p_user_id uuid)
RETURNS TABLE (o_user_id uuid, o_email text, o_email_verified boolean, o_sessions_valid_after_ms double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT u.id, u.email, u.email_verified, extract(epoch FROM u.sessions_valid_after)::double precision * 1000
  FROM public.users u WHERE u.id = p_user_id
$$;
REVOKE ALL ON FUNCTION system_get_user(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_get_user(uuid) TO tt_system;

-- Revoke every session of a user issued before now. Only ever moves the cut-off forward. Returns whether the
-- user exists.
CREATE FUNCTION system_revoke_sessions(p_user_id uuid)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH u AS (
    UPDATE public.users SET sessions_valid_after = greatest(sessions_valid_after, clock_timestamp())
    WHERE id = p_user_id RETURNING 1
  ) SELECT exists (SELECT 1 FROM u)
$$;
REVOKE ALL ON FUNCTION system_revoke_sessions(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_revoke_sessions(uuid) TO tt_system;
