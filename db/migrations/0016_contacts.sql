-- Contacts: the agency's people to message, as a searchable, indexed database. A contact is a name, a
-- phone number and optional details. It has NO consent and is NOT messageable: consent, suppression and
-- eligibility are separate records added by later migrations, and nothing here may be read as permission
-- to send. There is deliberately no consent, opt-in or status column.
--
-- Tenancy follows 0003: agency_id, forced row-level security with the actor-verified policies, no table
-- privilege for tt_app beyond column-level SELECT, no access at all for tt_system. Every write goes through
-- the app_contact_* functions in 0017.
--
-- Search design. tt_app never reads this table to search it: app_contact_search (0017) is a STABLE SECURITY
-- DEFINER function that derives the agency from the settings, requires internal_actor_access() to allow
-- reads, filters agency_id and deleted_at explicitly and returns only what tt_app may already read. Because
-- it runs as the table owner, its conditions are not bound by the leakproof rule that stops a row-level
-- security query from using a trigram index for a user's own LIKE (a LIKE is not leakproof; only a
-- superuser can mark a function so), so search can be a GIN trigram index over ONE generated, case-folded
-- search document (search_doc) instead of a prefix-only range scan:
--   * substring matching of every term, over first name, last name, company and email;
--   * case, accents and German sharp s are folded in ONE place, contact_fold() below, at write time and again
--     for the query, both in SQL, so the JavaScript and PostgreSQL case rules cannot disagree;
--   * phone and email exact and prefix lookups stay on btree indexes (text_pattern_ops).
-- The plan is checked in tenancy-contacts-scale.integration.test.ts (see docs/ARCHITECTURE.md section 6).

-- btree_gin lets one GIN index lead with agency_id, so a search never walks another agency's entries.
CREATE EXTENSION IF NOT EXISTS btree_gin;

-- Characters that must never be stored in a contact field, because they are invisible or break a
-- single-line value: C0 and C1 control characters (U+0000-U+001F, U+007F-U+009F, so also tab, line feed and
-- carriage return), the line and paragraph separators U+2028 and U+2029, zero-width characters (U+200B to
-- U+200D, U+2060, U+FEFF) and Unicode noncharacters (U+FDD0-U+FDEF and U+xFFFE, U+xFFFF of every plane). The
-- TypeScript twin is hasNoHiddenCharacters in packages/core/src/text.ts; a test compares both over every code
-- point. They are refused, not stripped: a name that contains one is not what the person meant to type.
CREATE FUNCTION contact_text_has_hidden(p_value text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_value ~ '[\u0001-\u001F\u007F-\u009F\u2028\u2029\u200B-\u200D\u2060\uFEFF\uFDD0-\uFDEF\uFFFE\uFFFF\U0001FFFE\U0001FFFF\U0002FFFE\U0002FFFF\U0003FFFE\U0003FFFF\U0004FFFE\U0004FFFF\U0005FFFE\U0005FFFF\U0006FFFE\U0006FFFF\U0007FFFE\U0007FFFF\U0008FFFE\U0008FFFF\U0009FFFE\U0009FFFF\U000AFFFE\U000AFFFF\U000BFFFE\U000BFFFF\U000CFFFE\U000CFFFF\U000DFFFE\U000DFFFF\U000EFFFE\U000EFFFF\U000FFFFE\U000FFFFF\U0010FFFE\U0010FFFF]'
$$;

-- Free-text contact fields (names, company): bidirectional control characters removed, whitespace trimmed,
-- empty means absent (NULL), a control, zero-width or noncharacter code point (contact_text_has_hidden) or
-- more than p_max characters is invalid_input. IMMUTABLE so the table CHECK
-- can use it; the functions in 0017 call it to store exactly what the CHECK accepts.
CREATE FUNCTION normalize_contact_text(p_value text, p_max integer) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v text;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  END IF;
  IF public.contact_text_has_hidden(p_value) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  v := regexp_replace(
         regexp_replace(p_value, E'[\u202A-\u202E\u2066-\u2069]', '', 'g'),
         '^[[:space:]]+|[[:space:]]+$', '', 'g');
  IF v = '' THEN
    RETURN NULL;
  END IF;
  IF char_length(v) > p_max THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  RETURN v;
END
$$;

-- Phone numbers that cannot be a person's phone. The rules are ONE data file, packages/core/src/phone/rules.json,
-- read by the TypeScript normaliser and embedded below as generated SQL; the unit test "phone-rules: the
-- migration embeds the generated SQL" fails when the two differ, and the integration test "phone-rules: 5,000
-- generated numbers get the same verdict from TypeScript and SQL" compares their decisions. Returns the
-- reason a stored E.164 number is refused, NULL when it is acceptable. Which +1 numbers are US is NOT
-- decided here (see docs/ARCHITECTURE.md section 6).
-- BEGIN GENERATED phone-rules
CREATE FUNCTION contact_phone_rejection(p_phone text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN p_phone IS NULL OR p_phone !~ '^\+1[0-9]{10}$' THEN 'invalid_format'
    WHEN substr(p_phone, 3, 1) IN ('0', '1') THEN 'invalid_area_code'
    WHEN substr(p_phone, 6, 1) IN ('0', '1') THEN 'invalid_exchange'
    WHEN substr(p_phone, 3, 3) ~ '^[2-9]11$' THEN 'service_area_code'
    WHEN substr(p_phone, 3, 3) IN ('555') THEN 'fictional_area_code'
    WHEN substr(p_phone, 3, 3) IN ('900', '976') THEN 'premium_rate'
    WHEN substr(p_phone, 3, 3) IN ('800', '833', '844', '855', '866', '877', '888') THEN 'toll_free'
    WHEN substr(p_phone, 3, 3) IN ('500', '521', '522', '523', '524', '525', '526', '527', '528', '529', '533', '544', '566', '577', '588', '700', '710') THEN 'non_geographic'
    WHEN substr(p_phone, 6, 3) ~ '^[2-9]11$' THEN 'service_exchange'
    WHEN substr(p_phone, 6, 3) IN ('976') THEN 'premium_rate'
    ELSE NULL
  END
$$;
-- END GENERATED phone-rules

-- US states, the District of Columbia and the territories that use the +1 plan, as two letters.
CREATE FUNCTION is_us_region(p_region text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_region IN (
    'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME',
    'MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI',
    'SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','AS','GU','MP','PR','VI')
$$;

-- The one place text is case-folded for search. Unicode NFD (so an accented letter becomes the letter plus a
-- combining mark), lower-case, the combining marks U+0300-U+036F removed, and the letters that do not
-- decompose mapped by hand: German sharp s to ss, and the stroked, dotless and ligature letters below. So
-- "Müller", "MÜLLER" and "muller" fold alike; "İsmail" (capital I with dot above), "ismail" and the
-- JavaScript lower-case "i̇smail" (i plus combining dot) fold alike; "Straße" and "STRASSE" fold alike; "Łuk"
-- and "łuk" fold alike. Needs a UTF-8 database (normalize() raises otherwise). No JavaScript lower-casing
-- takes part in search.
CREATE FUNCTION contact_fold(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT replace(replace(replace(translate(
           regexp_replace(lower(normalize(p_text, NFD)), '[\u0300-\u036F]', '', 'g'),
           'łøđı', 'lodi'), 'ß', 'ss'), 'æ', 'ae'), 'œ', 'oe')
$$;

CREATE TABLE contacts (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id  uuid        NOT NULL REFERENCES agencies (id),
  -- E.164, +1 only, and not a structurally non-recipient number (contact_phone_rejection). The application
  -- normalises (packages/core/src/phone); this CHECK is the backstop for every other way a row could arrive.
  phone_e164 text        NOT NULL CONSTRAINT contacts_phone_e164_check
                         CHECK (contact_phone_rejection(phone_e164) IS NULL),
  first_name text        CONSTRAINT contacts_first_name_check
                         CHECK (first_name IS NOT DISTINCT FROM normalize_contact_text(first_name, 100)),
  last_name  text        CONSTRAINT contacts_last_name_check
                         CHECK (last_name IS NOT DISTINCT FROM normalize_contact_text(last_name, 100)),
  -- Always lower-case ASCII (normalize_email).
  email      text CONSTRAINT contacts_email_check
                         CHECK (email IS NULL OR (email = normalize_email(email)
                                                  AND NOT contact_text_has_hidden(email))),
  company    text        CONSTRAINT contacts_company_check
                         CHECK (company IS NOT DISTINCT FROM normalize_contact_text(company, 200)),
  region     text        CONSTRAINT contacts_region_check CHECK (region IS NULL OR is_us_region(region)),
  source     text        NOT NULL CONSTRAINT contacts_source_check
                         CHECK (source IN ('manual', 'import', 'research_promotion', 'inbound')),
  created_by uuid        REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Soft delete: the row stays, the number can be added again, and every read filters on it.
  deleted_at timestamptz,
  -- The search document: first name, last name, "first last", company and email, each folded by
  -- contact_fold() (the email is already lower-case ASCII) and each between U+001F (unit separator) marks,
  -- which no contact field can hold (contact_text_has_hidden). A field is therefore recognisable inside the
  -- string: the marks around a value are an exact match, a mark before it is a prefix, a space before it a
  -- word start. Search ranks by those positions and filters with substring LIKE over the whole string.
  search_doc text        GENERATED ALWAYS AS (
                           E'\x1f' || contact_fold(coalesce(first_name, '')) ||
                           E'\x1f' || contact_fold(coalesce(last_name, '')) ||
                           E'\x1f' || contact_fold(btrim(coalesce(first_name, '') || ' ' || coalesce(last_name, ''))) ||
                           E'\x1f' || contact_fold(coalesce(company, '')) ||
                           E'\x1f' || coalesce(email, '') || E'\x1f') STORED
);

-- One live contact per number per agency; a soft-deleted number can be added again. text_pattern_ops makes
-- the same index serve the unique check, the equality lookup and the phone PREFIX search (LIKE '+1415%',
-- in phone order), so there is no second phone index (EXPLAIN checked in the scale test).
CREATE UNIQUE INDEX contacts_agency_phone_key ON contacts (agency_id, phone_e164 text_pattern_ops)
  WHERE deleted_at IS NULL;
-- Email exact and prefix lookups, in address order; id makes the order total for keyset pagination.
CREATE INDEX contacts_email_idx ON contacts (agency_id, email text_pattern_ops, id)
  WHERE deleted_at IS NULL AND email IS NOT NULL;
-- Substring search over the search document: a trigram GIN index whose first column is the agency.
CREATE INDEX contacts_search_idx ON contacts USING gin (agency_id, search_doc gin_trgm_ops)
  WHERE deleted_at IS NULL;
-- The default list: newest first. Both columns descend so the row comparison (created_at, id) < (...) of
-- keyset pagination is an index boundary, not a filter.
CREATE INDEX contacts_agency_created_idx ON contacts (agency_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;
-- Foreign keys and later maintenance: deleting an agency or a user must not scan the table, and the live
-- indexes above are partial, so soft-deleted rows need indexes of their own. Looking a row up by id uses the
-- primary key; finding an agency's rows or the rows past retention uses these two.
CREATE INDEX contacts_agency_id_idx ON contacts (agency_id, id);
CREATE INDEX contacts_created_by_idx ON contacts (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX contacts_deleted_at_idx ON contacts (deleted_at) WHERE deleted_at IS NOT NULL;

ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contacts FORCE ROW LEVEL SECURITY;

-- The same pair of policies as every other tenant table (0003), plus `deleted_at IS NULL` in what tt_app may
-- READ: a soft-deleted contact is not visible to the application role at all, whatever query it writes (the
-- repository's explicit filter is the second layer, not the only one). A row is visible to an ACTIVE member
-- of the current agency, or to the explicit read-only system actor; only a member passes INSERT, UPDATE,
-- DELETE. PII of deleted contacts stays in the table until a purge feature exists (an open item in
-- DEVELOPMENT_STATUS.md); only the definer functions and the owner can see those rows.
CREATE POLICY tenant_isolation ON contacts FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND deleted_at IS NULL
         AND (SELECT public.internal_actor_access()) = 'member')
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
              AND (SELECT public.internal_actor_access()) = 'member');
CREATE POLICY tenant_system_read ON contacts FOR SELECT TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND deleted_at IS NULL
         AND (SELECT public.internal_actor_access()) = 'system');
-- Definer functions run as the owner, which FORCE ROW LEVEL SECURITY also binds (see 0003).
CREATE POLICY owner_access ON contacts FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);

-- Read-only, column by column, so a column added later is unreadable until someone grants it.
GRANT SELECT (id, agency_id, phone_e164, first_name, last_name, email, company, region, source,
              created_by, created_at, updated_at, deleted_at)
  ON contacts TO tt_app;
REVOKE ALL ON FUNCTION contact_fold(text) FROM PUBLIC;
