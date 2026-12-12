-- Contacts: the agency's people to message, as a searchable, indexed database. A contact is a name, a
-- phone number and optional details. It has NO consent and is NOT messageable: consent, suppression and
-- eligibility are separate records added by later migrations, and nothing here may be read as permission
-- to send. There is deliberately no consent, opt-in or status column.
--
-- Tenancy follows 0003: agency_id, forced row-level security with the actor-verified policies, no table
-- privilege for tt_app beyond column-level SELECT, no access at all for tt_system. Every write goes through
-- the app_contact_* functions in 0014.
--
-- btree_gin lets the trigram index lead with agency_id, so a name search touches only the agency's own
-- entries instead of every tenant's. It is a trusted extension (PostgreSQL 13+), like the two in 0001.
CREATE EXTENSION IF NOT EXISTS btree_gin;

-- Free-text contact fields (names, company): bidirectional control characters removed, whitespace trimmed,
-- empty means absent (NULL), longer than p_max characters is invalid_input. IMMUTABLE so the table CHECK
-- can use it; the functions in 0014 call it to store exactly what the CHECK accepts.
CREATE FUNCTION normalize_contact_text(p_value text, p_max integer) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v text;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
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

-- US states, the District of Columbia and the territories that use the +1 plan, as two letters.
CREATE FUNCTION is_us_region(p_region text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_region IN (
    'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME',
    'MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI',
    'SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','AS','GU','MP','PR','VI')
$$;

CREATE TABLE contacts (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id  uuid        NOT NULL REFERENCES agencies (id),
  -- E.164, North American numbering plan only. The application normalises (packages/core/src/phone); this
  -- CHECK is the backstop for every other way a row could arrive.
  phone_e164 text        NOT NULL CONSTRAINT contacts_phone_e164_check
                         CHECK (phone_e164 ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'),
  first_name text        CONSTRAINT contacts_first_name_check
                         CHECK (first_name IS NOT DISTINCT FROM normalize_contact_text(first_name, 100)),
  last_name  text        CONSTRAINT contacts_last_name_check
                         CHECK (last_name IS NOT DISTINCT FROM normalize_contact_text(last_name, 100)),
  email      text        CONSTRAINT contacts_email_check
                         CHECK (email IS NULL OR (email = normalize_email(email))),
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
  -- What the trigram index searches: first name, last name and company in one lower-case string.
  search_name text       GENERATED ALWAYS AS (
                           lower(coalesce(first_name, '') || ' ' || coalesce(last_name, '') || ' ' ||
                                 coalesce(company, ''))) STORED
);

-- One live contact per number per agency; a soft-deleted number can be added again.
CREATE UNIQUE INDEX contacts_agency_phone_key ON contacts (agency_id, phone_e164)
  WHERE deleted_at IS NULL;
-- Phone prefix search (LIKE '+1415%'), in index order.
CREATE INDEX contacts_phone_prefix_idx ON contacts (agency_id, phone_e164 text_pattern_ops)
  WHERE deleted_at IS NULL;
-- Name and company search: substring match and similarity ranking.
CREATE INDEX contacts_search_name_trgm_idx ON contacts USING gin (agency_id, search_name gin_trgm_ops)
  WHERE deleted_at IS NULL;
-- Email prefix search. Addresses are stored lower-case already (normalize_email); lower() keeps the query
-- correct for any other writer, COLLATE "C" makes the order bytewise so LIKE 'prefix%' and the keyset
-- comparison both use the index under any database locale, and id makes the order total.
CREATE INDEX contacts_email_prefix_idx ON contacts (agency_id, (lower(email) COLLATE "C"), id)
  WHERE deleted_at IS NULL AND email IS NOT NULL;
-- The default list: newest first. Both columns descend so the row comparison (created_at, id) < (...) of
-- keyset pagination is an index boundary, not a filter.
CREATE INDEX contacts_agency_created_idx ON contacts (agency_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contacts FORCE ROW LEVEL SECURITY;

-- The same pair of policies as every other tenant table (0003): a row is visible to an ACTIVE member of the
-- current agency, or to the explicit read-only system actor; only a member passes INSERT, UPDATE, DELETE.
CREATE POLICY tenant_isolation ON contacts FOR ALL TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'member')
  WITH CHECK (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
              AND (SELECT public.internal_actor_access()) = 'member');
CREATE POLICY tenant_system_read ON contacts FOR SELECT TO tt_app
  USING (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
         AND (SELECT public.internal_actor_access()) = 'system');
-- Definer functions run as the owner, which FORCE ROW LEVEL SECURITY also binds (see 0003).
CREATE POLICY owner_access ON contacts FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);

-- Read-only, column by column, so a column added later is unreadable until someone grants it.
GRANT SELECT (id, agency_id, phone_e164, first_name, last_name, email, company, region, source,
              created_by, created_at, updated_at, deleted_at, search_name)
  ON contacts TO tt_app;
