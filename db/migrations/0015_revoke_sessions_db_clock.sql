-- Sign-out cut-off that can never be in the future (review of 0013). 0013 took the later of the database clock
-- and the issue time sealed in the session being ended. Sessions are now issued on the database clock too, so a
-- presented issue time is never later than the database clock, and the extra term could only do harm: a
-- cookie sealed by a web server whose clock ran ahead would push the cut-off into the future, and the person's
-- next sign-in (issued "before" that cut-off) would be revoked at once. The cut-off is now exactly the
-- database clock (and never moves backwards); the second parameter is kept, and ignored, so every caller keeps
-- working. The previous application version, which calls the same function, is unaffected.
CREATE OR REPLACE FUNCTION system_revoke_sessions(p_user_id uuid, p_session_issued_at_ms double precision DEFAULT NULL)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH u AS (
    UPDATE public.users
       SET sessions_valid_after = greatest(sessions_valid_after, clock_timestamp())
     WHERE id = p_user_id RETURNING 1
  ) SELECT exists (SELECT 1 FROM u)
$$;
