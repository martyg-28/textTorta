-- SUPERSEDED in part: the search design of this file (tiers fetched in order, a sample of the newest rows, the
-- generated columns search_doc and search_key, the planner settings it switched by hand) is replaced by 0020
-- to 0022, which also drop those columns. Its claim that work no longer grows with the matches did not hold on
-- skewed data. What remains in force from this file: internal_actor_access() answering NULL for a malformed
-- setting, and the error code too_many_terms.
--
-- Contact search, bounded: the work a text search does no longer grows with the number of matches, a
-- malformed actor setting is `forbidden` instead of a cast error, search folds compatibility forms and
-- typographic apostrophes, and a query of too many terms has its own error code.
--
-- 1. internal_actor_access() (0003) and therefore every function and policy that asks it who is acting:
--    a malformed app.user_id or app.agency_id (for example 'zzz') used to raise 22P02 from the cast; it now
--    answers NULL, which every caller already treats as "not allowed" (forbidden), failing closed.
-- 2. contact_fold() (0016) gains NFKC (fullwidth and ligature forms fold to plain letters: "ＳＭＩＴＨ" is
--    "smith") and maps the typographic apostrophes U+2018, U+2019, U+02BC and U+FF07 to the ASCII one. It stays
--    IMMUTABLE. The search document is a generated column, so its stored values come from the OLD function
--    until the column is rebuilt: this migration drops and re-adds it (a table rewrite, once), which also
--    regenerates it for rows that already exist.
--    Known and accepted: "obrien" does not find "O'Brien" (the apostrophe is part of the name; "o'brien" and
--    "o’brien" do).
-- 3. Bounded text search. The old ranked query computed a tier for EVERY matching row (up to all 200,000) and
--    sorted them before applying the 10,000 cap, on every page. Now:
--      * search_key is a second generated column: the search document with each field mark turned into a space
--        and every character that is not a letter, a digit or a space removed, so "u5@example.test" is the one
--        word "u5exampletest". The trigram index is on it: pg_trgm treats every punctuation mark as a word
--        boundary, which made "a word that starts with exa" match "@example" and so made the tier 0 to 2
--        conditions as unselective as a plain substring. On search_key a word boundary is a space only, so each
--        tier's condition is one LIKE per term that the index narrows. search_doc (exact text, with punctuation
--        and field marks) stays what every match is finally checked against, so the key can only ever ADD
--        candidates, never lose a match;
--      * each tier is fetched on its own, in tier order, and fetching stops as soon as the cap is filled. How
--        a tier is fetched is decided by a SAMPLE of the newest 1,000 contacts: if one in ten of them is in
--        the tier, or passes its trigram condition, the tier is BROAD and its first rows in result order are
--        found by WALKING contacts_agency_created_id_idx (agency, newest first, id) and stopping at the first
--        `need` rows, a short walk for a broad tier. Any other tier is PROBED through the trigram index,
--        limited to 30,000 verified rows: fewer than that are all in hand and sorted by recency; more than
--        that fall back to the walk. A tier whose conditions the trigram index cannot narrow (every term
--        shorter than 3 letters, or only punctuation) is walked directly. The planner is not trusted to
--        choose between the two: its estimate of a LIKE ignores how common the term is. The choice affects
--        speed only, never the result;
--      * the semantics are unchanged: the same rows, the same order (tier, similarity, newest, id), the cap
--        chosen by (tier, newest, id) BEFORE ranking, the same `truncated` and the same cursor.
--    Cost bound: a probe visits at most 30,000 candidate rows and a walk at most the agency's rows, so the work
--    per page is bounded by the cap (10,000 rows ranked) plus, in the worst case, about the agency's size once.
-- 4. A query with more than 5 terms raises `too_many_terms` (was `invalid_input`), so the page can say so.
--
-- The internal functions stay owner-only (no EXECUTE for tt_app); app_contact_search is unchanged in name,
-- arguments, privileges and tenancy rules (derived agency, actor check, agency_id and deleted_at in every
-- statement, no SQL built from input).

-- 1. Malformed settings ----------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION internal_actor_access() RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_user uuid;
BEGIN
  BEGIN
    v_agency := nullif(current_setting('app.agency_id', true), '')::uuid;
    v_user := nullif(current_setting('app.user_id', true), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN NULL;
  END;
  IF v_agency IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_user IS NULL THEN
    IF current_setting('app.actor_kind', true) = 'system' THEN
      RETURN 'system';
    END IF;
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.agency_id = v_agency AND m.user_id = v_user AND m.status = 'active'
  ) THEN
    RETURN 'member';
  END IF;
  RETURN NULL;
END
$$;

-- 2. Folding and the search columns -----------------------------------------------------------------------
DROP INDEX contacts_search_idx;
ALTER TABLE contacts DROP COLUMN search_doc;

-- The one place text is folded for search: Unicode NFKC (compatibility forms: fullwidth, ligatures, circled
-- and superscript characters), then NFD, lower case, combining marks U+0300-U+036F removed, the letters that
-- do not decompose mapped by hand (ł ø đ ı, ß as ss, æ as ae, œ as oe) and the typographic apostrophes U+2018,
-- U+2019, U+02BC (U+FF07 is folded by NFKC) as the ASCII apostrophe. No JavaScript lower-casing takes part.
CREATE OR REPLACE FUNCTION contact_fold(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT translate(
           replace(replace(replace(translate(
             regexp_replace(lower(normalize(normalize(p_text, NFKC), NFD)), '[̀-ͯ]', '', 'g'),
             'łøđı', 'lodi'), 'ß', 'ss'), 'æ', 'ae'), 'œ', 'oe'),
           E'‘’ʼ＇', E'\'\'\'\'')
$$;

-- The search document, in one place for the two generated columns (a generated column cannot read another):
-- first name, last name, "first last", company and email, each folded (the email is already lower-case ASCII)
-- and each between U+001F marks, which no contact field can hold (contact_text_has_hidden).
CREATE FUNCTION contact_search_doc(p_first text, p_last text, p_company text, p_email text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT E'\x1f' || public.contact_fold(coalesce(p_first, '')) ||
         E'\x1f' || public.contact_fold(coalesce(p_last, '')) ||
         E'\x1f' || public.contact_fold(btrim(coalesce(p_first, '') || ' ' || coalesce(p_last, ''))) ||
         E'\x1f' || public.contact_fold(coalesce(p_company, '')) ||
         E'\x1f' || coalesce(p_email, '') || E'\x1f'
$$;

-- The same text with each field mark turned into a space and every character that is not a letter, a digit or
-- a space removed. Applied to a term it keeps the letters and digits only.
CREATE FUNCTION contact_search_key(p_doc text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT regexp_replace(translate(p_doc, E'\x1f', ' '), '[^[:alnum:] ]', '', 'g')
$$;
REVOKE ALL ON FUNCTION contact_search_doc(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_key(text) FROM PUBLIC;

ALTER TABLE contacts
  ADD COLUMN search_doc text GENERATED ALWAYS AS
    (public.contact_search_doc(first_name, last_name, company, email)) STORED,
  ADD COLUMN search_key text GENERATED ALWAYS AS
    (public.contact_search_key(public.contact_search_doc(first_name, last_name, company, email))) STORED;

-- Substring search candidates: a trigram GIN index over the key, whose first column is the agency.
CREATE INDEX contacts_search_idx ON contacts USING gin (agency_id, search_key gin_trgm_ops)
  WHERE deleted_at IS NULL;
-- Newest first with id ASCENDING as the tie-break, which is the order of a search result (the listing index
-- has id DESCENDING): a walk of this index returns matches in result order and can stop early.
CREATE INDEX contacts_agency_created_id_idx ON contacts (agency_id, created_at DESC, id)
  WHERE deleted_at IS NULL;

-- 3. The search ----------------------------------------------------------------------------------------
DROP FUNCTION internal_contact_search_ranked(
  uuid, text, text[], text[], boolean, text, text, integer, integer, timestamptz, uuid, integer, integer
);

-- What the gathering step returns per matching row: just what ranking needs.
CREATE TYPE contact_search_cand AS (id uuid, created_at timestamptz, search_doc text, tier integer);
REVOKE ALL ON TYPE contact_search_cand FROM PUBLIC;

-- The building blocks below are LANGUAGE sql without SET, so the planner inlines them into the statement that
-- calls them, with the call's values as constants (the scale test runs EXPLAIN on them as the owner).

-- The tier of a row that matches: 0 the whole query is exactly a field, 1 it starts a field, 2 every term
-- starts a word, 3 any other substring. p_terms are the (distinct) terms padded with NULL to 5.
CREATE FUNCTION internal_contact_search_tier(p_doc text, p_fold text, p_terms text[]) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN position(E'\x1f' || p_fold || E'\x1f' IN p_doc) > 0 THEN 0
    WHEN position(E'\x1f' || p_fold IN p_doc) > 0 THEN 1
    WHEN (p_terms[1] IS NULL OR position(E'\x1f' || p_terms[1] IN p_doc) > 0
                             OR position(' ' || p_terms[1] IN p_doc) > 0)
     AND (p_terms[2] IS NULL OR position(E'\x1f' || p_terms[2] IN p_doc) > 0
                             OR position(' ' || p_terms[2] IN p_doc) > 0)
     AND (p_terms[3] IS NULL OR position(E'\x1f' || p_terms[3] IN p_doc) > 0
                             OR position(' ' || p_terms[3] IN p_doc) > 0)
     AND (p_terms[4] IS NULL OR position(E'\x1f' || p_terms[4] IN p_doc) > 0
                             OR position(' ' || p_terms[4] IN p_doc) > 0)
     AND (p_terms[5] IS NULL OR position(E'\x1f' || p_terms[5] IN p_doc) > 0
                             OR position(' ' || p_terms[5] IN p_doc) > 0) THEN 2
    ELSE 3
  END
$$;

-- Every term occurs in the document as a substring.
CREATE FUNCTION internal_contact_search_has_all(p_doc text, p_terms text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_terms[1] IS NULL OR position(p_terms[1] IN p_doc) > 0)
     AND (p_terms[2] IS NULL OR position(p_terms[2] IN p_doc) > 0)
     AND (p_terms[3] IS NULL OR position(p_terms[3] IN p_doc) > 0)
     AND (p_terms[4] IS NULL OR position(p_terms[4] IN p_doc) > 0)
     AND (p_terms[5] IS NULL OR position(p_terms[5] IN p_doc) > 0)
$$;

-- Every term starts a word: right after a field mark or a space.
CREATE FUNCTION internal_contact_search_wordstart(p_doc text, p_terms text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_terms[1] IS NULL OR position(E'\x1f' || p_terms[1] IN p_doc) > 0
                             OR position(' ' || p_terms[1] IN p_doc) > 0)
     AND (p_terms[2] IS NULL OR position(E'\x1f' || p_terms[2] IN p_doc) > 0
                             OR position(' ' || p_terms[2] IN p_doc) > 0)
     AND (p_terms[3] IS NULL OR position(E'\x1f' || p_terms[3] IN p_doc) > 0
                             OR position(' ' || p_terms[3] IN p_doc) > 0)
     AND (p_terms[4] IS NULL OR position(E'\x1f' || p_terms[4] IN p_doc) > 0
                             OR position(' ' || p_terms[4] IN p_doc) > 0)
     AND (p_terms[5] IS NULL OR position(E'\x1f' || p_terms[5] IN p_doc) > 0
                             OR position(' ' || p_terms[5] IN p_doc) > 0)
$$;

-- Is the document of tier p_tier (-1: of tier 0, 1 or 2)? The same classification as
-- internal_contact_search_tier, written as one condition per tier so a tier can be searched on its own and a
-- cheap test comes first. A field that is the whole query starts a field, and a field that starts with the
-- query has every term at a word start; so tier 3 is "contains every term, and not every term starts a word".
CREATE FUNCTION internal_contact_search_match(p_doc text, p_tier integer, p_fold text, p_terms text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_tier
    WHEN 0 THEN position(E'\x1f' || p_fold || E'\x1f' IN p_doc) > 0
    WHEN 1 THEN position(E'\x1f' || p_fold IN p_doc) > 0
            AND position(E'\x1f' || p_fold || E'\x1f' IN p_doc) = 0
    WHEN 2 THEN public.internal_contact_search_wordstart(p_doc, p_terms)
            AND position(E'\x1f' || p_fold IN p_doc) = 0
    WHEN 3 THEN public.internal_contact_search_has_all(p_doc, p_terms)
            AND NOT public.internal_contact_search_wordstart(p_doc, p_terms)
    ELSE public.internal_contact_search_wordstart(p_doc, p_terms)
  END
$$;

-- What the trigram index is asked, on search_key, for tier p_tier. p_keyfold and p_keyterms (padded with NULL)
-- are the whole query and the terms in key form; a NULL leaves that condition out (so a row passes it).
-- Tier 0: the key has the folded query between two spaces. 1: after a space. 2: each term after a space (the
-- key has a space where the document has a field mark or a space). 3: each term anywhere (the caller passes
-- only terms of 3 letters or more: pg_trgm cannot narrow a shorter substring).
-- It is a necessary condition of the tier, never a sufficient one: internal_contact_search_match decides.
CREATE FUNCTION internal_contact_search_idxcond(p_key text, p_tier integer, p_keyfold text, p_keyterms text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_tier <> 0 OR p_keyfold IS NULL OR p_key LIKE '% ' || p_keyfold || ' %')
     AND (p_tier <> 1 OR p_keyfold IS NULL OR p_key LIKE '% ' || p_keyfold || '%')
     AND (p_tier <> 2 OR p_keyterms[1] IS NULL OR p_key LIKE '% ' || p_keyterms[1] || '%')
     AND (p_tier <> 2 OR p_keyterms[2] IS NULL OR p_key LIKE '% ' || p_keyterms[2] || '%')
     AND (p_tier <> 2 OR p_keyterms[3] IS NULL OR p_key LIKE '% ' || p_keyterms[3] || '%')
     AND (p_tier <> 2 OR p_keyterms[4] IS NULL OR p_key LIKE '% ' || p_keyterms[4] || '%')
     AND (p_tier <> 2 OR p_keyterms[5] IS NULL OR p_key LIKE '% ' || p_keyterms[5] || '%')
     AND (p_tier <> 3 OR p_keyterms[1] IS NULL OR p_key LIKE '%' || p_keyterms[1] || '%')
     AND (p_tier <> 3 OR p_keyterms[2] IS NULL OR p_key LIKE '%' || p_keyterms[2] || '%')
     AND (p_tier <> 3 OR p_keyterms[3] IS NULL OR p_key LIKE '%' || p_keyterms[3] || '%')
     AND (p_tier <> 3 OR p_keyterms[4] IS NULL OR p_key LIKE '%' || p_keyterms[4] || '%')
     AND (p_tier <> 3 OR p_keyterms[5] IS NULL OR p_key LIKE '%' || p_keyterms[5] || '%')
$$;

-- A look at the NEWEST p_window contacts of the agency, to decide how to fetch each tier: how many rows were
-- seen (fewer than p_window: the whole agency), and per tier (index 1 to 4 for tiers 0 to 3) how many of them are
-- in the tier (o_hits) and how many pass the index condition (o_cands). Costs one short walk of the recency index.
CREATE FUNCTION internal_contact_search_sample(
  p_agency uuid, p_fold text, p_terms text[], p_keyfold text, p_key2 text[], p_key3 text[],
  p_email_only boolean, p_skip_phone text, p_skip_email text, p_window integer,
  OUT o_seen integer, OUT o_hits integer[], OUT o_cands integer[]
) RETURNS record
LANGUAGE sql STABLE AS $$
  SELECT count(*)::integer,
         ARRAY[count(*) FILTER (WHERE w.ok AND public.internal_contact_search_match(w.search_doc, 0, p_fold, p_terms)),
               count(*) FILTER (WHERE w.ok AND public.internal_contact_search_match(w.search_doc, 1, p_fold, p_terms)),
               count(*) FILTER (WHERE w.ok AND public.internal_contact_search_match(w.search_doc, 2, p_fold, p_terms)),
               count(*) FILTER (WHERE w.ok AND public.internal_contact_search_match(w.search_doc, 3, p_fold, p_terms))
              ]::integer[],
         ARRAY[count(*) FILTER (WHERE public.internal_contact_search_idxcond(w.search_key, 0, p_keyfold, NULL)),
               count(*) FILTER (WHERE public.internal_contact_search_idxcond(w.search_key, 1, p_keyfold, NULL)),
               count(*) FILTER (WHERE public.internal_contact_search_idxcond(w.search_key, 2, NULL, p_key2)),
               count(*) FILTER (WHERE public.internal_contact_search_idxcond(w.search_key, 3, NULL, p_key3))
              ]::integer[]
    FROM (SELECT c.search_doc, c.search_key,
                 (NOT p_email_only OR position(p_fold IN c.email) > 0)
                 AND (p_skip_phone IS NULL OR c.phone_e164 NOT LIKE p_skip_phone || '%')
                 AND (p_skip_email IS NULL OR c.email IS NULL OR c.email NOT LIKE p_skip_email) AS ok
            FROM public.contacts c
           WHERE c.agency_id = p_agency AND c.deleted_at IS NULL
           ORDER BY c.created_at DESC, c.id
           LIMIT p_window) w
$$;

-- PROBE: the rows of tier p_tier found through the trigram index, in no particular order, at most p_limit.
-- The index condition only narrows where to look; the exact match decides.
CREATE FUNCTION internal_contact_search_probe(
  p_agency uuid, p_tier integer, p_fold text, p_terms text[], p_keyfold text, p_keyterms text[],
  p_email_only boolean, p_skip_phone text, p_skip_email text, p_limit integer
) RETURNS SETOF contact_search_cand
LANGUAGE sql STABLE AS $$
  SELECT c.id, c.created_at, c.search_doc, p_tier
    FROM public.contacts c
   WHERE c.agency_id = p_agency AND c.deleted_at IS NULL
     AND public.internal_contact_search_idxcond(c.search_key, p_tier, p_keyfold, p_keyterms)
     AND public.internal_contact_search_match(c.search_doc, p_tier, p_fold, p_terms)
     AND (NOT p_email_only OR position(p_fold IN c.email) > 0)
     AND (p_skip_phone IS NULL OR c.phone_e164 NOT LIKE p_skip_phone || '%')
     AND (p_skip_email IS NULL OR c.email IS NULL OR c.email NOT LIKE p_skip_email)
   LIMIT p_limit
$$;

-- WALK: the rows of tier p_tier (-1: tiers 0 to 2 together) in result order (newest first, then id), the first
-- p_limit of them: a walk of contacts_agency_created_id_idx that stops at the limit.
CREATE FUNCTION internal_contact_search_walk(
  p_agency uuid, p_tier integer, p_fold text, p_terms text[],
  p_email_only boolean, p_skip_phone text, p_skip_email text, p_limit integer
) RETURNS SETOF contact_search_cand
LANGUAGE sql STABLE AS $$
  SELECT c.id, c.created_at, c.search_doc,
         CASE WHEN p_tier >= 0 THEN p_tier
              ELSE public.internal_contact_search_tier(c.search_doc, p_fold, p_terms) END
    FROM public.contacts c
   WHERE c.agency_id = p_agency AND c.deleted_at IS NULL
     AND public.internal_contact_search_match(c.search_doc, p_tier, p_fold, p_terms)
     AND (NOT p_email_only OR position(p_fold IN c.email) > 0)
     AND (p_skip_phone IS NULL OR c.phone_e164 NOT LIKE p_skip_phone || '%')
     AND (p_skip_email IS NULL OR c.email IS NULL OR c.email NOT LIKE p_skip_email)
   ORDER BY c.created_at DESC, c.id
   LIMIT p_limit
$$;

-- The first p_need rows of one tier in result order (newest first, then id). With p_probe: a probe through the
-- trigram index, limited to 30,000 matching rows; fewer means the whole tier is in hand and is sorted here, more
-- means it is broad and falls through to the walk. Without p_probe (or when the probe gave up): a walk of the
-- recency index, which for a tier that holds many rows stops after a short stretch. The planner settings make the
-- walk a walk and the probe a bitmap scan whatever the planner believes about how common the terms are: its
-- estimate of a LIKE depends on the length of the pattern, not on the data.
CREATE FUNCTION internal_contact_search_tier_rows(
  p_agency uuid, p_tier integer, p_fold text, p_terms text[], p_keyfold text, p_keyterms text[],
  p_probe boolean, p_email_only boolean, p_skip_phone text, p_skip_email text, p_need integer
) RETURNS contact_search_cand[]
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c_probe CONSTANT integer := 30000;
  v_rows contact_search_cand[];
  v_seq text := current_setting('enable_seqscan');
  v_bitmap text := current_setting('enable_bitmapscan');
  v_index text := current_setting('enable_indexscan');
  v_sort text := current_setting('enable_sort');
BEGIN
  IF p_need <= 0 THEN
    RETURN ARRAY[]::contact_search_cand[];
  END IF;
  IF p_probe THEN
    PERFORM set_config('enable_seqscan', 'off', true);
    PERFORM set_config('enable_indexscan', 'off', true);
    v_rows := ARRAY(
      SELECT p FROM public.internal_contact_search_probe(
        p_agency, p_tier, p_fold, p_terms, p_keyfold, p_keyterms, p_email_only, p_skip_phone, p_skip_email,
        c_probe + 1) p);
    PERFORM set_config('enable_seqscan', v_seq, true);
    PERFORM set_config('enable_indexscan', v_index, true);
    IF cardinality(v_rows) <= c_probe THEN
      RETURN ARRAY(SELECT r FROM unnest(v_rows) r ORDER BY r.created_at DESC, r.id LIMIT p_need);
    END IF;
  END IF;
  PERFORM set_config('enable_seqscan', 'off', true);
  PERFORM set_config('enable_bitmapscan', 'off', true);
  PERFORM set_config('enable_sort', 'off', true);
  v_rows := ARRAY(
    SELECT w FROM public.internal_contact_search_walk(
      p_agency, p_tier, p_fold, p_terms, p_email_only, p_skip_phone, p_skip_email, p_need) w);
  PERFORM set_config('enable_seqscan', v_seq, true);
  PERFORM set_config('enable_bitmapscan', v_bitmap, true);
  PERFORM set_config('enable_sort', v_sort, true);
  RETURN v_rows;
END
$$;

-- Text matches, ranked. p_fold is the folded query and p_terms its distinct terms padded with NULL to 5;
-- p_email_only restricts the match to the email column; p_skip_phone and p_skip_email name the rows the phone
-- or email part has already returned. At most p_cap matches are ranked and paged: the best p_cap by
-- (tier, newest, id), chosen BEFORE ranking, gathered tier by tier and stopping as soon as they are in hand.
CREATE FUNCTION internal_contact_search_ranked(
  p_agency uuid, p_fold text, p_terms text[], p_email_only boolean,
  p_skip_phone text, p_skip_email text,
  p_after_tier integer, p_after_sim integer, p_after_created timestamptz, p_after_id uuid,
  p_cap integer, p_limit integer
) RETURNS SETOF contact_search_row
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c_window CONSTANT integer := 1000;
  v_keyfold text := public.contact_search_key(p_fold);
  v_key2 text[] := ARRAY[NULL, NULL, NULL, NULL, NULL]::text[];
  v_key3 text[] := ARRAY[NULL, NULL, NULL, NULL, NULL]::text[];
  v_k text;
  v_indexed012 boolean;
  v_seen integer;
  v_hits integer[];
  v_cands integer[];
  v_all contact_search_cand[] := ARRAY[]::contact_search_cand[];
  v_part contact_search_cand[];
  v_need integer := p_cap + 1;
  v_seq text := current_setting('enable_seqscan');
  v_bitmap text := current_setting('enable_bitmapscan');
  v_sort text := current_setting('enable_sort');
  v_total integer;
  i integer;
BEGIN
  -- The terms in key form: tier 2 can use the index for a term with any letter or digit, tier 3 (a plain
  -- substring, where pg_trgm needs a whole trigram) for one with at least 3 of them.
  FOR i IN 1 .. 5 LOOP
    IF p_terms[i] IS NOT NULL THEN
      v_k := public.contact_search_key(p_terms[i]);
      IF v_k <> '' THEN
        v_key2[i] := v_k;
      END IF;
      IF char_length(v_k) >= 3 THEN
        v_key3[i] := v_k;
      END IF;
    END IF;
  END LOOP;
  v_indexed012 := v_keyfold ~ '[[:alnum:]]';
  IF NOT v_indexed012 THEN
    v_keyfold := NULL;
  END IF;

  -- How common is each tier among the newest contacts, and how many of them pass its index condition? A tier
  -- that holds one row in ten or more of them is BROAD: its first rows are found by walking the newest first.
  -- A tier whose index condition passes one row in ten or more is no better narrowed by the index than by the
  -- walk. Every other tier is looked up through the trigram index. (Only speed depends on this guess; the
  -- result does not.)
  SELECT s.o_seen, s.o_hits, s.o_cands INTO v_seen, v_hits, v_cands
    FROM public.internal_contact_search_sample(
           p_agency, p_fold, p_terms, v_keyfold, v_key2, v_key3, p_email_only, p_skip_phone, p_skip_email,
           c_window) s;

  IF v_indexed012 THEN
    -- Tiers 0, 1 and 2, each with its own, selective index condition.
    FOR i IN 0 .. 2 LOOP
      EXIT WHEN v_need <= 0;
      v_part := public.internal_contact_search_tier_rows(
        p_agency, i, p_fold, p_terms, CASE WHEN i < 2 THEN v_keyfold END, CASE WHEN i = 2 THEN v_key2 END,
        v_seen >= c_window AND v_hits[i + 1] * 10 < v_seen AND v_cands[i + 1] * 10 < v_seen,
        p_email_only, p_skip_phone, p_skip_email, v_need);
      v_all := v_all || v_part;
      v_need := v_need - coalesce(cardinality(v_part), 0);
    END LOOP;
  ELSE
    -- Nothing to look up in the index (the query is only punctuation): one pass for tiers 0 to 2 together.
    -- When it returns fewer rows than needed they are all of those tiers; sorted into tier order they are
    -- the answer. When it returns as many, the newest ones are not necessarily the best tier: do each tier.
    PERFORM set_config('enable_seqscan', 'off', true);
    PERFORM set_config('enable_bitmapscan', 'off', true);
    PERFORM set_config('enable_sort', 'off', true);
    v_part := ARRAY(
      SELECT w FROM public.internal_contact_search_walk(
        p_agency, -1, p_fold, p_terms, p_email_only, p_skip_phone, p_skip_email, v_need) w);
    PERFORM set_config('enable_seqscan', v_seq, true);
    PERFORM set_config('enable_bitmapscan', v_bitmap, true);
    PERFORM set_config('enable_sort', v_sort, true);
    IF cardinality(v_part) < v_need THEN
      v_part := ARRAY(SELECT r FROM unnest(v_part) r ORDER BY r.tier, r.created_at DESC, r.id);
      v_all := v_all || v_part;
      v_need := v_need - cardinality(v_part);
    ELSE
      FOR i IN 0 .. 2 LOOP
        EXIT WHEN v_need <= 0;
        v_part := public.internal_contact_search_tier_rows(
          p_agency, i, p_fold, p_terms, NULL, NULL, false, p_email_only, p_skip_phone, p_skip_email, v_need);
        v_all := v_all || v_part;
        v_need := v_need - coalesce(cardinality(v_part), 0);
      END LOOP;
    END IF;
  END IF;

  -- Tier 3: only what is left of the cap.
  IF v_need > 0 THEN
    v_part := public.internal_contact_search_tier_rows(
      p_agency, 3, p_fold, p_terms, NULL, v_key3,
      v_seen >= c_window AND v_hits[4] * 10 < v_seen AND v_cands[4] * 10 < v_seen,
      p_email_only, p_skip_phone, p_skip_email, v_need);
    v_all := v_all || v_part;
  END IF;

  -- One more than the cap was asked for: having it means more matched than the cap.
  v_total := coalesce(cardinality(v_all), 0);

  RETURN QUERY
  WITH numbered AS (
    SELECT u.id, u.created_at, u.search_doc, u.tier, u.rn
      FROM unnest(v_all) WITH ORDINALITY AS u(id, created_at, search_doc, tier, rn)
  ), scored AS MATERIALIZED (
    SELECT n.id, n.tier, n.created_at,
           -- Similarity (0 to 10000) orders the exact, prefix and word-start matches. A tier 3 match is a
           -- fragment from the middle of a word, where trigram similarity says little and a very common
           -- fragment would make every page score the whole cap: those are ordered by recency alone.
           -- It is measured against the fields (full name, company, email), not the whole document. Rows of
           -- a tier before the cursor's are not scored: they come before it whatever their score.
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
         v_total > p_cap
    FROM page pg
    JOIN public.contacts c ON c.id = pg.id
   WHERE c.agency_id = p_agency
   ORDER BY pg.tier, pg.sim DESC, pg.created_at DESC, pg.id;
  RETURN;
END
$$;

CREATE OR REPLACE FUNCTION app_contact_search(p_q text, p_after jsonb, p_limit integer)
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
  v_padded text[] := ARRAY[NULL, NULL, NULL, NULL, NULL]::text[];
  v_seg integer;
  v_after_phone text;
  v_after_email text;
  v_after_id uuid;
  v_after_tier integer;
  v_after_sim integer;
  v_after_created timestamptz;
  v_n integer := 0;
  v_used integer := 0;
  i integer;
BEGIN
  -- Who may read, and which agency: both from the transaction's settings, never from an argument. A malformed
  -- setting is not an agency or an actor: forbidden, like an empty one.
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
      RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'too_many_terms';
    END IF;
    -- A repeated term adds nothing to "every term occurs": the distinct terms only (order kept).
    FOR i IN 1 .. cardinality(v_terms) LOOP
      IF NOT (v_terms[i] = ANY (v_padded[1:v_used])) THEN
        v_used := v_used + 1;
        v_padded[v_used] := v_terms[i];
      END IF;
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
      v_agency, v_fold, v_padded, v_mode = 'email',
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
REVOKE ALL ON FUNCTION internal_contact_search_tier(text, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_has_all(text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_wordstart(text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_match(text, integer, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_idxcond(text, integer, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_sample(
  uuid, text, text[], text, text[], text[], boolean, text, text, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_probe(
  uuid, integer, text, text[], text, text[], boolean, text, text, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_walk(
  uuid, integer, text, text[], boolean, text, text, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_tier_rows(
  uuid, integer, text, text[], text, text[], boolean, boolean, text, text, integer
) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_ranked(
  uuid, text, text[], boolean, text, text, integer, integer, timestamptz, uuid, integer, integer
) FROM PUBLIC;
