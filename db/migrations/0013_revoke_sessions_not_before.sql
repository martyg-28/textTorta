-- Sign-out cut-off on one clock (audit SEC-03). The cut-off was the database clock (clock_timestamp()) and the
-- issue time of a session was the web server's clock, so a web server whose clock ran ahead issued sessions that
-- were "issued after" a sign-out that happened right after. Now both come from the database: the sign-in route
-- reads the database time for the issue time, and the revocation takes the later of the database time and the
-- issue time of the session being ended, so no cookie that sealed a later time can survive its own sign-out.
-- The old one-argument call keeps working (the new parameter has a default).
DROP FUNCTION system_revoke_sessions(uuid);
CREATE FUNCTION system_revoke_sessions(p_user_id uuid, p_session_issued_at_ms double precision DEFAULT NULL)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH u AS (
    UPDATE public.users
       SET sessions_valid_after = greatest(
             sessions_valid_after,
             clock_timestamp(),
             CASE WHEN p_session_issued_at_ms IS NULL OR p_session_issued_at_ms <> p_session_issued_at_ms
                  THEN '-infinity'::timestamptz
                  ELSE to_timestamp(p_session_issued_at_ms / 1000.0) END)
     WHERE id = p_user_id RETURNING 1
  ) SELECT exists (SELECT 1 FROM u)
$$;
REVOKE ALL ON FUNCTION system_revoke_sessions(uuid, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_revoke_sessions(uuid, double precision) TO tt_system;
