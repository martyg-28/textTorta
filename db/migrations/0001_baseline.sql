-- Baseline: extensions only. Both are "trusted" extensions in PostgreSQL 13+, so a role with
-- CREATE on the database (the migration owner) can install them without superuser.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
