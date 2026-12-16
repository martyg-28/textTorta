-- Double-submitting "create agency" without a chosen address made two agencies (audit P2-007). The web app
-- gives an agency whose caller chose no address a fresh random one, so nothing tied two identical submits
-- together. system_create_agency takes an optional window: when it is above zero and the same user created an
-- agency with the same normalised name less than that many seconds ago, that agency is returned instead of a new
-- one. The check runs after the user row is locked, so two concurrent submits are serialised and the second sees
-- the first's agency. A caller that chose an address passes 0 (no window): its address is already unique.
-- The old three-argument call keeps working (the new parameter has a default).
DROP FUNCTION system_create_agency(uuid, text, text);
CREATE FUNCTION system_create_agency(p_user_id uuid, p_name text, p_slug text, p_dedupe_seconds integer DEFAULT 0)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  new_agency_id uuid;
  v_name text;
  v_count integer;
BEGIN
  IF p_user_id IS NULL OR p_name IS NULL OR p_slug IS NULL OR p_dedupe_seconds IS NULL
     OR p_dedupe_seconds NOT BETWEEN 0 AND 60 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_name := public.normalize_name(p_name);
  IF char_length(v_name) NOT BETWEEN 1 AND 200 OR NOT public.name_has_visible_char(v_name)
     OR p_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  -- Lock the user row: concurrent creations by one person are counted (and de-duplicated) one at a time.
  PERFORM 1 FROM public.users u WHERE u.id = p_user_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  IF p_dedupe_seconds > 0 THEN
    SELECT a.id INTO new_agency_id FROM public.agencies a
     WHERE a.created_by = p_user_id AND a.name = v_name
       AND a.created_at > clock_timestamp() - make_interval(secs => p_dedupe_seconds)
     ORDER BY a.created_at DESC LIMIT 1;
    IF FOUND THEN
      RETURN new_agency_id;
    END IF;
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
REVOKE ALL ON FUNCTION system_create_agency(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_create_agency(uuid, text, text, integer) TO tt_system;
