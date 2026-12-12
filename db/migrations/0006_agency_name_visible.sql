-- An agency name must contain at least one visible character. normalize_name() (0003) trims only ASCII-style
-- whitespace, so a name made of U+00A0, U+200B, U+FEFF, U+2060 or other invisible separators and format
-- characters passed every check yet rendered as an empty string. The class below lists the Unicode
-- separators (Z*), the controls (Cc), the format characters (Cf) and the characters that render blank
-- without being in either category (combining grapheme joiner, Hangul and Khmer fillers, Braille blank,
-- variation selectors, tag characters). PostgreSQL regular expressions have no property classes, so the
-- list is explicit. Existing rows are checked when the constraint is added; the migration fails loudly if
-- one is invisible. Migrations 0001-0005 are applied and unchanged; the two functions are replaced here.

CREATE FUNCTION name_has_visible_char(p_name text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_name ~ '[^[:space:]\u0000-\u001F\u007F-\u009F ­͏؜ᅟᅠ឴឵᠋-᠏  -‏ -  -⁯⠀　ㅤ︀-️﻿ﾠ￹-￻\U0001D173-\U0001D17A\U000E0000-\U000E0FFF]'
$$;

ALTER TABLE agencies ADD CONSTRAINT agencies_name_visible CHECK (name_has_visible_char(name));

CREATE OR REPLACE FUNCTION system_create_agency(p_user_id uuid, p_name text, p_slug text)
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
  IF char_length(v_name) NOT BETWEEN 1 AND 200 OR NOT public.name_has_visible_char(v_name)
     OR p_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$' THEN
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

CREATE OR REPLACE FUNCTION app_rename_agency(p_name text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_actor uuid;
  v_name text;
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO v_agency, v_actor FROM public.internal_actor_context() c;
  v_name := public.normalize_name(p_name);
  IF v_name IS NULL OR char_length(v_name) NOT BETWEEN 1 AND 200
     OR NOT public.name_has_visible_char(v_name) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  PERFORM public.internal_authorize_manager(v_agency, v_actor);
  UPDATE public.agencies SET name = v_name WHERE id = v_agency;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (v_agency, v_actor, 'agency.renamed', '{}'::jsonb);
END
$$;
