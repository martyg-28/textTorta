-- Cross-tenant messaging operations for tt_system: webhook ingestion (the agency is derived from the number
-- or message named by a signature-verified provider event) and the outbox relay.

CREATE FUNCTION internal_messaging_record_cost(
  p_agency_id uuid, p_message_id uuid, p_entry_type text, p_provider text, p_amount_micros bigint,
  p_currency text, p_segments integer) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  INSERT INTO public.usage_ledger (agency_id, message_id, entry_type, provider, amount_micros, currency, segments)
  SELECT p_agency_id, p_message_id, p_entry_type, p_provider, p_amount_micros, p_currency, p_segments
   WHERE p_amount_micros IS NOT NULL AND p_currency IS NOT NULL
  ON CONFLICT (message_id, entry_type) DO NOTHING
$$;

-- One inbound SMS, with everything it causes, in one transaction. Outcomes: applied, duplicate, ignored
-- (not one of our numbers).
CREATE FUNCTION system_messaging_ingest_inbound(
  p_provider text, p_event_id text, p_event_type text, p_provider_message_id text, p_from text, p_to text,
  p_body text, p_cost_micros bigint, p_currency text, p_segments integer, p_live boolean,
  p_send_provider text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_agency uuid;
  v_number uuid;
  v_can_send boolean;
  v_event bigint;
  v_conversation uuid;
  v_message uuid;
  v_keyword text;
  v_text text;
  v_name text;
  v_opted_out boolean;
BEGIN
  IF p_from IS NULL OR p_from !~ '^\+[1-9][0-9]{7,14}$' THEN
    RETURN 'ignored';
  END IF;
  -- A number still 'ordering' may already belong to us at the provider, so what it receives (above all a STOP)
  -- is kept. Nothing is ever sent from it: no automatic reply below, and app_message_reply refuses it.
  SELECT n.agency_id, n.id, n.status <> 'ordering' INTO v_agency, v_number, v_can_send FROM public.phone_numbers n
   WHERE n.e164 = p_to AND n.status IN ('ordering', 'pending', 'active');
  IF NOT FOUND THEN
    RETURN 'ignored';
  END IF;
  PERFORM public.internal_messaging_lock_recipient(v_agency, p_from);
  INSERT INTO public.message_events (agency_id, provider, event_id, event_type)
    VALUES (v_agency, p_provider, p_event_id, p_event_type)
    ON CONFLICT (provider, event_id) DO NOTHING RETURNING id INTO v_event;
  IF v_event IS NULL THEN
    RETURN 'duplicate';
  END IF;
  IF EXISTS (SELECT 1 FROM public.messages m
              WHERE m.provider = p_provider AND m.provider_message_id = p_provider_message_id) THEN
    RETURN 'duplicate';
  END IF;
  INSERT INTO public.conversations AS c (agency_id, phone_number_id, contact_e164)
    VALUES (v_agency, v_number, p_from)
    ON CONFLICT (agency_id, phone_number_id, contact_e164) DO UPDATE SET revision = c.revision + 1
    RETURNING c.id INTO v_conversation;
  INSERT INTO public.messages (agency_id, conversation_id, direction, body, status, provider, provider_message_id)
    VALUES (v_agency, v_conversation, 'inbound', left(coalesce(p_body, ''), 4000), 'received', p_provider,
            p_provider_message_id)
    RETURNING id INTO v_message;
  UPDATE public.message_events SET message_id = v_message WHERE id = v_event;
  PERFORM public.internal_messaging_record_cost(v_agency, v_message, 'sms_inbound', p_provider, p_cost_micros,
                                                p_currency, p_segments);

  v_keyword := public.internal_messaging_keyword(p_body);
  SELECT a.name INTO v_name FROM public.agencies a WHERE a.id = v_agency;
  IF v_keyword = 'stop' THEN
    INSERT INTO public.suppressions (agency_id, phone_e164, source) VALUES (v_agency, p_from, 'keyword')
      ON CONFLICT DO NOTHING;
    v_opted_out := FOUND;
    IF NOT v_opted_out THEN
      -- Already on the list by the agency's hand: it is now the recipient's own opt-out, and this first STOP is
      -- confirmed too. A repeated STOP matches no row here, so it is not confirmed again.
      UPDATE public.suppressions SET source = 'keyword', created_by = NULL
       WHERE agency_id = v_agency AND phone_e164 = p_from AND source = 'manual';
      v_opted_out := FOUND;
    END IF;
    IF v_opted_out AND v_can_send THEN
      v_text := left(v_name, 100) || ': you are unsubscribed and will get no more messages. Reply START to resubscribe.';
      PERFORM public.internal_messaging_enqueue(v_agency, v_conversation, 'optout_confirmation', v_text, NULL,
                                                p_live, p_send_provider);
    END IF;
  ELSIF v_keyword = 'start' THEN
    -- Removes the recipient's own opt-out only; it never lifts an entry the agency added.
    DELETE FROM public.suppressions WHERE agency_id = v_agency AND phone_e164 = p_from AND source = 'keyword';
    IF FOUND AND v_can_send THEN
      v_text := left(v_name, 100) || ': you are resubscribed. Reply STOP to unsubscribe.';
      PERFORM public.internal_messaging_enqueue(v_agency, v_conversation, 'resubscribe_confirmation', v_text, NULL,
                                                p_live, p_send_provider);
    END IF;
  ELSIF v_keyword = 'help' AND v_can_send AND NOT EXISTS (
      SELECT 1 FROM public.suppressions s WHERE s.agency_id = v_agency AND s.phone_e164 = p_from) THEN
    SELECT coalesce(
             (SELECT s.help_text FROM public.agency_messaging s WHERE s.agency_id = v_agency),
             left(v_name, 100) || ': for help, contact your agent. Reply STOP to unsubscribe.')
      INTO v_text;
    PERFORM public.internal_messaging_enqueue(v_agency, v_conversation, 'help_reply', v_text, NULL, p_live,
                                              p_send_provider);
  END IF;
  RETURN 'applied';
END
$$;

CREATE FUNCTION internal_messaging_status_rank(p_status text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE p_status WHEN 'queued' THEN 1 WHEN 'sending' THEN 1 WHEN 'unknown' THEN 1 WHEN 'sent' THEN 2
                       WHEN 'delivered' THEN 3 WHEN 'failed' THEN 3 ELSE 9 END
$$;

-- A delivery report. Outcomes: applied, duplicate, ignored (not ours), retry (the event is from one of our
-- numbers but the message id is not recorded yet: the provider should deliver it again), unmatched (the same, but
-- the event happened more than 10 minutes from now, so it is given up). Nothing is stored for the last two.
-- p_occurred_at is the provider's event time; null means the time of receipt.
CREATE FUNCTION system_messaging_ingest_status(
  p_provider text, p_event_id text, p_event_type text, p_provider_message_id text, p_from text,
  p_status text, p_cost_micros bigint, p_currency text, p_segments integer, p_error_code text,
  p_occurred_at timestamptz)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  m record;
  v_event bigint;
BEGIN
  IF p_status IS NOT NULL AND p_status NOT IN ('sent', 'delivered', 'failed', 'unknown') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  SELECT x.id, x.agency_id, x.status INTO m FROM public.messages x
   WHERE x.provider = p_provider AND x.provider_message_id = p_provider_message_id AND x.direction = 'outbound'
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.phone_numbers n WHERE n.e164 = p_from AND n.status IN ('pending', 'active')) THEN
      IF coalesce(p_occurred_at, now()) BETWEEN now() - interval '10 minutes' AND now() + interval '10 minutes' THEN
        RETURN 'retry';
      END IF;
      RETURN 'unmatched';
    END IF;
    RETURN 'ignored';
  END IF;
  INSERT INTO public.message_events (agency_id, provider, event_id, event_type, message_id)
    VALUES (m.agency_id, p_provider, p_event_id, p_event_type, m.id)
    ON CONFLICT (provider, event_id) DO NOTHING RETURNING id INTO v_event;
  IF v_event IS NULL THEN
    RETURN 'duplicate';
  END IF;
  -- Status only moves forward, so late or out-of-order reports change nothing.
  IF p_status IS NOT NULL
     AND public.internal_messaging_status_rank(p_status) > public.internal_messaging_status_rank(m.status) THEN
    UPDATE public.messages SET status = p_status, error_code = left(p_error_code, 100), updated_at = clock_timestamp()
     WHERE id = m.id;
  END IF;
  PERFORM public.internal_messaging_record_cost(m.agency_id, m.id, 'sms_outbound', p_provider, p_cost_micros,
                                                p_currency, p_segments);
  RETURN 'applied';
END
$$;

-- Claim due outbox rows for one relay. SKIP LOCKED keeps concurrent relays off each other's rows; the token
-- proves ownership afterwards. Expired leases are dealt with first: a row claimed but never submitted goes
-- back to pending; a row whose provider call may have happened is NEVER sent again (dead, message unknown).
CREATE FUNCTION system_outbox_claim(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (o_id bigint, o_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL OR p_lease_seconds < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  WITH stale AS (
    SELECT b.id FROM public.outbox b
     WHERE b.status IN ('processing', 'submitting') AND b.locked_at < now() - make_interval(secs => p_lease_seconds)
       FOR UPDATE SKIP LOCKED
  ), reaped AS (
    UPDATE public.outbox b
       SET status = CASE b.status WHEN 'processing' THEN 'pending' ELSE 'dead' END,
           last_error = CASE b.status WHEN 'processing' THEN b.last_error ELSE 'lease_expired' END,
           lock_token = CASE b.status WHEN 'processing' THEN NULL ELSE b.lock_token END
      FROM stale WHERE b.id = stale.id
    RETURNING b.message_id, b.status
  )
  UPDATE public.messages x SET status = 'unknown', error_code = 'lease_expired', updated_at = clock_timestamp()
    FROM reaped r WHERE x.id = r.message_id AND r.status = 'dead' AND x.status = 'sending';

  RETURN QUERY
    UPDATE public.outbox b SET status = 'processing', lock_token = gen_random_uuid(), locked_at = now()
     WHERE b.id IN (
       SELECT q.id FROM public.outbox q
        WHERE q.status = 'pending' AND q.next_attempt_at <= now()
        ORDER BY q.next_attempt_at, q.id
          FOR UPDATE SKIP LOCKED
        LIMIT p_limit)
    RETURNING b.id, b.lock_token;
END
$$;

-- The last check before the provider call, committed before the call is made: still ours, still allowed by
-- the gate, recipient still not suppressed. Returns the message to send, or no row.
CREATE FUNCTION system_outbox_submit(p_id bigint, p_token uuid, p_live boolean)
RETURNS TABLE (o_from text, o_to text, o_body text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  b record;
  m record;
  v_hold text;
BEGIN
  SELECT q.id, q.agency_id, q.message_id INTO b FROM public.outbox q
   WHERE q.id = p_id AND q.lock_token = p_token AND q.status = 'processing' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT x.kind, x.body, c.contact_e164, n.e164 INTO m
    FROM public.messages x
    JOIN public.conversations c ON c.agency_id = x.agency_id AND c.id = x.conversation_id
    JOIN public.phone_numbers n ON n.agency_id = c.agency_id AND n.id = c.phone_number_id
   WHERE x.id = b.message_id;
  PERFORM public.internal_messaging_lock_recipient(b.agency_id, m.contact_e164);
  IF m.kind <> 'optout_confirmation' AND EXISTS (
       SELECT 1 FROM public.suppressions s WHERE s.agency_id = b.agency_id AND s.phone_e164 = m.contact_e164) THEN
    UPDATE public.messages SET status = 'blocked', updated_at = clock_timestamp() WHERE id = b.message_id;
    UPDATE public.outbox SET status = 'done', last_error = 'recipient_suppressed' WHERE id = b.id;
    RETURN;
  END IF;
  v_hold := public.internal_messaging_hold_reason(b.agency_id, p_live);
  IF v_hold IS NOT NULL THEN
    UPDATE public.messages SET status = 'held', hold_reason = v_hold, updated_at = clock_timestamp()
     WHERE id = b.message_id;
    UPDATE public.outbox SET status = 'done', last_error = v_hold WHERE id = b.id;
    RETURN;
  END IF;
  UPDATE public.outbox SET status = 'submitting', attempts = attempts + 1, locked_at = now() WHERE id = b.id;
  UPDATE public.messages SET status = 'sending', updated_at = clock_timestamp() WHERE id = b.message_id;
  RETURN QUERY SELECT m.e164, m.contact_e164, m.body;
END
$$;

CREATE FUNCTION system_outbox_complete(p_id bigint, p_token uuid, p_provider text, p_provider_message_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_message uuid;
BEGIN
  -- A row declared dead by lease expiry is still completed by the relay that was merely slow.
  UPDATE public.outbox q SET status = 'done', last_error = NULL
   WHERE q.id = p_id AND q.lock_token = p_token AND q.status IN ('submitting', 'dead')
  RETURNING q.message_id INTO v_message;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.messages SET status = 'sent', provider = p_provider, provider_message_id = p_provider_message_id,
         error_code = NULL, updated_at = clock_timestamp()
   WHERE id = v_message AND status IN ('sending', 'unknown');
  RETURN true;
END
$$;

-- p_kind: retry (certainly not accepted: try again with backoff until max_attempts), permanent (refused),
-- uncertain (may have been accepted: never re-sent).
CREATE FUNCTION system_outbox_fail(p_id bigint, p_token uuid, p_kind text, p_error_code text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  b record;
  v_dead boolean;
  v_phone text;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('retry', 'permanent', 'uncertain') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  SELECT q.id, q.agency_id, q.message_id, q.attempts, q.max_attempts INTO b FROM public.outbox q
   WHERE q.id = p_id AND q.lock_token = p_token AND q.status = 'submitting' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  v_dead := p_kind <> 'retry' OR b.attempts >= b.max_attempts;
  IF NOT v_dead THEN
    -- Before looking at the suppression list, so that a STOP in flight is either seen here or waits for us.
    SELECT c.contact_e164 INTO v_phone FROM public.messages x
      JOIN public.conversations c ON c.agency_id = x.agency_id AND c.id = x.conversation_id
     WHERE x.id = b.message_id;
    PERFORM public.internal_messaging_lock_recipient(b.agency_id, v_phone);
  END IF;
  UPDATE public.outbox
     SET status = CASE WHEN v_dead THEN 'dead' ELSE 'pending' END,
         next_attempt_at = now() + make_interval(secs => least(5 * power(2, b.attempts), 3600)),
         last_error = left(p_error_code, 100), lock_token = NULL
   WHERE id = b.id;
  -- Suppressed since it was submitted: it must not go back into the queue.
  IF NOT v_dead AND EXISTS (
       SELECT 1 FROM public.messages x
       JOIN public.conversations c ON c.agency_id = x.agency_id AND c.id = x.conversation_id
       JOIN public.suppressions s ON s.agency_id = c.agency_id AND s.phone_e164 = c.contact_e164
       WHERE x.id = b.message_id AND x.kind <> 'optout_confirmation') THEN
    UPDATE public.outbox SET status = 'done' WHERE id = b.id;
    UPDATE public.messages SET status = 'blocked', updated_at = clock_timestamp() WHERE id = b.message_id;
    RETURN 'done';
  END IF;
  UPDATE public.messages
     SET status = CASE WHEN NOT v_dead THEN 'queued' WHEN p_kind = 'uncertain' THEN 'unknown' ELSE 'failed' END,
         error_code = left(p_error_code, 100), updated_at = clock_timestamp()
   WHERE id = b.message_id AND status = 'sending';
  RETURN CASE WHEN v_dead THEN 'dead' ELSE 'pending' END;
END
$$;

REVOKE ALL ON FUNCTION internal_messaging_record_cost(uuid, uuid, text, text, bigint, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_messaging_status_rank(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_messaging_ingest_inbound(text, text, text, text, text, text, text, bigint, text, integer, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_messaging_ingest_status(text, text, text, text, text, text, bigint, text, integer, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_outbox_claim(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_outbox_submit(bigint, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_outbox_complete(bigint, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION system_outbox_fail(bigint, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_messaging_ingest_inbound(text, text, text, text, text, text, text, bigint, text, integer, boolean, text) TO tt_system;
GRANT EXECUTE ON FUNCTION system_messaging_ingest_status(text, text, text, text, text, text, bigint, text, integer, text, timestamptz) TO tt_system;
GRANT EXECUTE ON FUNCTION system_outbox_claim(integer, integer) TO tt_system;
GRANT EXECUTE ON FUNCTION system_outbox_submit(bigint, uuid, boolean) TO tt_system;
GRANT EXECUTE ON FUNCTION system_outbox_complete(bigint, uuid, text, text) TO tt_system;
GRANT EXECUTE ON FUNCTION system_outbox_fail(bigint, uuid, text, text) TO tt_system;
