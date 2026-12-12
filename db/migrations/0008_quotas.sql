-- Abuse limits, enforced where the rows are created so no caller can skip them:
--   * at most 50 pending invites per agency;
--   * at most 20 invites created per acting user in any rolling hour (across all their agencies);
--   * at most 5 agencies created per user.
-- The three numbers live in internal_quota() and nowhere else (the tests read them from it). A limit that is
-- hit raises SQLSTATE TT001 with the message quota_exceeded, which the application reports as HTTP 429.
-- Migrations 0001-0007 are applied and unchanged; the two functions are replaced here.

CREATE FUNCTION internal_quota(p_name text) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE p_name
    WHEN 'pending_invites_per_agency' THEN 50
    WHEN 'invites_per_actor_per_hour' THEN 20
    WHEN 'agencies_per_user' THEN 5
  END
$$;
REVOKE ALL ON FUNCTION internal_quota(text) FROM PUBLIC;

-- Who created an agency, so the per-user cap counts exactly that (ownership can be transferred or given up,
-- so owner memberships say nothing about it). Existing agencies are attributed from their audit row.
ALTER TABLE agencies ADD COLUMN created_by uuid REFERENCES users (id);
UPDATE agencies a SET created_by = (
  SELECT al.actor_user_id FROM audit_log al
   WHERE al.agency_id = a.id AND al.action = 'agency.created'
   ORDER BY al.id LIMIT 1
);
CREATE INDEX agencies_created_by_idx ON agencies (created_by);
-- agencies is readable column by column (0003): the new column stays unreadable to tt_app on purpose.

CREATE INDEX invites_invited_by_created_idx ON invites (invited_by, created_at);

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
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'quota_exceeded';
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
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'quota_exceeded';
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
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'quota_exceeded';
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
