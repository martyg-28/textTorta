-- Contact writes for tt_app. tt_app has no INSERT, UPDATE or DELETE privilege on contacts (0015); these
-- SECURITY DEFINER functions are the only write path, written like the app_* functions of 0005:
--   * the agency and the acting user come from app.agency_id and app.user_id, never from arguments;
--   * the actor must be an ACTIVE owner or admin of that agency, re-read under a share lock on the agency
--     and on the membership row after the agency is locked, so a member demoted or removed concurrently
--     cannot finish; an agent is refused here whatever the application layer did (forbidden);
--   * input is validated and normalised here too (the application normalises first, this is the backstop):
--     invalid_phone, invalid_region, invalid_email, email_not_ascii, invalid_input;
--   * a duplicate live number in the agency is contact_exists, raised fresh so it carries nothing from the
--     unique violation (no key, no value). The unique index is per agency, so another agency holding the
--     same number changes nothing: the outcome and the error are identical whether or not it does;
--   * each function writes its own audit row, with ids and field names only, never a phone number or email.
-- The agency is locked FOR SHARE, not FOR NO KEY UPDATE: contact writes never serialise against each other
-- (an import is many of them) but they wait for, and are ordered with, membership changes.
-- The source of a contact is an argument of app_contact_create, from a fixed list, chosen by the calling code.
-- There are no import functions yet.

-- The caller must be an active owner or admin; returns the role.
CREATE FUNCTION internal_authorize_contact_writer(p_agency_id uuid, p_actor_id uuid) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_role text;
BEGIN
  PERFORM public.internal_lock_agency_shared(p_agency_id);
  v_role := public.internal_actor_role(p_agency_id, p_actor_id);
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  RETURN v_role;
END
$$;

-- An optional email: absent or blank is NULL, anything else must be a valid normalised address.
CREATE FUNCTION internal_contact_email(p_email text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_email IS NULL OR btrim(p_email, E' \t\r\n') = '' THEN
    RETURN NULL;
  END IF;
  IF public.contact_text_has_hidden(p_email) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_email';
  END IF;
  RETURN public.normalize_email(p_email);
END
$$;

-- An optional two-letter US region: absent or blank is NULL, otherwise upper-cased and checked.
CREATE FUNCTION internal_contact_region(p_region text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v text;
BEGIN
  IF p_region IS NULL OR btrim(p_region) = '' THEN
    RETURN NULL;
  END IF;
  v := translate(btrim(p_region), 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  IF NOT public.is_us_region(v) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_region';
  END IF;
  RETURN v;
END
$$;

CREATE FUNCTION internal_contact_phone(p_phone text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF public.contact_phone_rejection(p_phone) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_phone';
  END IF;
  RETURN p_phone;
END
$$;

-- Where a contact may come from: the values of the table CHECK. The CALLER decides it (the HTTP create always
-- passes 'manual'; the import and promotion functions of later migrations will pass theirs), the database
-- only refuses a value outside the list. A person cannot choose it through the API: no request field maps to it.
CREATE FUNCTION internal_contact_source(p_source text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_source IS NULL OR p_source NOT IN ('manual', 'import', 'research_promotion', 'inbound') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  RETURN p_source;
END
$$;

-- Create a contact in the current agency. p_phone must already be E.164; p_source is one of the allowed
-- sources (internal_contact_source), chosen by the calling code and never by a request.
CREATE FUNCTION app_contact_create(
  p_phone text, p_first_name text, p_last_name text, p_email text, p_company text, p_region text,
  p_source text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_id uuid;
  v_source text;
  v_now timestamptz := clock_timestamp();
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  PERFORM public.internal_authorize_contact_writer(v_agency, v_actor);
  v_source := public.internal_contact_source(p_source);
  BEGIN
    INSERT INTO public.contacts
      (agency_id, phone_e164, first_name, last_name, email, company, region, source, created_by,
       created_at, updated_at)
    VALUES
      (v_agency, public.internal_contact_phone(p_phone),
       public.normalize_contact_text(p_first_name, 100), public.normalize_contact_text(p_last_name, 100),
       public.internal_contact_email(p_email), public.normalize_contact_text(p_company, 200),
       public.internal_contact_region(p_region), v_source, v_actor, v_now, v_now)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'contact_exists';
  END;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'contact.created', jsonb_build_object('contact_id', v_id, 'source', v_source));
  RETURN v_id;
END
$$;

-- Change the fields named in p_changes (a JSON object with any of phone, first_name, last_name, email,
-- company, region; null or blank clears a field except phone) on a live contact of the current agency.
-- An unknown key or a value that is not a string or null is invalid_input. A contact of another agency, or
-- a deleted one, is not_found.
CREATE FUNCTION app_contact_update(p_contact_id uuid, p_changes jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_row public.contacts%ROWTYPE;
  v_key text;
  v_value jsonb;
  v_fields text[] := ARRAY[]::text[];
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  PERFORM public.internal_authorize_contact_writer(v_agency, v_actor);
  IF p_contact_id IS NULL OR p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object'
     OR p_changes = '{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  FOR v_key, v_value IN SELECT * FROM jsonb_each(p_changes) LOOP
    IF v_key NOT IN ('phone', 'first_name', 'last_name', 'email', 'company', 'region')
       OR jsonb_typeof(v_value) NOT IN ('string', 'null')
       OR (v_key = 'phone' AND jsonb_typeof(v_value) <> 'string') THEN
      RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
    END IF;
  END LOOP;
  SELECT * INTO v_row FROM public.contacts c
   WHERE c.id = p_contact_id AND c.agency_id = v_agency AND c.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  IF p_changes ? 'phone' THEN
    v_row.phone_e164 := public.internal_contact_phone(p_changes ->> 'phone');
    v_fields := array_append(v_fields, 'phone');
  END IF;
  IF p_changes ? 'first_name' THEN
    v_row.first_name := public.normalize_contact_text(p_changes ->> 'first_name', 100);
    v_fields := array_append(v_fields, 'first_name');
  END IF;
  IF p_changes ? 'last_name' THEN
    v_row.last_name := public.normalize_contact_text(p_changes ->> 'last_name', 100);
    v_fields := array_append(v_fields, 'last_name');
  END IF;
  IF p_changes ? 'email' THEN
    v_row.email := public.internal_contact_email(p_changes ->> 'email');
    v_fields := array_append(v_fields, 'email');
  END IF;
  IF p_changes ? 'company' THEN
    v_row.company := public.normalize_contact_text(p_changes ->> 'company', 200);
    v_fields := array_append(v_fields, 'company');
  END IF;
  IF p_changes ? 'region' THEN
    v_row.region := public.internal_contact_region(p_changes ->> 'region');
    v_fields := array_append(v_fields, 'region');
  END IF;
  BEGIN
    UPDATE public.contacts c
       SET phone_e164 = v_row.phone_e164, first_name = v_row.first_name, last_name = v_row.last_name,
           email = v_row.email, company = v_row.company, region = v_row.region,
           updated_at = clock_timestamp()
     WHERE c.id = v_row.id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'contact_exists';
  END;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'contact.updated',
            jsonb_build_object('contact_id', v_row.id, 'fields', to_jsonb(v_fields)));
END
$$;

-- Soft-delete a live contact of the current agency: the row stays with deleted_at set, and its number can
-- be added again.
CREATE FUNCTION app_contact_delete(p_contact_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_id uuid;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  PERFORM public.internal_authorize_contact_writer(v_agency, v_actor);
  IF p_contact_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  UPDATE public.contacts c
     SET deleted_at = clock_timestamp(), updated_at = clock_timestamp()
   WHERE c.id = p_contact_id AND c.agency_id = v_agency AND c.deleted_at IS NULL
  RETURNING c.id INTO v_id;
  IF v_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'contact.deleted', jsonb_build_object('contact_id', v_id));
END
$$;

-- The audit prefix of these functions is reserved, like member., invite., agency., system. and auth.: a
-- member cannot forge contact audit rows through app_audit_append. Replaces the function of 0005.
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
  IF p_action ~ '^(member|invite|agency|system|auth|contact)\.' THEN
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

-- Privileges --------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION internal_authorize_contact_writer(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_region(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_phone(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION normalize_contact_text(text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_phone_rejection(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_text_has_hidden(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION is_us_region(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_source(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_contact_create(text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_contact_update(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_contact_delete(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_contact_create(text, text, text, text, text, text, text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_contact_update(uuid, jsonb) TO tt_app;
GRANT EXECUTE ON FUNCTION app_contact_delete(uuid) TO tt_app;
