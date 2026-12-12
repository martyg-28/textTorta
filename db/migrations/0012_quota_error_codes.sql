-- The three quotas used to share one error, quota_exceeded, so the API could not tell people which limit they
-- hit or when to try again. Each now has its own code (invite_pending_quota, invite_rate_quota,
-- agency_quota), all reported as HTTP 429. The hourly one also carries, in the error DETAIL, the number of
-- seconds until the oldest counted invite leaves the one-hour window, which the application sends as
-- Retry-After. The limits themselves (internal_quota) are unchanged.
-- Migrations 0001-0011 are applied and unchanged; the two functions are replaced here (grants are kept).

CREATE OR REPLACE FUNCTION app_invite_member(p_email text, p_role text, p_token_hash bytea, p_ttl_days integer)
RETURNS TABLE (o_invite_id uuid, o_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_actor_role text;
  v_email text;
  v_id uuid;
  v_expires timestamptz;
  v_count integer;
  v_retry integer;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  IF p_role IS NULL OR p_role NOT IN ('owner', 'admin', 'agent')
     OR p_token_hash IS NULL OR octet_length(p_token_hash) <> 32
     OR p_ttl_days IS NULL OR p_ttl_days NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_email := public.normalize_email(p_email);
  v_actor_role := public.internal_authorize_manager(v_agency, v_actor);
  IF p_role = 'owner' AND v_actor_role <> 'owner' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;

  -- Per-actor hourly limit. The actor's user row is locked first (after the agency lock, always in that
  -- order) so two requests of one person in different agencies cannot both pass the count. FOR NO KEY UPDATE
  -- does not block the foreign-key checks other inserts make on the row. Revoked and replaced invites still
  -- count: the limit is on creating them.
  PERFORM 1 FROM public.users u WHERE u.id = v_actor FOR NO KEY UPDATE;
  SELECT count(*) INTO v_count FROM public.invites i
   WHERE i.invited_by = v_actor AND i.created_at > now() - interval '1 hour';
  IF v_count >= public.internal_quota('invites_per_actor_per_hour') THEN
    -- Seconds until enough counted invites have left the window for a new one to fit: with the count at
    -- the limit that is the oldest counted invite. Carried in DETAIL; the application sends Retry-After.
    SELECT ceil(extract(epoch FROM (i.created_at + interval '1 hour' - now())))::integer INTO v_retry
      FROM public.invites i
     WHERE i.invited_by = v_actor AND i.created_at > now() - interval '1 hour'
     ORDER BY i.created_at, i.id
     OFFSET v_count - public.internal_quota('invites_per_actor_per_hour') LIMIT 1;
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_rate_quota',
      DETAIL = greatest(coalesce(v_retry, 1), 1)::text;
  END IF;

  UPDATE public.invites i SET revoked_at = now()
   WHERE i.agency_id = v_agency AND i.email = v_email
     AND i.accepted_at IS NULL AND i.revoked_at IS NULL
     AND (v_actor_role = 'owner' OR i.role <> 'owner');

  -- Pending-invite limit, counted after the same-address replacement above so that replacing an invite
  -- when the agency is at the limit does not need a free slot. The agency lock is held, so the count cannot
  -- change under us.
  SELECT count(*) INTO v_count FROM public.invites i
   WHERE i.agency_id = v_agency AND i.accepted_at IS NULL AND i.revoked_at IS NULL
     AND i.expires_at > now();
  IF v_count >= public.internal_quota('pending_invites_per_agency') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invite_pending_quota';
  END IF;

  BEGIN
    INSERT INTO public.invites (agency_id, email, role, token_hash, expires_at, invited_by)
      VALUES (v_agency, v_email, p_role, p_token_hash, now() + make_interval(days => p_ttl_days), v_actor)
      RETURNING id, expires_at INTO v_id, v_expires;
  EXCEPTION WHEN unique_violation THEN
    -- Only token_hash can collide: a token is 32 random bytes, so this is a caller reusing a token.
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'token_taken';
  END;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'invite.created', jsonb_build_object('invite_id', v_id, 'role', p_role));
  RETURN QUERY SELECT v_id, v_expires;
END
$$;

CREATE OR REPLACE FUNCTION system_create_agency(p_user_id uuid, p_name text, p_slug text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  new_agency_id uuid;
  v_name text;
  v_count integer;
BEGIN
  IF p_user_id IS NULL OR p_name IS NULL OR p_slug IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_name := public.normalize_name(p_name);
  IF char_length(v_name) NOT BETWEEN 1 AND 200 OR NOT public.name_has_visible_char(v_name)
     OR p_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  -- Lock the user row: concurrent creations by one person are counted one at a time.
  PERFORM 1 FROM public.users u WHERE u.id = p_user_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  SELECT count(*) INTO v_count FROM public.agencies a WHERE a.created_by = p_user_id;
  IF v_count >= public.internal_quota('agencies_per_user') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'agency_quota';
  END IF;
  BEGIN
    INSERT INTO public.agencies (name, slug, created_by) VALUES (v_name, p_slug, p_user_id)
      RETURNING id INTO new_agency_id;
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
