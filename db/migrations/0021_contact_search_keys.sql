-- Contact search, tiered (1 of 3): the IMMUTABLE functions the new search indexes are built on. This file
-- only creates functions; it takes no lock on `contacts` and the search of 0020 keeps working until 0023.
-- The indexes are built in 0022 without blocking writes, and 0023 switches app_contact_search over and drops
-- what the new design makes redundant (docs/ARCHITECTURE.md section 6).
--
-- Every function here is LANGUAGE sql with a standard (RETURN) body and NO `SET` clause. The body is parsed
-- when the function is created, so the names in it are bound then and cannot be redirected by a caller's
-- search_path; and without `SET` the planner can inline the function into the expression that calls it, so
-- an index expression costs what its operators cost, not a function call per row (the helpers of 0017 and
-- 0020 carried `SET search_path`, which prevents inlining).

-- The one place text is folded for search (it replaces contact_fold of 0017 and 0020, which 0023 drops):
-- compatibility decomposition (NFKD: full-width forms, ligatures, accented letters split into letter and
-- mark), lower case, combining marks U+0300-U+036F removed, the letters that do not decompose mapped by hand
-- (l with stroke, o with stroke, d with stroke, dotless i; sharp s as ss, ae and oe ligatures), and the
-- apostrophes ' U+2018 U+2019 U+02BC (U+FF07 decomposes to ') REMOVED, so "O'Brien", "O’Brien" and "obrien"
-- fold alike. Every run of white space then becomes one space and the ends are trimmed (decomposition and
-- removal can create both), the same for stored values and for queries, so "AB  CO", stored with two spaces,
-- is found by "AB  CO" and by "AB CO". A value made only of ASCII takes a short path that gives the same result (lower-casing A-Z
-- with translate, which does not depend on the database locale). The test "fold: the ASCII path and the full
-- path agree, and the new fold is the old one without apostrophes" compares them over every code point.
-- Not STRICT: a strict SQL function whose body is a CASE is not inlined; NULL gives NULL either way.
CREATE FUNCTION contact_search_fold(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN btrim(regexp_replace(
  CASE
    WHEN octet_length(p_text) = char_length(p_text)
      THEN translate(p_text, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ''', 'abcdefghijklmnopqrstuvwxyz')
    ELSE translate(
           replace(replace(replace(translate(
             regexp_replace(lower(normalize(p_text, NFKD)), '[̀-ͯ]', '', 'g'),
             U&'\0142\00F8\0111\0131', 'lodi'), U&'\00DF', 'ss'), U&'\00E6', 'ae'), U&'\0153', 'oe'),
           U&'''\2018\2019\02BC', '')
  END,
  '[[:space:]]+', ' ', 'g'));

-- The key a prefix index stores for one field: the folded value, cut at 64 characters so an index entry has
-- a fixed upper size whatever the field holds (a folded value can be several times longer than what was
-- typed). A query of up to 64 folded characters is answered from the key alone; a longer one is compared
-- with the whole folded value after the index has narrowed it to the rows that share its first 64.
CREATE FUNCTION contact_search_prefix(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN left(public.contact_search_fold(p_text), 64);

-- The full name as one value, "first last", or the one that is present.
CREATE FUNCTION contact_search_name(p_first text, p_last text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN btrim(coalesce(p_first, '') || ' ' || coalesce(p_last, ''));

-- The text a substring search looks in: folded first name, a space, folded last name, then company and email,
-- each after a U+001F mark, which no contact field and no query can hold (contact_text_has_hidden). A term
-- of a query has no space and no mark, so a term found in this text lies inside one word of one field.
CREATE FUNCTION contact_search_text(p_first text, p_last text, p_company text, p_email text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN coalesce(public.contact_search_fold(p_first), '') || ' ' ||
       coalesce(public.contact_search_fold(p_last), '') || E'\x1f' ||
       coalesce(public.contact_search_fold(p_company), '') || E'\x1f' ||
       coalesce(public.contact_search_fold(p_email), '');

-- Which of the 64 shards of its agency a contact is in: the low six bits of the last byte of its id. The id
-- is random (gen_random_uuid), so a shard is an even 1/64 sample of the agency whatever the data looks like.
CREATE FUNCTION contact_search_shard(p_id uuid) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN get_byte(uuid_send(p_id), 15) & 63;

-- What every substring key of one shard of one agency starts with: the whole agency id (22 characters of
-- base64) and the shard as two hex digits. No key of one agency equals a key of another.
CREATE FUNCTION contact_search_tag(p_agency uuid, p_shard integer) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN rtrim(encode(uuid_send(p_agency), 'base64'), '=') || lpad(to_hex(p_shard), 2, '0');

-- The substring keys of a text: the text cut into pieces of 3 characters, three times, starting at its
-- first, second and third character, each piece prefixed with p_tag. Every run of 3 characters of the text
-- is one of those pieces, so a text that contains a term of 3 or more characters has, among its keys, every
-- 3-character run of that term. (The pieces that span a space or a mark, and the one or two characters left
-- at the end of a pass, are keys no query asks for.) Only built-in functions written in C: about 20
-- microseconds a contact, measured, against 80 for a variant that respected word boundaries.
CREATE FUNCTION contact_search_grams(p_tag text, p_text text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN array_remove(string_to_array(replace(
         regexp_replace(p_text, '(.{1,3})', E'\x1e\\1', 'g') ||
         regexp_replace(substr(p_text, 2), '(.{1,3})', E'\x1e\\1', 'g') ||
         regexp_replace(substr(p_text, 3), '(.{1,3})', E'\x1e\\1', 'g'),
         E'\x1e', E'\x1e' || p_tag), E'\x1e'), '');

-- The predicate of the substring index of 0022, "the row is live", written as a function of its own. The other
-- indexes of `contacts` say `deleted_at IS NULL`; were the substring index to say the same, every one of them
-- would also apply to a probe (which names no column), and the planner was seen to pick one of them when the
-- table had no useful statistics, then compute the keys of EVERY contact of EVERY agency, once per shard.
-- plpgsql, so that it is not inlined back into `deleted_at IS NULL` and matches only the substring index.
CREATE FUNCTION contact_search_live(p_deleted_at timestamptz) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
BEGIN
  RETURN p_deleted_at IS NULL;
END
$$;

REVOKE ALL ON FUNCTION contact_search_live(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_fold(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_prefix(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_name(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_text(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_shard(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_tag(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION contact_search_grams(text, text) FROM PUBLIC;

-- tt_app MUST be able to execute every function the index expressions of 0022 are written with, although it
-- never calls one. PostgreSQL reads a table's index expressions once per session, inlining these functions
-- only if the role that is current AT THAT MOMENT may execute them, and keeps the result. Without this grant,
-- a pooled connection that had listed or read a contact (as tt_app) before its first search held expressions
-- that no longer matched the query inside app_contact_search (which runs as the owner and does inline): every
-- search on that connection then ran without its indexes, for seconds instead of milliseconds. They are pure
-- functions of their arguments and read no table. A new index function, or a new role that reads `contacts`,
-- needs the same grant (tenancy-contacts-stats.integration.test.ts checks).
GRANT EXECUTE ON FUNCTION contact_search_fold(text) TO tt_app;
GRANT EXECUTE ON FUNCTION contact_search_prefix(text) TO tt_app;
GRANT EXECUTE ON FUNCTION contact_search_name(text, text) TO tt_app;
GRANT EXECUTE ON FUNCTION contact_search_text(text, text, text, text) TO tt_app;
GRANT EXECUTE ON FUNCTION contact_search_shard(uuid) TO tt_app;
GRANT EXECUTE ON FUNCTION contact_search_tag(uuid, integer) TO tt_app;
GRANT EXECUTE ON FUNCTION contact_search_grams(text, text) TO tt_app;
