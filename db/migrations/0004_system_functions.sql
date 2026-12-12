-- Cross-tenant operations for tt_system. tt_system has no table privileges; it can only EXECUTE these
-- SECURITY DEFINER functions (owned by the migration role, fixed search_path, PUBLIC revoked).
-- Domain failures raise SQLSTATE TT001 with a stable machine-readable message.

-- The identity provider is the only authority on an address: the email and its verified flag are always
-- written together, exactly as asserted by the provider (an unverified address replaces a verified one).
CREATE FUNCTION system_upsert_user(p_auth_subject text, p_email text, p_email_verified boolean)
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
    RETURNING u.id, u.email, u.email_verified;
END
$$;

CREATE FUNCTION system_list_memberships(p_user_id uuid)
RETURNS TABLE (o_agency_id uuid, o_agency_name text, o_role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.name, m.role
  FROM public.memberships m
  JOIN public.agencies a ON a.id = m.agency_id
  WHERE m.user_id = p_user_id AND m.status = 'active'
  ORDER BY a.name, a.id
$$;

CREATE FUNCTION system_create_agency(p_user_id uuid, p_name text, p_slug text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  new_agency_id uuid;
  v_name text;
BEGIN
  IF p_user_id IS NULL OR p_name IS NULL OR p_slug IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_name := public.normalize_name(p_name);
  IF char_length(v_name) NOT BETWEEN 1 AND 200 OR p_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  BEGIN
    INSERT INTO public.agencies (name, slug) VALUES (v_name, p_slug) RETURNING id INTO new_agency_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'slug_taken';
  END;
  INSERT INTO public.memberships (agency_id, user_id, role, status)
    VALUES (new_agency_id, p_user_id, 'owner', 'active');
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (new_agency_id, p_user_id, 'agency.created', jsonb_build_object('slug', p_slug));
  RETURN new_agency_id;
END
$$;

CREATE FUNCTION system_lookup_invite(p_token_hash bytea)
RETURNS TABLE (
  o_invite_id uuid, o_agency_id uuid, o_agency_name text, o_email text, o_role text,
  o_expires_at timestamptz, o_status text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT i.id, i.agency_id, a.name, i.email, i.role, i.expires_at,
         CASE
           WHEN i.accepted_at IS NOT NULL THEN 'accepted'
           WHEN i.revoked_at IS NOT NULL THEN 'revoked'
           WHEN i.expires_at <= now() THEN 'expired'
           ELSE 'pending'
         END
  FROM public.invites i
  JOIN public.agencies a ON a.id = i.agency_id
  WHERE i.token_hash = p_token_hash
$$;

CREATE FUNCTION system_accept_invite(p_token_hash bytea, p_user_id uuid)
RETURNS TABLE (o_agency_id uuid, o_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  inv public.invites%ROWTYPE;
  v_agency_id uuid;
  user_email text;
  user_verified boolean;
BEGIN
  -- Lock order is always agency first, then invite, the same as the app_* functions, so an accept and
  -- an admin revoking the same invite cannot deadlock. Locking the agency also makes concurrent accepts
  -- of one token strictly sequential: the second one finds it already accepted.
  SELECT i.agency_id INTO v_agency_id FROM public.invites i WHERE i.token_hash = p_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_not_found';
  END IF;
  PERFORM public.internal_lock_agency(v_agency_id);
  SELECT * INTO inv FROM public.invites WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_not_found';
  END IF;
  IF inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_already_accepted';
  END IF;
  IF inv.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_revoked';
  END IF;
  IF inv.expires_at <= now() THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_expired';
  END IF;
  SELECT u.email, u.email_verified INTO user_email, user_verified
    FROM public.users u WHERE u.id = p_user_id;
  IF NOT FOUND OR user_email <> inv.email THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_email_mismatch';
  END IF;
  -- The invite proves nothing unless the identity provider vouched for the address it was sent to.
  IF NOT user_verified THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'email_not_verified';
  END IF;

  INSERT INTO public.memberships AS m (agency_id, user_id, role, status)
    VALUES (inv.agency_id, p_user_id, inv.role, 'active')
    ON CONFLICT (agency_id, user_id) DO UPDATE
      SET role = EXCLUDED.role, status = 'active', updated_at = now()
      WHERE m.status = 'removed';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'already_member';
  END IF;

  UPDATE public.invites SET accepted_at = now() WHERE id = inv.id;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (inv.agency_id, p_user_id, 'invite.accepted',
            jsonb_build_object('invite_id', inv.id, 'role', inv.role));
  RETURN QUERY SELECT inv.agency_id, inv.role;
END
$$;

REVOKE ALL ON FUNCTION system_upsert_user(text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_list_memberships(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_create_agency(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_lookup_invite(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_accept_invite(bytea, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_upsert_user(text, text, boolean) TO tt_system;
GRANT EXECUTE ON FUNCTION system_list_memberships(uuid) TO tt_system;
GRANT EXECUTE ON FUNCTION system_create_agency(uuid, text, text) TO tt_system;
GRANT EXECUTE ON FUNCTION system_lookup_invite(bytea) TO tt_system;
GRANT EXECUTE ON FUNCTION system_accept_invite(bytea, uuid) TO tt_system;
