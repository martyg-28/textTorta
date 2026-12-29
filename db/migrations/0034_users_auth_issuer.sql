-- A subject identifies a person only together with the issuer that assigned it: two providers (or two tenants of
-- one) may hand out the same `sub`. Users are now keyed by (auth_issuer, auth_subject).
--
-- Rows stored before this migration take the configured issuer, which the migration runner passes in
-- texttorta.auth_issuer (from AUTH_ISSUER). A row without an issuer could never be signed into again, so when
-- there are users and no issuer, the migration fails (and changes nothing) until AUTH_ISSUER is set.
DO $$
BEGIN
  IF nullif(btrim(current_setting('texttorta.auth_issuer', true)), '') IS NULL
     AND EXISTS (SELECT 1 FROM public.users) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT034',
      MESSAGE = 'AUTH_ISSUER is not set: it is needed to bind the existing users to their issuer';
  END IF;
END
$$;

ALTER TABLE users ADD COLUMN auth_issuer text CHECK (auth_issuer <> '');
UPDATE users SET auth_issuer = nullif(btrim(current_setting('texttorta.auth_issuer', true)), '');
ALTER TABLE users DROP CONSTRAINT users_auth_subject_key;
ALTER TABLE users ADD CONSTRAINT users_auth_issuer_subject_key UNIQUE (auth_issuer, auth_subject);

-- The three-argument function looks a user up by subject alone, so it is removed (see the shim at the end).
DROP FUNCTION system_upsert_user(text, text, boolean);

CREATE FUNCTION system_upsert_user(
  p_auth_issuer text, p_auth_subject text, p_email text, p_email_verified boolean
)
RETURNS TABLE (o_user_id uuid, o_email text, o_email_verified boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_email text;
BEGIN
  IF p_auth_issuer IS NULL OR btrim(p_auth_issuer) = ''
     OR p_auth_subject IS NULL OR btrim(p_auth_subject) = '' OR p_email_verified IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_email := public.normalize_email(p_email);
  -- As in 0009: a verified address is never replaced by an unverified one.
  RETURN QUERY
    INSERT INTO public.users AS u (auth_issuer, auth_subject, email, email_verified)
    VALUES (p_auth_issuer, p_auth_subject, v_email, p_email_verified)
    ON CONFLICT (auth_issuer, auth_subject) DO UPDATE
      SET email = EXCLUDED.email, email_verified = EXCLUDED.email_verified
      WHERE NOT (u.email_verified AND NOT EXCLUDED.email_verified)
    RETURNING u.id, u.email, u.email_verified;
  IF NOT FOUND THEN
    RETURN QUERY
      SELECT u.id, u.email, u.email_verified FROM public.users u
       WHERE u.auth_issuer = p_auth_issuer AND u.auth_subject = p_auth_subject;
  END IF;
END
$$;

REVOKE ALL ON FUNCTION system_upsert_user(text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_upsert_user(text, text, text, boolean) TO tt_system;

-- For one release only: during a deploy the previous release still calls the three-argument function. It means
-- the issuer configured when this migration ran, which is fixed in its body. Without an issuer there were no
-- users and there is no previous release to serve, so it is not created. A later migration drops it.
DO $shim$
DECLARE
  v_issuer text := nullif(btrim(current_setting('texttorta.auth_issuer', true)), '');
BEGIN
  IF v_issuer IS NULL THEN
    RETURN;
  END IF;
  EXECUTE format(
    $create$
    CREATE FUNCTION system_upsert_user(p_auth_subject text, p_email text, p_email_verified boolean)
    RETURNS TABLE (o_user_id uuid, o_email text, o_email_verified boolean)
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS %L
    $create$,
    format(
      'SELECT * FROM public.system_upsert_user(%L, p_auth_subject, p_email, p_email_verified)',
      v_issuer
    )
  );
  REVOKE ALL ON FUNCTION system_upsert_user(text, text, boolean) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION system_upsert_user(text, text, boolean) TO tt_system;
END
$shim$;
