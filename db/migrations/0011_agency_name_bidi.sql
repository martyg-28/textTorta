-- Unicode bidirectional control characters (U+202A..U+202E embeddings and overrides, U+2066..U+2069
-- isolates) let a name reorder the text around it when it is displayed, which can make one agency look like
-- another. normalize_name() now removes them before trimming, so the table CHECK (name = normalize_name(name))
-- refuses them, and every function that writes a name stores it without them. The application rejects them
-- earlier, with a 400, in the shared string schema; this is the backstop for every other caller.
-- Migrations 0001-0010 are applied and unchanged; normalize_name() is replaced here (the functions that call
-- it look it up when they run).

CREATE OR REPLACE FUNCTION normalize_name(p_name text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT regexp_replace(
    regexp_replace(p_name, '[‪-‮⁦-⁩]', '', 'g'),
    '^[[:space:]]+|[[:space:]]+$', '', 'g')
$$;

-- Names stored before this migration are brought in line, so the CHECK still holds for every row.
UPDATE agencies SET name = normalize_name(name) WHERE name <> normalize_name(name);
