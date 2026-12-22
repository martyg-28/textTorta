-- Contact search, tiered (3 of 3): app_contact_search is replaced by a search whose work is bounded by
-- constants, and what the search of 0017-0020 needed and this one does not is dropped.
--
-- What a search returns, in this order (docs/ARCHITECTURE.md section 6):
--   part 0  phone numbers that start with the digits typed (only for a query made of digits and phone
--           punctuation), in number order. Complete. Index: contacts_agency_phone_key.
--           Such a query is also searched as text in parts 1 and 2: part 1 as it was typed and then, when
--           that differs, as the digits run together; part 2 for the digits run together.
--   part 1  contacts one of whose fields STARTS with the whole folded query: the full name, then the last
--           name, then the company, then the email address; inside a field in the order of the folded
--           value (so the exact value comes first), then id. Complete: every such contact is returned,
--           page after page. Indexes: the four contacts_search_*_idx btrees of 0022. A contact that matches
--           in two fields is returned once, in the first.
--   part 2  contacts in which every term of the query (any number of terms) occurs somewhere in name,
--           company or email and that are not in parts 0 and 1, newest first. BEST EFFORT: the search looks at no more than 2,000
--           candidates from contacts_search_grams_idx. When there are more, or when no term has the 3
--           characters the index needs ("- -", "ex ex", "a b"), `partial` is true: part 2 may be missing
--           contacts, or was not looked at.
--
-- The bounds, all constants that do not depend on how many contacts the agency holds or how many match:
--   part 0  one index range scan, in index order, of at most p_limit + 1 rows;
--   part 1  at most 2,000 index rows examined per call, in chunks of 250, over the four btrees (read twice
--           for a punctuated digit query). The rows
--           examined and not returned are the ones already returned for an earlier field. When the 2,000 are
--           used up before the page is full, the page is returned short (possibly empty) with a cursor that
--           continues the scan;
--   part 2  64 index probes (one per shard), each for at most 8 keys, stopped after 2,001 candidates, each
--           of which is then checked against the terms themselves. A probe reads the entries of ONE shard
--           of ONE agency for those keys: at most 1/64 of the agency's contacts that hold the key. That is
--           the one cost that still grows with the agency, at 1/64 of the rate at which the matches grow (a
--           bitmap index scan cannot stop early): about 3,100 entries for a key that every one of 200,000
--           contacts holds.
-- No statement here sorts, counts or scans all matches. The range scans of parts 0 and 1 run in a function
-- with three planner SET clauses, so that "in index order, stopped by the LIMIT" is not a cost-based choice
-- (see internal_contact_search_scan); nothing sets or restores a setting by hand.
--
-- The result is ONE row: `items` (a JSON array of contacts, at most p_limit), `next_cursor` (NULL after the
-- last page) and `partial`. The flags are columns of their own; nothing is read off the first contact.
--
-- Locks: this file takes ACCESS EXCLUSIVE on `contacts` only for catalog changes (DROP COLUMN of the two
-- generated columns, which does not rewrite the table, and DROP INDEX). Measured on 320,000 contacts: the
-- whole file runs in well under a second. The indexes were built in 0022 without blocking writes.
--
-- Dropped: the generated columns search_doc and search_key (and with them the trigram index
-- contacts_search_idx), contacts_agency_created_id_idx (only the ranked search of 0020 used it; the list
-- uses contacts_agency_created_idx), contacts_email_idx (contacts_search_email_idx of 0022 serves exact and
-- prefix email lookups), contact_fold, contact_search_doc, contact_search_key (their `SET search_path`
-- prevented inlining; contact_search_fold of 0021 replaces them), and every internal_contact_search_*
-- function and type of 0019 and 0020.

DO $$
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_index i
       WHERE i.indisvalid AND i.indrelid = 'public.contacts'::regclass
         AND i.indexrelid IN (pg_catalog.to_regclass('public.contacts_search_name_idx'),
                              pg_catalog.to_regclass('public.contacts_search_last_idx'),
                              pg_catalog.to_regclass('public.contacts_search_company_idx'),
                              pg_catalog.to_regclass('public.contacts_search_email_idx'),
                              pg_catalog.to_regclass('public.contacts_search_grams_idx'))) <> 5 THEN
    RAISE EXCEPTION 'the contact search indexes of migration 0022 are missing or invalid: run 0022 again';
  END IF;
END
$$;

DROP FUNCTION app_contact_search(text, jsonb, integer);
DROP FUNCTION internal_contact_search_ranked(
  uuid, text, text[], boolean, text, text, integer, integer, timestamptz, uuid, integer, integer);
DROP FUNCTION internal_contact_search_tier_rows(
  uuid, integer, text, text[], text, text[], boolean, boolean, text, text, integer);
DROP FUNCTION internal_contact_search_walk(uuid, integer, text, text[], boolean, text, text, integer);
DROP FUNCTION internal_contact_search_probe(
  uuid, integer, text, text[], text, text[], boolean, text, text, integer);
DROP FUNCTION internal_contact_search_sample(uuid, text, text[], text, text[], text[], boolean, text, text, integer);
DROP FUNCTION internal_contact_search_idxcond(text, integer, text, text[]);
DROP FUNCTION internal_contact_search_match(text, integer, text, text[]);
DROP FUNCTION internal_contact_search_wordstart(text, text[]);
DROP FUNCTION internal_contact_search_has_all(text, text[]);
DROP FUNCTION internal_contact_search_tier(text, text, text[]);
DROP FUNCTION internal_contact_search_phone(uuid, text, text, integer);
DROP FUNCTION internal_contact_search_email(uuid, text, text, text, uuid, integer);
DROP TYPE contact_search_cand;
DROP TYPE contact_search_row;

DROP INDEX contacts_agency_created_id_idx;
DROP INDEX contacts_email_idx;
ALTER TABLE contacts DROP COLUMN search_key, DROP COLUMN search_doc;
DROP FUNCTION contact_search_key(text);
DROP FUNCTION contact_search_doc(text, text, text, text);
DROP FUNCTION contact_fold(text);

-- The field of part 1 a contact belongs to for the folded query p_q: 0 full name, 1 last name, 2 company,
-- 3 email, NULL when none of them starts with it. The first that matches wins, which is what makes a
-- contact appear once.
CREATE FUNCTION internal_contact_search_field(
  p_first text, p_last text, p_company text, p_email text, p_q text
) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE
  WHEN starts_with(public.contact_search_fold(public.contact_search_name(p_first, p_last)), p_q) THEN 0
  WHEN p_first IS NOT NULL AND starts_with(public.contact_search_fold(p_last), p_q) THEN 1
  WHEN starts_with(public.contact_search_fold(p_company), p_q) THEN 2
  WHEN starts_with(public.contact_search_fold(p_email), p_q) THEN 3
END;

-- The keys a probe of one shard asks for: the 3-character pieces of the query's terms, tagged like the keys
-- of that shard of that agency (0021).
CREATE FUNCTION internal_contact_search_keys(p_agency uuid, p_shard integer, p_grams text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN (SELECT array_agg(public.contact_search_tag(p_agency, p_shard) || g) FROM unnest(p_grams) AS g);

-- A contact as the API layer reads it. Timestamps are text with microseconds, in UTC.
CREATE FUNCTION internal_contact_search_item(c contacts) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE
RETURN jsonb_build_object(
  'id', c.id, 'phone_e164', c.phone_e164, 'first_name', c.first_name, 'last_name', c.last_name,
  'email', c.email, 'company', c.company, 'region', c.region, 'source', c.source,
  'created_by', c.created_by,
  'created_at', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'updated_at', to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));

-- One chunk of part 0 or 1: the next p_limit live contacts of p_agency, in (key, id) order after (p_after,
-- p_after_id), whose key for field p_field (-1 phone number, 0 full name, 1 last name, 2 company, 3 email)
-- lies in [p_lo, p_hi). Each branch is one range scan of one btree, read in index order and stopped by the
-- LIMIT: the expression, the collation and the WHERE clause repeat the index definition.
--
-- The three SET clauses make that plan the only one the planner considers at its real cost. Without them the
-- choice between "walk the index in order and stop" and "collect every match with a bitmap, then sort" is
-- made on estimated cost, and it was seen to flip to the second (work proportional to the matches) when
-- ANOTHER agency's rows changed the table's statistics. A function's SET clause is applied and restored by
-- PostgreSQL itself, on every exit path; nothing here sets or restores a setting by hand.
CREATE FUNCTION internal_contact_search_scan(
  p_agency uuid, p_field integer, p_lo text, p_hi text, p_after text, p_after_id uuid, p_limit integer
) RETURNS TABLE (k text, c contacts)
LANGUAGE plpgsql STABLE
SET enable_bitmapscan = off
SET enable_seqscan = off
SET enable_sort = off AS $$
BEGIN
  IF p_field = -1 THEN
    -- The unique index (agency_id, phone_e164 text_pattern_ops) of live contacts; p_after_id is not used.
    RETURN QUERY
      SELECT t.phone_e164, t
        FROM public.contacts t
       WHERE t.agency_id = p_agency AND t.deleted_at IS NULL
         AND t.phone_e164 ~>=~ p_lo AND t.phone_e164 ~<~ p_hi AND t.phone_e164 ~>~ p_after
       ORDER BY t.phone_e164 USING ~<~
       LIMIT p_limit;
  ELSIF p_field = 0 THEN
    RETURN QUERY
      SELECT public.contact_search_prefix(public.contact_search_name(t.first_name, t.last_name)) COLLATE "C", t
        FROM public.contacts t
       WHERE t.agency_id = p_agency AND t.deleted_at IS NULL
         AND public.contact_search_prefix(public.contact_search_name(t.first_name, t.last_name)) COLLATE "C" >= p_lo
         AND public.contact_search_prefix(public.contact_search_name(t.first_name, t.last_name)) COLLATE "C" < p_hi
         AND (public.contact_search_prefix(public.contact_search_name(t.first_name, t.last_name)) COLLATE "C", t.id)
             > (p_after, p_after_id)
       ORDER BY public.contact_search_prefix(public.contact_search_name(t.first_name, t.last_name)) COLLATE "C", t.id
       LIMIT p_limit;
  ELSIF p_field = 1 THEN
    RETURN QUERY
      SELECT public.contact_search_prefix(t.last_name) COLLATE "C", t
        FROM public.contacts t
       WHERE t.agency_id = p_agency AND t.deleted_at IS NULL
         AND t.first_name IS NOT NULL AND t.last_name IS NOT NULL
         AND public.contact_search_prefix(t.last_name) COLLATE "C" >= p_lo
         AND public.contact_search_prefix(t.last_name) COLLATE "C" < p_hi
         AND (public.contact_search_prefix(t.last_name) COLLATE "C", t.id) > (p_after, p_after_id)
       ORDER BY public.contact_search_prefix(t.last_name) COLLATE "C", t.id
       LIMIT p_limit;
  ELSIF p_field = 2 THEN
    RETURN QUERY
      SELECT public.contact_search_prefix(t.company) COLLATE "C", t
        FROM public.contacts t
       WHERE t.agency_id = p_agency AND t.deleted_at IS NULL AND t.company IS NOT NULL
         AND public.contact_search_prefix(t.company) COLLATE "C" >= p_lo
         AND public.contact_search_prefix(t.company) COLLATE "C" < p_hi
         AND (public.contact_search_prefix(t.company) COLLATE "C", t.id) > (p_after, p_after_id)
       ORDER BY public.contact_search_prefix(t.company) COLLATE "C", t.id
       LIMIT p_limit;
  ELSE
    RETURN QUERY
      SELECT public.contact_search_prefix(t.email) COLLATE "C", t
        FROM public.contacts t
       WHERE t.agency_id = p_agency AND t.deleted_at IS NULL AND t.email IS NOT NULL
         AND public.contact_search_prefix(t.email) COLLATE "C" >= p_lo
         AND public.contact_search_prefix(t.email) COLLATE "C" < p_hi
         AND (public.contact_search_prefix(t.email) COLLATE "C", t.id) > (p_after, p_after_id)
       ORDER BY public.contact_search_prefix(t.email) COLLATE "C", t.id
       LIMIT p_limit;
  END IF;
END
$$;

-- Part 2. One row per contact returned, or one row with c NULL when there is none; n is the number of
-- candidates looked at (p_budget + 1 means there were more). The candidates come from at most 64 probes of
-- contacts_search_grams_idx and are cut at p_budget + 1 before anything is checked or sorted; a candidate
-- is then kept when it is live, of this agency, holds every term (p_terms, any number of them), is not a
-- contact of part 1 (p_folds: one or two folded queries) or part 0 (p_phone), and comes after the cursor.
--
-- The probe must use contacts_search_grams_idx whatever the planner believes about the table: any other plan
-- computes the keys of every contact of every agency, once per shard. contact_search_live (0021) makes that
-- index the only one the probe's conditions apply to, and the SET clauses rule out reading the table or a whole
-- btree instead.
CREATE FUNCTION internal_contact_search_substring(
  p_agency uuid, p_grams text[], p_terms text[], p_folds text[], p_phone text,
  p_after_created timestamptz, p_after_id uuid, p_budget integer, p_limit integer
) RETURNS TABLE (n bigint, c contacts)
LANGUAGE sql STABLE
SET enable_seqscan = off
SET enable_indexscan = off
SET enable_indexonlyscan = off AS $$
  WITH cand AS MATERIALIZED (
    SELECT x.c
      FROM generate_series(0, 63) AS s(n)
     CROSS JOIN LATERAL (
       SELECT c
         FROM public.contacts c
        WHERE (public.contact_search_grams(
                 public.contact_search_tag(c.agency_id, public.contact_search_shard(c.id)),
                 public.contact_search_text(c.first_name, c.last_name, c.company, c.email)) COLLATE "C")
              @> public.internal_contact_search_keys(p_agency, s.n, p_grams)
          AND public.contact_search_live(c.deleted_at)
       OFFSET 0) x
     LIMIT p_budget + 1
  )
  SELECT t.n, v.c
    FROM (SELECT count(*) AS n FROM cand) t
    LEFT JOIN LATERAL (
      SELECT k.c
        FROM cand k
       CROSS JOIN LATERAL (
         SELECT public.contact_search_text((k.c).first_name, (k.c).last_name, (k.c).company, (k.c).email) AS d
         OFFSET 0) x
       WHERE (k.c).agency_id = p_agency AND (k.c).deleted_at IS NULL
         AND position(p_terms[1] IN x.d) > 0
         AND (cardinality(p_terms) = 1
              OR NOT EXISTS (SELECT 1 FROM unnest(p_terms) AS u(t) WHERE position(u.t IN x.d) = 0))
         AND public.internal_contact_search_field(
               (k.c).first_name, (k.c).last_name, (k.c).company, (k.c).email, p_folds[1]) IS NULL
         AND (p_folds[2] IS NULL OR public.internal_contact_search_field(
               (k.c).first_name, (k.c).last_name, (k.c).company, (k.c).email, p_folds[2]) IS NULL)
         AND (p_phone IS NULL OR NOT starts_with((k.c).phone_e164, p_phone))
         AND (p_after_id IS NULL OR (k.c).created_at < p_after_created
              OR ((k.c).created_at = p_after_created AND (k.c).id > p_after_id))
       ORDER BY (k.c).created_at DESC, (k.c).id
       LIMIT p_limit) v ON true
$$;

CREATE FUNCTION app_contact_search(p_q text, p_after jsonb, p_limit integer)
RETURNS TABLE (items jsonb, next_cursor jsonb, partial boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  c_budget CONSTANT integer := 2000;  -- part 2: candidates looked at
  c_scan CONSTANT integer := 2000;    -- part 1: index rows examined per call
  c_chunk CONSTANT integer := 250;
  c_nil CONSTANT uuid := '00000000-0000-0000-0000-000000000000';
  v_agency uuid;
  v_q text;
  v_nq text;
  v_fold text;
  v_phone text;                       -- '+1' and the digits typed, in phone mode
  v_digits text;
  v_national text;
  v_texts text[];                     -- what part 1 searches for: the folded query, then its digits
  v_text text;
  v_field integer;
  v_terms text[];
  v_grams text[];
  v_seg integer;
  v_after_phone text;
  v_after_f integer;
  v_after_v text;
  v_after_id uuid;
  v_after_created timestamptz;
  v_items jsonb[] := ARRAY[]::jsonb[];
  v_have integer := 0;
  v_more boolean := false;            -- a contact beyond the page was seen
  v_stop boolean := false;            -- part 1 used up c_scan
  v_cur jsonb;                        -- the cursor after the last contact of the page
  v_next jsonb;
  v_partial boolean := false;
  v_qk text;
  v_pos_v text;
  v_pos_id uuid;
  v_scanned integer := 0;
  v_n integer;
  f integer;
  r record;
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
  IF char_length(v_q) > 200 OR public.contact_text_has_hidden(v_q) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v_fold := public.contact_search_fold(v_q);
  v_texts := ARRAY[v_fold];

  -- Phone prefix: only digits and phone punctuation, at least 3 digits after one leading country code 1. The
  -- test is made on the compatibility form of the query, so full-width digits and brackets count as digits
  -- and brackets.
  v_nq := normalize(v_q, NFKC);
  IF v_nq ~ '^[0-9[:space:]().+-]+$' AND v_nq ~ '[0-9]' THEN
    v_digits := regexp_replace(v_nq, '[^0-9]', '', 'g');
    v_national := CASE WHEN left(v_digits, 1) = '1' THEN substr(v_digits, 2) ELSE v_digits END;
    IF char_length(v_national) >= 3 THEN
      v_phone := '+1' || v_national;
      -- The digits are searched as text too: after the query as typed ("702-555" may be in a company name),
      -- the digits run together ("7025551234" in an email address).
      IF v_digits <> v_fold THEN
        v_texts := v_texts || v_digits;
      END IF;
    END IF;
  END IF;

  IF v_phone IS NULL AND char_length(replace(v_fold, ' ', '')) < 2 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'query_too_short';
  END IF;

  -- The terms of part 2: the digits of a phone query, else the distinct words, in the order typed. There is no
  -- limit on their number beyond the length of the query: the index is asked for at most 8 keys whatever it
  -- is, and each of the bounded candidates is checked against every term.
  IF v_phone IS NOT NULL THEN
    v_terms := ARRAY[v_digits];
  ELSE
    SELECT array_agg(u.t ORDER BY u.o) INTO v_terms
      FROM (SELECT w.t, min(w.o) AS o
              FROM unnest(string_to_array(v_fold, ' ')) WITH ORDINALITY AS w(t, o) GROUP BY w.t) u;
  END IF;
  -- The keys part 2 asks the index for: of every term of 3 or more characters, the pieces of 3 that cover
  -- it (every third position, and the last), at most 8 in all, the longest terms first.
  SELECT array_agg(DISTINCT q.g) INTO v_grams
    FROM (SELECT substr(w.t, i.i, 3) AS g
            FROM unnest(v_terms) AS w(t)
           CROSS JOIN LATERAL generate_series(1, char_length(w.t) - 2) AS i(i)
           WHERE (i.i - 1) % 3 = 0 OR i.i = char_length(w.t) - 2
           ORDER BY char_length(w.t) DESC, w.t COLLATE "C", i.i
           LIMIT 8) q;

  -- The cursor of the previous page: which part it was in and its sort key. Anything else is invalid_input.
  IF p_after IS NOT NULL THEN
    BEGIN
      IF jsonb_typeof(p_after) <> 'object' OR jsonb_typeof(p_after -> 's') <> 'number' THEN
        RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
      END IF;
      v_seg := (p_after ->> 's')::integer;
      IF v_seg = 0 AND v_phone IS NOT NULL AND jsonb_typeof(p_after -> 'p') = 'string'
         AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_after) k) = ARRAY['p', 's'] THEN
        v_after_phone := p_after ->> 'p';
        IF v_after_phone !~ '^\+1[0-9]{10}$' THEN
          RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
        END IF;
      ELSIF v_seg = 1 AND jsonb_typeof(p_after -> 'f') = 'number'
            AND jsonb_typeof(p_after -> 'v') = 'string' AND jsonb_typeof(p_after -> 'i') = 'string'
            AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_after) k)
                = ARRAY['f', 'i', 's', 'v'] THEN
        v_after_f := (p_after ->> 'f')::integer;
        v_after_v := p_after ->> 'v';
        v_after_id := (p_after ->> 'i')::uuid;
        IF v_after_f NOT BETWEEN 0 AND 4 * cardinality(v_texts) - 1 OR char_length(v_after_v) > 64 THEN
          RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
        END IF;
      ELSIF v_seg = 2 AND v_grams IS NOT NULL AND jsonb_typeof(p_after -> 'c') = 'string'
            AND jsonb_typeof(p_after -> 'i') = 'string'
            AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_after) k) = ARRAY['c', 'i', 's'] THEN
        IF p_after ->> 'c' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$' THEN
          RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
        END IF;
        v_after_created := (p_after ->> 'c')::timestamptz;
        v_after_id := (p_after ->> 'i')::uuid;
      ELSE
        RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
      END IF;
    EXCEPTION WHEN data_exception THEN
      RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
    END;
  END IF;

  -- Part 0: the phone numbers that start with the digits, a range of the unique phone index.
  IF v_phone IS NOT NULL AND coalesce(v_seg, 0) = 0 THEN
    -- ':' is the character after '9': the numbers that start with the digits are the range [v_phone, v_phone:).
    FOR r IN
      SELECT s.c
        FROM public.internal_contact_search_scan(
               v_agency, -1, v_phone, v_phone || ':', coalesce(v_after_phone, ''), c_nil, p_limit + 1) s
    LOOP
      IF v_have = p_limit THEN
        v_more := true;
        EXIT;
      END IF;
      v_items := v_items || public.internal_contact_search_item(r.c);
      v_have := v_have + 1;
      v_cur := jsonb_build_object('s', 0, 'p', (r.c).phone_e164);
    END LOOP;
  END IF;

  -- Part 1: the contacts one of whose fields starts with the whole query, field after field.
  -- f numbers the (query, field) pairs: f / 4 is the query of v_texts, f % 4 the field.
  IF NOT v_more AND coalesce(v_seg, 0) <= 1 THEN
    FOR f IN coalesce(v_after_f, 0) .. 4 * cardinality(v_texts) - 1 LOOP
      v_text := v_texts[f / 4 + 1];
      v_field := f % 4;
      v_qk := left(v_text, 64);
      IF f = v_after_f THEN
        v_pos_v := v_after_v;
        v_pos_id := v_after_id;
      ELSE
        v_pos_v := v_qk;
        v_pos_id := c_nil;
      END IF;
      LOOP
        v_n := 0;
        FOR r IN
          SELECT s.k, s.c
            FROM public.internal_contact_search_scan(
                   v_agency, v_field, v_qk, v_qk || chr(1114111), v_pos_v, v_pos_id, c_chunk) s
        LOOP
          v_n := v_n + 1;
          IF public.internal_contact_search_field(
               (r.c).first_name, (r.c).last_name, (r.c).company, (r.c).email, v_text) = v_field
             -- A contact found for the query as typed is not returned again for its digits.
             AND (f < 4 OR public.internal_contact_search_field(
               (r.c).first_name, (r.c).last_name, (r.c).company, (r.c).email, v_fold) IS NULL)
             AND (v_phone IS NULL OR NOT starts_with((r.c).phone_e164, v_phone)) THEN
            IF v_have = p_limit THEN
              v_more := true;
              EXIT;
            END IF;
            v_items := v_items || public.internal_contact_search_item(r.c);
            v_have := v_have + 1;
            v_cur := jsonb_build_object('s', 1, 'f', f, 'v', r.k, 'i', (r.c).id);
          END IF;
          v_pos_v := r.k;
          v_pos_id := (r.c).id;
        END LOOP;
        v_scanned := v_scanned + v_n;
        EXIT WHEN v_more OR v_n < c_chunk;
        IF v_scanned >= c_scan THEN
          v_stop := true;
          v_next := jsonb_build_object('s', 1, 'f', f, 'v', v_pos_v, 'i', v_pos_id);
          EXIT;
        END IF;
      END LOOP;
      EXIT WHEN v_more OR v_stop;
    END LOOP;
  END IF;

  -- Part 2: best effort. Run even when the page is already full (for 0 or 1 contact), because `partial`
  -- describes the whole result and must read the same on every page.
  IF v_grams IS NULL THEN
    v_partial := true;
  ELSE
    FOR r IN
      SELECT s.n, s.c
        FROM public.internal_contact_search_substring(
               v_agency, v_grams, v_terms, v_texts, v_phone,
               CASE WHEN v_seg = 2 THEN v_after_created END, CASE WHEN v_seg = 2 THEN v_after_id END,
               c_budget, CASE WHEN v_more OR v_stop THEN 0 ELSE p_limit - v_have + 1 END) s
    LOOP
      v_partial := r.n > c_budget;
      CONTINUE WHEN r.c IS NULL;
      IF v_have = p_limit THEN
        v_more := true;
        EXIT;
      END IF;
      v_items := v_items || public.internal_contact_search_item(r.c);
      v_have := v_have + 1;
      v_cur := jsonb_build_object(
        's', 2, 'c', to_char((r.c).created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'i', (r.c).id);
    END LOOP;
  END IF;

  IF v_more THEN
    v_next := v_cur;
  END IF;
  items := to_jsonb(v_items);
  next_cursor := v_next;
  partial := v_partial;
  RETURN NEXT;
END
$$;

-- Privileges --------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION internal_contact_search_field(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_keys(uuid, integer, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_item(contacts) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_scan(uuid, integer, text, text, text, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_contact_search_substring(
  uuid, text[], text[], text[], text, timestamptz, uuid, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_contact_search(text, jsonb, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_contact_search(text, jsonb, integer) TO tt_app;
