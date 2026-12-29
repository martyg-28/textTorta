-- A subject identifies a person only together with the issuer that assigned it: two providers (or two tenants of
-- one) may hand out the same `sub`. Users are now keyed by (auth_issuer, auth_subject).
--
-- Rows stored before this migration take the configured issuer, which the migration runner passes in
-- texttorta.auth_issuer (from AUTH_ISSUER). Without it they keep a NULL issuer: no sign-in ever matches a NULL,
-- so nobody is let into them, and the same person signing in gets a new user.
ALTER TABLE users ADD COLUMN auth_issuer text CHECK (auth_issuer <> '');
UPDATE users SET auth_issuer = nullif(current_setting('texttorta.auth_issuer', true), '');
ALTER TABLE users DROP CONSTRAINT users_auth_subject_key;
ALTER TABLE users ADD CONSTRAINT users_auth_issuer_subject_key UNIQUE (auth_issuer, auth_subject);

-- The three-argument function looks a user up by subject alone, so it is removed, not kept beside the new one.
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
