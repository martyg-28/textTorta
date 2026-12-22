-- SUPERSEDED: the search function and its helpers defined here are replaced by 0021 to 0023 (tiered search:
-- complete prefix matches, best-effort substring matches, `partial`). This file is kept as applied history;
-- what it says about ranking, tiers and the 10,000 cap describes this version only.
--
-- Contact search: ONE function the application role may call to search contacts, and the owner-only
-- functions it is built from.
--
-- app_contact_search(p_q, p_after, p_limit) is STABLE SECURITY DEFINER, written like the app_* functions of
-- 0005 and 0018:
--   * the agency comes from app.agency_id and the caller must be allowed to READ it by internal_actor_access()
--     ('member': an active member of that agency, or 'system': the explicit read-only system actor, which has
--     no user and can write nothing). Anyone else, a removed member, a member of another agency, an empty
--     user id without the marker, gets `forbidden` and no row. No argument names an agency or a user, so
--     there is nothing to pass to read another agency;
--   * every statement filters agency_id = <derived agency> AND deleted_at IS NULL itself, because the owner
--     role it runs as is not restricted by the tenant policies (owner_access, 0017);
--   * it returns only values derived from the columns tt_app can already read; the search document, which
--     tt_app cannot read, is never returned;
--   * it builds no SQL from its input: every statement below is fixed text with parameters.
-- Because it runs as the owner, pg_trgm's LIKE and word_similarity may drive the trigram GIN index of 0017
-- (the role tt_app could not use it: those operators are not leakproof).
--
-- WHAT A QUERY MEANS (docs/ARCHITECTURE.md section 6):
--   * a query made only of digits and phone punctuation whose digits, after one leading country-code 1, are
--     at least 3, is a PHONE PREFIX: matches come first, in phone order, from the btree index. With fewer
--     than 7 such digits the digits also match the text fields (a company called "2024 Roofing"), after the
--     phone matches;
--   * a query containing '@' is an EMAIL query: addresses that start with it come first, in address order,
--     from the btree index; then addresses that merely contain it;
--   * anything else is TEXT: the query is case-folded (contact_fold), split at spaces into at most 5 terms,
--     and EVERY term must occur as a substring of the search document (first name, last name, company,
--     email). A text query needs at least 2 characters in all, not counting the spaces between terms;
--     a shorter one is `query_too_short`.
--   * Text matches are ordered: tier 0 (the whole query is exactly a field: a first name, a last name, the
--     full name, the company or the email), tier 1 (it starts a field), tier 2 (every term starts a word),
--     tier 3 (any other substring); then by pg_trgm word similarity, highest first; then created_at,
--     newest first; then id. That is a total order, so the keyset cursor of the last row names exactly where
--     the next page starts, however many rows share a tier, a similarity or a timestamp.
--   * Ranking needs the matches in hand, so text matches are capped: the best 10,000 by (tier, created_at,
--     id) are ranked and paged, ordered BEFORE the cap is applied, and `truncated` says that more matched
--     than the cap. Phone and email prefix matches have no cap.
-- Cursor: p_after is NULL for the first page, else the `key` of the last row of the previous page.

CREATE TYPE contact_search_row AS (
  id uuid, phone_e164 text, first_name text, last_name text, email text, company text, region text,
  source text, created_by uuid, created_at timestamptz, updated_at timestamptz,
  -- created_at to the microsecond, for the cursor (a JavaScript Date keeps milliseconds).
  created_key text,
  tier integer, sim integer,
  -- What the next page continues after, built here so the cursor has one definition.
  key jsonb,
  truncated boolean
);

-- Owner-only building blocks. They are LANGUAGE sql without SET so the planner inlines them into the
-- statement that calls them, with the call's values as constants: the plan is then the plan of the SQL text
-- below (the scale test runs EXPLAIN on it as the owner). Everything is schema-qualified.

-- Phone prefix matches in phone order. p_prefix is '+1' and the digits typed.
CREATE FUNCTION internal_contact_search_phone(
  p_agency uuid, p_prefix text, p_after text, p_limit integer
) RETURNS SETOF contact_search_row
LANGUAGE sql STABLE AS $$
  SELECT c.id, c.phone_e164, c.first_name, c.last_name, c.email, c.company, c.region, c.source,
         c.created_by, c.created_at, c.updated_at,
         to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         CASE WHEN c.phone_e164 = p_prefix THEN 0 ELSE 1 END, 0,
         jsonb_build_object('s', 1, 'p', c.phone_e164), false
    FROM public.contacts c
   WHERE c.agency_id = p_agency AND c.deleted_at IS NULL
     AND c.phone_e164 LIKE p_prefix || '%'
     AND (p_after IS NULL OR c.phone_e164 ~>~ p_after)
   ORDER BY c.phone_e164 USING ~<~
   LIMIT p_limit
$$;

-- Email prefix matches in address order. p_pattern is the escaped prefix followed by '%'; p_exact the prefix.
CREATE FUNCTION internal_contact_search_email(
  p_agency uuid, p_pattern text, p_exact text, p_after_email text, p_after_id uuid, p_limit integer
) RETURNS SETOF contact_search_row
LANGUAGE sql STABLE AS $$
  SELECT c.id, c.phone_e164, c.first_name, c.last_name, c.email, c.company, c.region, c.source,
         c.created_by, c.created_at, c.updated_at,
         to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         CASE WHEN c.email = p_exact THEN 0 ELSE 1 END, 0,
         jsonb_build_object('s', 1, 'e', c.email, 'i', c.id), false
    FROM public.contacts c
   WHERE c.agency_id = p_agency AND c.deleted_at IS NULL
     AND c.email LIKE p_pattern
     AND (p_after_email IS NULL
          OR (c.email ~>=~ p_after_email AND (c.email ~>~ p_after_email OR c.id > p_after_id)))
   ORDER BY c.email USING ~<~, c.id
   LIMIT p_limit
$$;

-- Text matches, ranked. p_fold is the folded query, p_terms its terms and p_pats their '%term%' LIKE
-- patterns (both padded with NULL to 5). p_email_only restricts the match to the email column;
-- p_skip_phone and p_skip_email name the rows the phone or email part has already returned.
CREATE FUNCTION internal_contact_search_ranked(
  p_agency uuid, p_fold text, p_terms text[], p_pats text[], p_email_only boolean,
  p_skip_phone text, p_skip_email text,
  p_after_tier integer, p_after_sim integer, p_after_created timestamptz, p_after_id uuid,
  p_cap integer, p_limit integer
) RETURNS SETOF contact_search_row
LANGUAGE sql STABLE AS $$
  WITH m AS (
    SELECT c.id, c.created_at, c.search_doc,
           CASE
             WHEN position(E'\x1f' || p_fold || E'\x1f' IN c.search_doc) > 0 THEN 0
             WHEN position(E'\x1f' || p_fold IN c.search_doc) > 0 THEN 1
             WHEN (p_terms[1] IS NULL OR position(E'\x1f' || p_terms[1] IN c.search_doc) > 0
                                      OR position(' ' || p_terms[1] IN c.search_doc) > 0)
              AND (p_terms[2] IS NULL OR position(E'\x1f' || p_terms[2] IN c.search_doc) > 0
                                      OR position(' ' || p_terms[2] IN c.search_doc) > 0)
              AND (p_terms[3] IS NULL OR position(E'\x1f' || p_terms[3] IN c.search_doc) > 0
                                      OR position(' ' || p_terms[3] IN c.search_doc) > 0)
              AND (p_terms[4] IS NULL OR position(E'\x1f' || p_terms[4] IN c.search_doc) > 0
                                      OR position(' ' || p_terms[4] IN c.search_doc) > 0)
              AND (p_terms[5] IS NULL OR position(E'\x1f' || p_terms[5] IN c.search_doc) > 0
                                      OR position(' ' || p_terms[5] IN c.search_doc) > 0) THEN 2
             ELSE 3
           END AS tier
      FROM public.contacts c
     WHERE c.agency_id = p_agency AND c.deleted_at IS NULL
       AND (p_pats[1] IS NULL OR c.search_doc LIKE p_pats[1])
       AND (p_pats[2] IS NULL OR c.search_doc LIKE p_pats[2])
       AND (p_pats[3] IS NULL OR c.search_doc LIKE p_pats[3])
       AND (p_pats[4] IS NULL OR c.search_doc LIKE p_pats[4])
       AND (p_pats[5] IS NULL OR c.search_doc LIKE p_pats[5])
       AND (NOT p_email_only OR c.email LIKE p_pats[1])
       AND (p_skip_phone IS NULL OR c.phone_e164 NOT LIKE p_skip_phone || '%')
       AND (p_skip_email IS NULL OR c.email IS NULL OR c.email NOT LIKE p_skip_email)
     -- Order BEFORE capping: the cap keeps the best matches by tier, then newest, never an arbitrary set.
     ORDER BY tier, c.created_at DESC, c.id
     LIMIT p_cap + 1
  ), numbered AS (
    SELECT m.*, row_number() OVER (ORDER BY m.tier, m.created_at DESC, m.id) AS rn,
           count(*) OVER () AS total
      FROM m
  ), scored AS MATERIALIZED (
    SELECT n.id, n.tier, n.created_at, n.total,
           -- Similarity (0 to 10000) orders the exact, prefix and word-start matches. A tier 3 match is a
           -- fragment from the middle of a word, where trigram similarity says little and a very common
           -- fragment would make every page score the whole cap: those are ordered by recency alone.
           -- It is measured against the fields (full name, company, email), not the whole document.
           CASE WHEN n.tier < 3
                THEN round(greatest(word_similarity(p_fold, split_part(n.search_doc, E'\x1f', 4)),
                                    word_similarity(p_fold, split_part(n.search_doc, E'\x1f', 5)),
                                    word_similarity(p_fold, split_part(n.search_doc, E'\x1f', 6)))::numeric * 10000)::integer
                ELSE 0 END AS sim
      FROM numbered n
     WHERE n.rn <= p_cap AND (p_after_tier IS NULL OR n.tier >= p_after_tier)
  ), page AS (
    -- The page, picked from the scored rows alone: the columns, the cursor key and the text of the
    -- timestamps are built below for these few rows only, not for every candidate.
    SELECT s.*
      FROM scored s
     WHERE p_after_tier IS NULL
        OR s.tier > p_after_tier
        OR (s.tier = p_after_tier
            AND (s.sim < p_after_sim
                 OR (s.sim = p_after_sim
                     AND (s.created_at < p_after_created
                          OR (s.created_at = p_after_created AND s.id > p_after_id)))))
     ORDER BY s.tier, s.sim DESC, s.created_at DESC, s.id
     LIMIT p_limit
  )
  SELECT c.id, c.phone_e164, c.first_name, c.last_name, c.email, c.company, c.region, c.source,
         c.created_by, c.created_at, c.updated_at,
         to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         pg.tier, pg.sim,
         jsonb_build_object('s', 2, 't', pg.tier, 'm', pg.sim,
                            'c', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                            'i', c.id),
         pg.total > p_cap
    FROM page pg
    JOIN public.contacts c ON c.id = pg.id
   WHERE c.agency_id = p_agency
   ORDER BY pg.tier, pg.sim DESC, pg.created_at DESC, pg.id
$$;

CREATE FUNCTION app_contact_search(p_q text, p_after jsonb, p_limit integer)
RETURNS SETOF contact_search_row
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  c_cap CONSTANT integer := 10000;
  v_agency uuid;
  v_q text;
  v_fold text;
  v_mode text := 'text';
  v_digits text;
  v_national text;
  v_prefix text;
  v_has_text boolean := true;
  v_terms text[];
  v_pats text[] := ARRAY[NULL, NULL, NULL, NULL, NULL]::text[];
  v_padded text[] := ARRAY[NULL, NULL, NULL, NULL, NULL]::text[];
  v_seg integer;
  v_after_phone text;
  v_after_email text;
  v_after_id uuid;
  v_after_tier integer;
  v_after_sim integer;
  v_after_created timestamptz;
  v_n integer := 0;
  i integer;
BEGIN
  -- Who may read, and which agency: both from the transaction's settings, never from an argument.
  BEGIN
    v_agency := nullif(current_setting('app.agency_id', true), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_agency := NULL;
  END;
  IF v_agency IS NULL OR public.internal_actor_access() IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;

  IF p_q IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_q := regexp_replace(p_q, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  IF char_length(v_q) > 100 OR public.contact_text_has_hidden(v_q) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_fold := regexp_replace(public.contact_fold(v_q), '[[:space:]]+', ' ', 'g');
  v_fold := regexp_replace(v_fold, '^ | $', '', 'g');

  -- Phone prefix: only digits and phone punctuation, at least 3 digits after one leading country code 1.
  IF v_q ~ '^[0-9[:space:]().+-]+$' AND v_q ~ '[0-9]' THEN
    v_digits := regexp_replace(v_q, '[^0-9]', '', 'g');
    v_national := CASE WHEN left(v_digits, 1) = '1' THEN substr(v_digits, 2) ELSE v_digits END;
    IF char_length(v_national) >= 3 THEN
      v_mode := 'phone';
      v_prefix := '+1' || v_national;
      -- Fewer than 7 digits: the digits also match the text fields, after the phone numbers.
      v_has_text := char_length(v_national) < 7;
      v_fold := v_digits;
    END IF;
  ELSIF position('@' IN v_q) > 0 THEN
    v_mode := 'email';
  END IF;

  IF v_mode <> 'phone' AND char_length(replace(v_fold, ' ', '')) < 2 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'query_too_short';
  END IF;

  IF v_has_text THEN
    IF v_mode = 'email' THEN
      -- An address holds no space: a query with one matches nothing.
      IF position(' ' IN v_fold) > 0 THEN
        RETURN;
      END IF;
      v_terms := ARRAY[v_fold];
    ELSE
      v_terms := string_to_array(v_fold, ' ');
    END IF;
    IF cardinality(v_terms) > 5 THEN
      RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
    END IF;
    FOR i IN 1 .. cardinality(v_terms) LOOP
      v_padded[i] := v_terms[i];
      -- LIKE metacharacters in the query are literal: \ % _ are escaped.
      v_pats[i] := '%' || replace(replace(replace(v_terms[i], '\', '\\'), '%', '\%'), '_', '\_') || '%';
    END LOOP;
  END IF;

  -- The cursor of the previous page: which part it was in and its sort key. Anything else is invalid_input.
  IF p_after IS NOT NULL THEN
    BEGIN
      IF jsonb_typeof(p_after) <> 'object' OR jsonb_typeof(p_after -> 's') <> 'number' THEN
        RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
      END IF;
      v_seg := (p_after ->> 's')::integer;
      IF v_seg = 1 AND v_mode = 'phone' AND jsonb_typeof(p_after -> 'p') = 'string'
         AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_after) k) = ARRAY['p', 's'] THEN
        v_after_phone := p_after ->> 'p';
        IF v_after_phone !~ '^\+1[0-9]{10}$' THEN
          RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
        END IF;
      ELSIF v_seg = 1 AND v_mode = 'email' AND jsonb_typeof(p_after -> 'e') = 'string'
            AND jsonb_typeof(p_after -> 'i') = 'string'
            AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_after) k) = ARRAY['e', 'i', 's'] THEN
        v_after_email := p_after ->> 'e';
        v_after_id := (p_after ->> 'i')::uuid;
        IF char_length(v_after_email) > 254 THEN
          RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
        END IF;
      ELSIF v_seg = 2 AND v_has_text AND jsonb_typeof(p_after -> 't') = 'number'
            AND jsonb_typeof(p_after -> 'm') = 'number' AND jsonb_typeof(p_after -> 'c') = 'string'
            AND jsonb_typeof(p_after -> 'i') = 'string'
            AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_after) k)
                = ARRAY['c', 'i', 'm', 's', 't'] THEN
        IF p_after ->> 'c' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$' THEN
          RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
        END IF;
        v_after_tier := (p_after ->> 't')::integer;
        v_after_sim := (p_after ->> 'm')::integer;
        v_after_created := (p_after ->> 'c')::timestamptz;
        v_after_id := (p_after ->> 'i')::uuid;
        IF v_after_tier NOT BETWEEN 0 AND 3 OR v_after_sim NOT BETWEEN 0 AND 10000 THEN
          RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
        END IF;
      ELSE
        RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
      END IF;
    EXCEPTION WHEN data_exception THEN
      RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
    END;
  END IF;

  -- Part 1: the numbers or addresses that START with the query, from the btree indexes, in index order.
  IF v_seg IS DISTINCT FROM 2 THEN
    IF v_mode = 'phone' THEN
      RETURN QUERY SELECT * FROM public.internal_contact_search_phone(v_agency, v_prefix, v_after_phone, p_limit);
      GET DIAGNOSTICS v_n = ROW_COUNT;
    ELSIF v_mode = 'email' THEN
      RETURN QUERY SELECT * FROM public.internal_contact_search_email(
        v_agency, replace(replace(replace(v_fold, '\', '\\'), '%', '\%'), '_', '\_') || '%', v_fold,
        v_after_email, v_after_id, p_limit);
      GET DIAGNOSTICS v_n = ROW_COUNT;
    END IF;
  END IF;

  -- Part 2: the text matches that are not part 1, ranked, once part 1 is used up.
  IF v_has_text AND v_n < p_limit THEN
    RETURN QUERY SELECT * FROM public.internal_contact_search_ranked(
      v_agency, v_fold, v_padded, v_pats, v_mode = 'email',
      CASE WHEN v_mode = 'phone' THEN v_prefix END,
      CASE WHEN v_mode = 'email'
           THEN replace(replace(replace(v_fold, '\', '\\'), '%', '\%'), '_', '\_') || '%' END,
      v_after_tier, v_after_sim, v_after_created, CASE WHEN v_seg = 2 THEN v_after_id END,
      c_cap, p_limit - v_n);
  END IF;
  RETURN;
END
$$;

-- Privileges --------------------------------------------------------------------------------------------
REVOKE ALL ON TYPE contact_search_row FROM PUBLIC;
GRANT USAGE ON TYPE contact_search_row TO tt_app;
REVOKE ALL ON FUNCTION internal_contact_search_phone(uuid, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_email(uuid, text, text, text, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_ranked(
  uuid, text, text[], text[], boolean, text, text, integer, integer, timestamptz, uuid, integer, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_contact_search(text, jsonb, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_contact_search(text, jsonb, integer) TO tt_app;
