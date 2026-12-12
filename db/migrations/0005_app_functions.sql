-- Tenant-scoped writes for tt_app. tt_app has no INSERT or UPDATE privilege on the tenancy tables (see
-- 0003); everything it may change goes through these SECURITY DEFINER functions, which are owned by the
-- migration role and therefore bypass row-level security, so each of them re-derives and checks everything
-- itself:
--   * agency and acting user come from the transaction-local settings app.agency_id and app.user_id that
--     withTenant() sets, never from arguments, so a caller cannot name another agency or another actor;
--   * the actor must be an ACTIVE member of that agency, re-read after the agency row is locked, so a
--     member who was demoted or removed concurrently cannot finish the operation;
--   * the role rules are enforced here (owner/admin only; admins cannot create owner invites, promote to
--     owner, touch an owner or change their own role), with the TypeScript RBAC check in front as the
--     first line of defence;
--   * each function writes its own audit row attributed to the derived actor.
-- Residual risk: the settings are plain session variables set by trusted server code. Code that can run
-- arbitrary SQL as tt_app can also call set_config; the application must never expose raw SQL to users.
-- Domain failures raise SQLSTATE TT001 (TT002 for last_owner, from the trigger) with a stable message.

-- Internal helpers: executable by nobody but the owner, called only from the functions below. ----------

CREATE FUNCTION internal_actor_context(OUT o_agency_id uuid, OUT o_user_id uuid)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  BEGIN
    o_agency_id := nullif(current_setting('app.agency_id', true), '')::uuid;
    o_user_id := nullif(current_setting('app.user_id', true), '')::uuid;
    -- The explicit no-actor variant (app.actor_kind = 'system') may read but never write.
    IF current_setting('app.actor_kind', true) = 'system' THEN
      o_user_id := NULL;
    END IF;
  EXCEPTION WHEN invalid_text_representation THEN
    o_agency_id := NULL;
  END;
  IF o_agency_id IS NULL OR o_user_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
END
$$;

-- The user's role if (and only if) the membership is active; the row is share-locked so a concurrent
-- removal or demotion waits for this transaction (and under REPEATABLE READ fails instead of being missed).
CREATE FUNCTION internal_actor_role(p_agency_id uuid, p_user_id uuid) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_role text;
BEGIN
  SELECT m.role INTO v_role FROM public.memberships m
   WHERE m.agency_id = p_agency_id AND m.user_id = p_user_id AND m.status = 'active'
   FOR SHARE;
  RETURN v_role;
END
$$;

-- Weak form for operations that do not change membership (audit append): waits for any membership or
-- invite change in progress in this agency and keeps the same lock order (agency first, then member
-- rows) as the strong form, so the two cannot deadlock. FOR SHARE conflicts with the exclusive form
-- (FOR NO KEY UPDATE) but, like it, not with the FOR KEY SHARE that foreign-key inserts take. (FOR KEY
-- SHARE would no longer wait for the exclusive form, so it cannot be used here.)
CREATE FUNCTION internal_lock_agency_shared(p_agency_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.agencies a WHERE a.id = p_agency_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
END
$$;

-- Lock the agency (serialising every membership and invite change in it), then require the actor to be an
-- active owner or admin of it. Returns the actor's role.
CREATE FUNCTION internal_authorize_manager(p_agency_id uuid, p_actor_id uuid) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_role text;
BEGIN
  PERFORM public.internal_lock_agency(p_agency_id);
  v_role := public.internal_actor_role(p_agency_id, p_actor_id);
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  RETURN v_role;
END
$$;

-- Invites ------------------------------------------------------------------------------------------

-- Create an invite for p_email, valid for p_ttl_days. Pending invites for the same address are revoked
-- only if the actor could have issued them (an admin cannot replace an owner invite).
CREATE FUNCTION app_invite_member(p_email text, p_role text, p_token_hash bytea, p_ttl_days integer)
RETURNS TABLE (o_invite_id uuid, o_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_actor_role text;
  v_email text;
  v_id uuid;
  v_expires timestamptz;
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

  UPDATE public.invites i SET revoked_at = now()
   WHERE i.agency_id = v_agency AND i.email = v_email
     AND i.accepted_at IS NULL AND i.revoked_at IS NULL
     AND (v_actor_role = 'owner' OR i.role <> 'owner');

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

-- Revoke a pending invite of the current agency. Returns false when there is no such pending invite.
-- Only an owner may revoke an owner invite.
CREATE FUNCTION app_revoke_invite(p_invite_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_actor_role text;
  v_invite public.invites%ROWTYPE;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  IF p_invite_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_actor_role := public.internal_authorize_manager(v_agency, v_actor);
  SELECT * INTO v_invite FROM public.invites i
   WHERE i.id = p_invite_id AND i.agency_id = v_agency FOR UPDATE;
  IF NOT FOUND OR v_invite.accepted_at IS NOT NULL OR v_invite.revoked_at IS NOT NULL THEN
    RETURN false;
  END IF;
  IF v_invite.role = 'owner' AND v_actor_role <> 'owner' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  UPDATE public.invites SET revoked_at = now() WHERE id = v_invite.id;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'invite.revoked',
            jsonb_build_object('invite_id', v_invite.id, 'role', v_invite.role));
  RETURN true;
END
$$;

-- Memberships --------------------------------------------------------------------------------------

CREATE FUNCTION app_change_member_role(p_target_user_id uuid, p_role text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_actor_role text;
  v_target_role text;
  v_target_status text;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  IF p_target_user_id IS NULL OR p_role IS NULL OR p_role NOT IN ('owner', 'admin', 'agent') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_actor_role := public.internal_authorize_manager(v_agency, v_actor);
  IF p_target_user_id = v_actor THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  SELECT m.role, m.status INTO v_target_role, v_target_status FROM public.memberships m
   WHERE m.agency_id = v_agency AND m.user_id = p_target_user_id FOR UPDATE;
  IF NOT FOUND OR v_target_status <> 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  -- Granting or taking away ownership is an ownership transfer: owners only.
  IF v_actor_role <> 'owner' AND (v_target_role = 'owner' OR p_role = 'owner') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  IF v_target_role = p_role THEN
    RETURN;
  END IF;
  UPDATE public.memberships SET role = p_role, updated_at = now()
   WHERE agency_id = v_agency AND user_id = p_target_user_id;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'member.role_changed',
            jsonb_build_object('user_id', p_target_user_id, 'from', v_target_role, 'to', p_role));
END
$$;

CREATE FUNCTION app_remove_member(p_target_user_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_actor_role text;
  v_target_role text;
  v_target_status text;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  IF p_target_user_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_actor_role := public.internal_authorize_manager(v_agency, v_actor);
  SELECT m.role, m.status INTO v_target_role, v_target_status FROM public.memberships m
   WHERE m.agency_id = v_agency AND m.user_id = p_target_user_id FOR UPDATE;
  IF NOT FOUND OR v_target_status <> 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  IF v_actor_role <> 'owner' AND v_target_role = 'owner' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  UPDATE public.memberships SET status = 'removed', updated_at = now()
   WHERE agency_id = v_agency AND user_id = p_target_user_id;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'member.removed',
            jsonb_build_object('user_id', p_target_user_id, 'role', v_target_role));
END
$$;

-- Agency ---------------------------------------------------------------------------------------------

CREATE FUNCTION app_rename_agency(p_name text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_name text;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  v_name := public.normalize_name(p_name);
  IF v_name IS NULL OR char_length(v_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  PERFORM public.internal_authorize_manager(v_agency, v_actor);
  UPDATE public.agencies SET name = v_name WHERE id = v_agency;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'agency.renamed', '{}'::jsonb);
END
$$;

-- Audit -----------------------------------------------------------------------------------------------

-- Append an audit row for the current agency, attributed to the current user, who must be an active
-- member (any role). The prefixes used by the functions above are reserved: a member cannot forge the
-- audit trail of role changes, invites or agency events.
CREATE FUNCTION app_audit_append(p_action text, p_detail jsonb DEFAULT '{}'::jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  IF p_action IS NULL OR char_length(p_action) > 100
     OR p_action !~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$'
     OR p_detail IS NULL OR jsonb_typeof(p_detail) <> 'object' OR octet_length(p_detail::text) > 8192 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  IF p_action ~ '^(member|invite|agency|system|auth)\.' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'reserved_audit_action';
  END IF;
  PERFORM public.internal_lock_agency_shared(v_agency);
  IF public.internal_actor_role(v_agency, v_actor) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, p_action, p_detail);
END
$$;

-- Privileges ------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION internal_actor_context() FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_lock_agency_shared(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_actor_role(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_authorize_manager(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_invite_member(text, text, bytea, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_revoke_invite(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_change_member_role(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_remove_member(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rename_agency(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_audit_append(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_invite_member(text, text, bytea, integer) TO tt_app;
GRANT EXECUTE ON FUNCTION app_revoke_invite(uuid) TO tt_app;
GRANT EXECUTE ON FUNCTION app_change_member_role(uuid, text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_remove_member(uuid) TO tt_app;
GRANT EXECUTE ON FUNCTION app_rename_agency(text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_audit_append(text, jsonb) TO tt_app;
