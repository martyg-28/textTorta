-- A verified address is never replaced by an unverified one. Until now every sign-in wrote whatever the
-- identity provider asserted, so a person (or a provider setting) that presented a different, unverified
-- address silently replaced the verified one on the user row, and with it the address the invite check
-- compares against. Now, when the stored address is verified and the provider asserts an unverified one
-- (the same address, no longer verified, or a different one), the row is left exactly as it is: the last
-- verified address stays, and the unverified candidate is recorded nowhere. Every other combination is
-- written as before (unverified -> anything, verified -> verified), the provider remaining the authority.
-- Migrations 0001-0008 are applied and unchanged; the function is replaced here.

CREATE OR REPLACE FUNCTION system_upsert_user(p_auth_subject text, p_email text, p_email_verified boolean)
RETURNS TABLE (o_user_id uuid, o_email text, o_email_verified boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_email text;
BEGIN
  IF p_auth_subject IS NULL OR btrim(p_auth_subject) = '' OR p_email_verified IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_email := public.normalize_email(p_email);
  RETURN QUERY
    INSERT INTO public.users AS u (auth_subject, email, email_verified)
    VALUES (p_auth_subject, v_email, p_email_verified)
    ON CONFLICT (auth_subject) DO UPDATE
      SET email = EXCLUDED.email, email_verified = EXCLUDED.email_verified
      WHERE NOT (u.email_verified AND NOT EXCLUDED.email_verified)
    RETURNING u.id, u.email, u.email_verified;
  IF NOT FOUND THEN
    -- The update was skipped (see above): answer with the row as it is.
    RETURN QUERY
      SELECT u.id, u.email, u.email_verified FROM public.users u WHERE u.auth_subject = p_auth_subject;
  END IF;
END
$$;

-- The team page and the members API show whether an address is verified.
GRANT SELECT (email_verified) ON users TO tt_app;
