-- migrate:no-transaction
-- Contact search, tiered (2 of 3): the indexes of the new search, built with CREATE INDEX CONCURRENTLY, which
-- does not block inserts, updates or deletes on `contacts` while it runs (it takes SHARE UPDATE EXCLUSIVE and
-- waits for transactions that started before it). A plain CREATE INDEX of the substring index alone held
-- writes for about 20 s on 320,000 contacts; this file holds none. The search of 0020 keeps answering until
-- 0023 switches over.
--
-- This file runs outside a transaction, one statement per `-- migrate:statement` part
-- (packages/core/src/migrate). It can be run again after a failure: an index an interrupted build left
-- INVALID is dropped first, and a valid one is kept (IF NOT EXISTS). 0023 refuses to switch unless all five
-- are valid.
--
-- All five lead with the agency (the four btrees by column, the substring index inside every key), are
-- partial on live rows (the substring index says so with contact_search_live, see 0021), and compare text byte by byte (COLLATE "C"), so a prefix is a range of the index
-- whatever the database's locale is.

DO $$
DECLARE
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['contacts_search_name_idx', 'contacts_search_last_idx',
                                'contacts_search_company_idx', 'contacts_search_email_idx',
                                'contacts_search_grams_idx'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i
                WHERE i.indexrelid = pg_catalog.to_regclass('public.' || v_name) AND NOT i.indisvalid) THEN
      EXECUTE pg_catalog.format('DROP INDEX public.%I', v_name);
    END IF;
  END LOOP;
END
$$;

-- migrate:statement
-- Prefix of the full name ("first last", or the one that is present).
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_search_name_idx ON contacts
  (agency_id, (contact_search_prefix(contact_search_name(first_name, last_name)) COLLATE "C"), id)
  WHERE deleted_at IS NULL;

-- migrate:statement
-- Prefix of the last name, for the contacts whose full name does not start with it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_search_last_idx ON contacts
  (agency_id, (contact_search_prefix(last_name) COLLATE "C"), id)
  WHERE deleted_at IS NULL AND first_name IS NOT NULL AND last_name IS NOT NULL;

-- migrate:statement
-- Prefix of the company.
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_search_company_idx ON contacts
  (agency_id, (contact_search_prefix(company) COLLATE "C"), id)
  WHERE deleted_at IS NULL AND company IS NOT NULL;

-- migrate:statement
-- Prefix of the email address (and the exact address: the shortest key of a prefix sorts first). It takes
-- over from contacts_email_idx of 0017, which 0023 drops.
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_search_email_idx ON contacts
  (agency_id, (contact_search_prefix(email) COLLATE "C"), id)
  WHERE deleted_at IS NULL AND email IS NOT NULL;

-- migrate:statement
-- Substring candidates: one key per 3 characters of the folded text, every key prefixed with the agency and
-- one of 64 shards of it (0021). A probe names one agency and one shard in every key it asks for, so it reads
-- only that agency's entries, at most 1/64 of them per key. fastupdate stays on: a write appends its keys to
-- the pending list (4 MB by default) and they are merged in bulk, which measured +98 microseconds a row
-- against +190 to +270 with it off.
CREATE INDEX CONCURRENTLY IF NOT EXISTS contacts_search_grams_idx ON contacts USING gin
  ((contact_search_grams(contact_search_tag(agency_id, contact_search_shard(id)),
                         contact_search_text(first_name, last_name, company, email)) COLLATE "C"))
  WITH (fastupdate = on)
  WHERE contact_search_live(deleted_at);
