-- Sign-out that kills a cookie whose issue time is ahead of the database clock, with a bounded cut-off (review of
-- 0015). 0015 made the cut-off exactly the database clock, so a validly sealed cookie issued "in the future" of the
-- database (the database clock stepped back, a failover to a node with a slower clock, a legacy cookie) survived its
-- own sign-out. Now:
--   * the cut-off is greatest(old cut-off, database clock, least(presented issue time, database clock + 10 minutes)).
--     A presented value that is NULL, NaN, infinite, negative, zero or beyond the year 2096 is treated as absent, so
--     a hostile value can neither raise an error nor push the cut-off more than 10 minutes ahead of the database.
--   * new sessions take their issue time from system_session_issue_time_ms(user): the database clock, or one
--     millisecond past the user's cut-off when that is later. A sign-in straight after a sign-out is therefore
--     never behind the cut-off, even when the cut-off is ahead of the clock.
-- The web app accepts an issue time up to 10 minutes ahead of its own clock (SESSION_ISSUE_SKEW_SECONDS), which
-- covers a cut-off at most 10 minutes ahead of the database.
CREATE OR REPLACE FUNCTION system_revoke_sessions(p_user_id uuid, p_session_issued_at_ms double precision DEFAULT NULL)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH u AS (
    UPDATE public.users
       SET sessions_valid_after = greatest(
             sessions_valid_after,
             clock_timestamp(),
             CASE WHEN p_session_issued_at_ms IS NOT NULL
                       AND p_session_issued_at_ms > 0
                       AND p_session_issued_at_ms < 4e12
                  THEN least(to_timestamp(p_session_issued_at_ms / 1000.0), clock_timestamp() + interval '10 minutes')
                  ELSE '-infinity'::timestamptz END)
     WHERE id = p_user_id RETURNING 1
  ) SELECT exists (SELECT 1 FROM u)
$$;

CREATE FUNCTION system_session_issue_time_ms(p_user_id uuid)
RETURNS double precision
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT floor(extract(epoch FROM greatest(clock_timestamp(), coalesce(
           (SELECT u.sessions_valid_after FROM public.users u WHERE u.id = p_user_id), '-infinity'::timestamptz)))
         * 1000)::double precision + 1
$$;
REVOKE ALL ON FUNCTION system_session_issue_time_ms(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_session_issue_time_ms(uuid) TO tt_system;
