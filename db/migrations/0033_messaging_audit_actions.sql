-- The audit action prefixes that only database functions may write now include contacts' (0018) and
-- messaging's (0031), so a member cannot forge those rows through app_audit_append. Replaces the function
-- of 0018.
CREATE OR REPLACE FUNCTION app_audit_append(p_action text, p_detail jsonb DEFAULT '{}'::jsonb) RETURNS void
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
  IF p_action ~ '^(member|invite|agency|system|auth|contact|conversation|suppression|number|messaging)\.' THEN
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
