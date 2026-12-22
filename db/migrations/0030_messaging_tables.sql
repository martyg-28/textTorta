-- Messaging tables. Every table is agency-scoped with forced row-level security and the same pair of tt_app
-- policies as the tenancy tables (0003): read/write for an active member, read-only for the system actor.
-- tt_app gets SELECT only; every write goes through the functions in 0031 (tenant) and 0032 (system).
-- Composite foreign keys (agency_id, id) make a row that points into another agency impossible.
-- Numbers 0017 to 0029 are reserved for another branch.

-- Per-agency messaging settings. No row means: not approved, default help text. sending_approved is a
-- compliance gate: no runtime role can write it (an operator sets it as the database owner).
CREATE TABLE agency_messaging (
  agency_id        uuid        PRIMARY KEY REFERENCES agencies (id),
  sending_approved boolean     NOT NULL DEFAULT false,
  help_text        text        CHECK (char_length(help_text) BETWEEN 1 AND 640),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- status: ordering (reserved, provider call in flight), pending (ordered, provider not finished),
-- active, failed.
CREATE TABLE phone_numbers (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid        NOT NULL REFERENCES agencies (id),
  e164         text        NOT NULL CHECK (e164 ~ '^\+[1-9][0-9]{7,14}$'),
  provider     text        NOT NULL CHECK (provider IN ('telnyx', 'sandbox')),
  provider_ref text,
  status       text        NOT NULL CHECK (status IN ('ordering', 'pending', 'active', 'failed')),
  ordered_by   uuid        NOT NULL REFERENCES users (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agency_id, id)
);
-- One owner per real number, across all agencies.
CREATE UNIQUE INDEX phone_numbers_e164_key ON phone_numbers (e164) WHERE status <> 'failed';
CREATE INDEX phone_numbers_agency_idx ON phone_numbers (agency_id, created_at);

CREATE TABLE conversations (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id       uuid        NOT NULL REFERENCES agencies (id),
  phone_number_id uuid        NOT NULL,
  contact_e164    text        NOT NULL CHECK (contact_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  assigned_to     uuid        REFERENCES users (id),
  unread_count    integer     NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  -- Bumped on every change to the conversation or its messages; the live inbox watches the sum.
  revision        bigint      NOT NULL DEFAULT 1,
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agency_id, id),
  UNIQUE (agency_id, phone_number_id, contact_e164),
  FOREIGN KEY (agency_id, phone_number_id) REFERENCES phone_numbers (agency_id, id)
);
CREATE INDEX conversations_recent_idx ON conversations (agency_id, last_message_at DESC);

-- held: stored, never handed to a provider (the live-send gate is closed). sent: accepted by the provider,
-- which is not delivery. unknown: the provider may or may not have accepted it; never re-sent.
CREATE TABLE messages (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id           uuid        NOT NULL REFERENCES agencies (id),
  conversation_id     uuid        NOT NULL,
  direction           text        NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  kind                text        NOT NULL DEFAULT 'user'
                                  CHECK (kind IN ('user', 'optout_confirmation', 'resubscribe_confirmation',
                                                  'help_reply')),
  body                text        NOT NULL CHECK (char_length(body) <= 4000),
  status              text        NOT NULL CHECK (status IN
                        ('received', 'held', 'queued', 'sending', 'sent', 'delivered', 'failed', 'blocked', 'unknown')),
  hold_reason         text        CHECK (hold_reason IN ('live_sending_disabled', 'agency_not_approved')),
  provider            text        CHECK (provider IN ('telnyx', 'sandbox')),
  provider_message_id text        CHECK (char_length(provider_message_id) BETWEEN 1 AND 200),
  error_code          text        CHECK (char_length(error_code) <= 100),
  sent_by             uuid        REFERENCES users (id),
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (agency_id, id),
  FOREIGN KEY (agency_id, conversation_id) REFERENCES conversations (agency_id, id)
);
CREATE INDEX messages_conversation_idx ON messages (agency_id, conversation_id, created_at);
CREATE UNIQUE INDEX messages_provider_id_key ON messages (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- Processed provider events. The unique key is what makes webhook delivery idempotent.
CREATE TABLE message_events (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id  uuid        NOT NULL REFERENCES agencies (id),
  provider   text        NOT NULL CHECK (provider IN ('telnyx', 'sandbox')),
  event_id   text        NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 200),
  event_type text        NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 100),
  message_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, event_id),
  FOREIGN KEY (agency_id, message_id) REFERENCES messages (agency_id, id)
);

-- source keyword: the recipient texted an opt-out word; only their own START removes it.
CREATE TABLE suppressions (
  agency_id  uuid        NOT NULL REFERENCES agencies (id),
  phone_e164 text        NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  source     text        NOT NULL CHECK (source IN ('keyword', 'manual')),
  created_by uuid        REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agency_id, phone_e164)
);

-- pending -> processing (claimed) -> submitting (the provider call may be in flight) -> done | pending | dead.
CREATE TABLE outbox (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id       uuid        NOT NULL REFERENCES agencies (id),
  message_id      uuid        NOT NULL,
  status          text        NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'processing', 'submitting', 'done', 'dead')),
  attempts        integer     NOT NULL DEFAULT 0,
  max_attempts    integer     NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lock_token      uuid,
  locked_at       timestamptz,
  last_error      text        CHECK (char_length(last_error) <= 100),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id),
  FOREIGN KEY (agency_id, message_id) REFERENCES messages (agency_id, id)
);
CREATE INDEX outbox_due_idx ON outbox (next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX outbox_leased_idx ON outbox (locked_at) WHERE status IN ('processing', 'submitting');

-- Append-only actual costs, as reported by the provider. One row per message and entry type, so a repeated
-- report cannot charge twice.
CREATE TABLE usage_ledger (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id       uuid        NOT NULL REFERENCES agencies (id),
  entry_type      text        NOT NULL CHECK (entry_type IN ('sms_outbound', 'sms_inbound')),
  amount_micros   bigint      NOT NULL CHECK (amount_micros >= 0),
  currency        text        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  segments        integer     CHECK (segments >= 0),
  provider        text        NOT NULL CHECK (provider IN ('telnyx', 'sandbox')),
  message_id      uuid        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, entry_type),
  FOREIGN KEY (agency_id, message_id) REFERENCES messages (agency_id, id)
);
CREATE INDEX usage_ledger_agency_idx ON usage_ledger (agency_id, created_at);

DO $$
DECLARE
  t text;
  member_rule constant text :=
    'agency_id = nullif(current_setting(''app.agency_id'', true), '''')::uuid AND (SELECT public.internal_actor_access()) = ''member''';
  system_rule constant text :=
    'agency_id = nullif(current_setting(''app.agency_id'', true), '''')::uuid AND (SELECT public.internal_actor_access()) = ''system''';
BEGIN
  FOREACH t IN ARRAY ARRAY['agency_messaging', 'phone_numbers', 'conversations', 'messages', 'message_events',
                           'suppressions', 'outbox', 'usage_ledger'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO tt_app USING (%s) WITH CHECK (%s)',
                   t, member_rule, member_rule);
    EXECUTE format('CREATE POLICY tenant_system_read ON %I FOR SELECT TO tt_app USING (%s)', t, system_rule);
    EXECUTE format('CREATE POLICY owner_access ON %I FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true)', t);
  END LOOP;
END
$$;

-- message_events and outbox are internal: no runtime role reads them.
GRANT SELECT ON agency_messaging, phone_numbers, conversations, messages, suppressions, usage_ledger TO tt_app;
