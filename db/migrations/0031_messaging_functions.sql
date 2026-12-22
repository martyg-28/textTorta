-- Messaging rules and the tenant-scoped writes for tt_app. As in 0005, the agency and the acting user come
-- from the transaction-local settings (never from arguments), membership and role are re-read under lock,
-- and failures raise TT001 with a stable message. The live-send gate has two halves: p_live (the
-- environment's LIVE_SENDING_ENABLED, passed by trusted server code and checked again by the relay) and
-- agency_messaging.sending_approved (read here).

-- One lock per (agency, recipient), taken by everything that changes a suppression or queues or submits a
-- message to that recipient, so an opt-out and a send cannot pass each other. Always taken before any
-- conversation row lock.
CREATE FUNCTION internal_messaging_lock_recipient(p_agency_id uuid, p_phone text) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(p_agency_id::text || ':' || p_phone, 7409113003))
$$;

CREATE FUNCTION internal_messaging_hold_reason(p_agency_id uuid, p_live boolean) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
    WHEN p_live IS NOT TRUE THEN 'live_sending_disabled'
    WHEN NOT coalesce((SELECT s.sending_approved FROM public.agency_messaging s WHERE s.agency_id = p_agency_id), false)
      THEN 'agency_not_approved'
  END
$$;

-- The one place inbound text is classified. The whole message must be the word: surrounding white space
-- (including no-break and zero-width spaces) and trailing full stops or exclamation marks are ignored,
-- letter case does not matter, and a run of white space inside the message counts as one space (so "opt  out"
-- is "OPT OUT"). "please stop" is not a keyword.
CREATE FUNCTION internal_messaging_keyword(p_body text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN w IN ('STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT', 'OPT OUT',
               'OPT-OUT') THEN 'stop'
    WHEN w IN ('START', 'UNSTOP') THEN 'start'
    WHEN w = 'HELP' THEN 'help'
  END
  FROM (SELECT translate(
          regexp_replace(
            regexp_replace(coalesce(p_body, ''),
              '^[\s\u00a0\u200b\u2060\ufeff]+|[\s\u00a0\u200b\u2060\ufeff.!]+$', '', 'g'),
            '[\s\u00a0\u200b\u2060\ufeff]+', ' ', 'g'),
          'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') AS w) n
$$;

-- Store an outbound message: held when the gate is closed, otherwise queued with its outbox row, in the
-- caller's transaction.
CREATE FUNCTION internal_messaging_enqueue(
  p_agency_id uuid, p_conversation_id uuid, p_kind text, p_body text, p_user_id uuid, p_live boolean,
  p_provider text, OUT o_message_id uuid, OUT o_status text, OUT o_hold_reason text)
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  o_hold_reason := public.internal_messaging_hold_reason(p_agency_id, p_live);
  o_status := CASE WHEN o_hold_reason IS NULL THEN 'queued' ELSE 'held' END;
  INSERT INTO public.messages (agency_id, conversation_id, direction, kind, body, status, hold_reason, provider, sent_by)
    VALUES (p_agency_id, p_conversation_id, 'outbound', p_kind, p_body, o_status, o_hold_reason, p_provider, p_user_id)
    RETURNING id INTO o_message_id;
  IF o_status = 'queued' THEN
    INSERT INTO public.outbox (agency_id, message_id) VALUES (p_agency_id, o_message_id);
  END IF;
END
$$;

-- The backstop for "a suppressed number is never sent to", whatever code path writes: an outbound message to
-- a suppressed recipient can be neither created nor moved towards the provider. The single exception is the
-- opt-out confirmation.
CREATE FUNCTION messages_refuse_suppressed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.direction = 'outbound' AND NEW.kind <> 'optout_confirmation'
     AND (TG_OP = 'INSERT' OR (NEW.status IN ('queued', 'sending') AND NEW.status <> OLD.status))
     AND EXISTS (
       SELECT 1 FROM public.conversations c
       JOIN public.suppressions s ON s.agency_id = c.agency_id AND s.phone_e164 = c.contact_e164
       WHERE c.agency_id = NEW.agency_id AND c.id = NEW.conversation_id
     ) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'recipient_suppressed';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER messages_refuse_suppressed BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_refuse_suppressed();

CREATE FUNCTION messages_touch_conversation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.conversations c
     SET revision = c.revision + 1,
         last_message_at = CASE WHEN TG_OP = 'INSERT' THEN NEW.created_at ELSE c.last_message_at END,
         unread_count = c.unread_count + CASE WHEN TG_OP = 'INSERT' AND NEW.direction = 'inbound' THEN 1 ELSE 0 END
   WHERE c.agency_id = NEW.agency_id AND c.id = NEW.conversation_id;
  RETURN NULL;
END
$$;
CREATE TRIGGER messages_touch_conversation AFTER INSERT OR UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_touch_conversation();

-- A removed member keeps no conversations.
CREATE FUNCTION memberships_unassign_conversations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.status <> 'active' THEN
    UPDATE public.conversations SET assigned_to = NULL, revision = revision + 1
     WHERE agency_id = OLD.agency_id AND assigned_to = OLD.user_id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER memberships_unassign_conversations AFTER UPDATE ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_unassign_conversations();

-- The acting member of the current agency, with their role (membership share-locked).
CREATE FUNCTION internal_messaging_actor(OUT o_agency_id uuid, OUT o_user_id uuid, OUT o_role text)
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  SELECT c.o_agency_id, c.o_user_id INTO o_agency_id, o_user_id FROM public.internal_actor_context() c;
  PERFORM public.internal_lock_agency_shared(o_agency_id);
  o_role := public.internal_actor_role(o_agency_id, o_user_id);
  IF o_role IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
END
$$;

-- Ordering a number is two transactions around the provider call: reserve, then record the outcome.
CREATE FUNCTION app_number_reserve(p_e164 text, p_provider text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  v_id uuid;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  IF a.o_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  IF p_e164 IS NULL OR p_e164 !~ '^\+[1-9][0-9]{7,14}$' OR p_provider IS NULL
     OR p_provider NOT IN ('telnyx', 'sandbox') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  BEGIN
    INSERT INTO public.phone_numbers (agency_id, e164, provider, status, ordered_by)
      VALUES (a.o_agency_id, p_e164, p_provider, 'ordering', a.o_user_id) RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'number_taken';
  END;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (a.o_agency_id, a.o_user_id, 'number.order_requested', jsonb_build_object('number_id', v_id));
  RETURN v_id;
END
$$;

CREATE FUNCTION app_number_complete(p_number_id uuid, p_status text, p_provider_ref text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  IF a.o_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('pending', 'active', 'failed') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  UPDATE public.phone_numbers SET status = p_status, provider_ref = left(p_provider_ref, 200)
   WHERE agency_id = a.o_agency_id AND id = p_number_id AND status = 'ordering';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (a.o_agency_id, a.o_user_id, 'number.order_' || p_status, jsonb_build_object('number_id', p_number_id));
END
$$;

CREATE FUNCTION app_message_reply(p_conversation_id uuid, p_body text, p_live boolean, p_provider text)
RETURNS TABLE (o_message_id uuid, o_status text, o_hold_reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  v_phone text;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  IF p_body IS NULL OR char_length(p_body) > 1600 OR btrim(p_body, E' \t\r\n') = ''
     OR (p_provider IS NOT NULL AND p_provider NOT IN ('telnyx', 'sandbox')) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  SELECT c.contact_e164 INTO v_phone FROM public.conversations c
    JOIN public.phone_numbers n ON n.agency_id = c.agency_id AND n.id = c.phone_number_id
   WHERE c.agency_id = a.o_agency_id AND c.id = p_conversation_id AND n.status IN ('pending', 'active');
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  PERFORM public.internal_messaging_lock_recipient(a.o_agency_id, v_phone);
  IF EXISTS (SELECT 1 FROM public.suppressions s WHERE s.agency_id = a.o_agency_id AND s.phone_e164 = v_phone) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'recipient_suppressed';
  END IF;
  RETURN QUERY SELECT e.o_message_id, e.o_status, e.o_hold_reason
    FROM public.internal_messaging_enqueue(a.o_agency_id, p_conversation_id, 'user', p_body, a.o_user_id,
                                           p_live, p_provider) e;
END
$$;

-- Owners and admins assign anyone (or no one). An agent may only take an unassigned conversation or give up
-- their own.
CREATE FUNCTION app_conversation_assign(p_conversation_id uuid, p_assignee_user_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  v_current uuid;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  SELECT c.assigned_to INTO v_current FROM public.conversations c
   WHERE c.agency_id = a.o_agency_id AND c.id = p_conversation_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  IF a.o_role = 'agent' AND NOT (
       (p_assignee_user_id IS NOT DISTINCT FROM a.o_user_id AND (v_current IS NULL OR v_current = a.o_user_id))
       OR (p_assignee_user_id IS NULL AND v_current IS NOT DISTINCT FROM a.o_user_id)) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  IF p_assignee_user_id IS NOT NULL AND public.internal_actor_role(a.o_agency_id, p_assignee_user_id) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
  IF v_current IS NOT DISTINCT FROM p_assignee_user_id THEN
    RETURN;
  END IF;
  UPDATE public.conversations SET assigned_to = p_assignee_user_id, revision = revision + 1
   WHERE agency_id = a.o_agency_id AND id = p_conversation_id;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (a.o_agency_id, a.o_user_id, 'conversation.assigned',
            jsonb_build_object('conversation_id', p_conversation_id, 'user_id', p_assignee_user_id));
END
$$;

CREATE FUNCTION app_conversation_mark_read(p_conversation_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  UPDATE public.conversations SET unread_count = 0, revision = revision + 1
   WHERE agency_id = a.o_agency_id AND id = p_conversation_id AND unread_count > 0;
  IF NOT FOUND AND NOT EXISTS (
    SELECT 1 FROM public.conversations c WHERE c.agency_id = a.o_agency_id AND c.id = p_conversation_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'not_found';
  END IF;
END
$$;

CREATE FUNCTION app_suppression_add(p_phone text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  IF p_phone IS NULL OR p_phone !~ '^\+[1-9][0-9]{7,14}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  PERFORM public.internal_messaging_lock_recipient(a.o_agency_id, p_phone);
  -- An existing opt-out stays as it is.
  INSERT INTO public.suppressions (agency_id, phone_e164, source, created_by)
    VALUES (a.o_agency_id, p_phone, 'manual', a.o_user_id) ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
      VALUES (a.o_agency_id, a.o_user_id, 'suppression.added', '{}'::jsonb);
  END IF;
END
$$;

-- Owners and admins remove entries the agency added. A recipient's own opt-out can only be lifted by the
-- recipient (START).
CREATE FUNCTION app_suppression_remove(p_phone text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  v_source text;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  IF a.o_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  IF p_phone IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  PERFORM public.internal_messaging_lock_recipient(a.o_agency_id, p_phone);
  SELECT s.source INTO v_source FROM public.suppressions s
   WHERE s.agency_id = a.o_agency_id AND s.phone_e164 = p_phone;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_source = 'keyword' THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'opt_out_protected';
  END IF;
  DELETE FROM public.suppressions WHERE agency_id = a.o_agency_id AND phone_e164 = p_phone;
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (a.o_agency_id, a.o_user_id, 'suppression.removed', '{}'::jsonb);
  RETURN true;
END
$$;

CREATE FUNCTION app_messaging_set_help_text(p_help_text text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a record;
  v_text text;
BEGIN
  SELECT * INTO a FROM public.internal_messaging_actor();
  IF a.o_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'forbidden';
  END IF;
  v_text := public.normalize_name(p_help_text);
  IF v_text IS NULL OR char_length(v_text) NOT BETWEEN 1 AND 640 THEN
    RAISE EXCEPTION USING ERRCODE = 'TT001', MESSAGE = 'invalid_input';
  END IF;
  INSERT INTO public.agency_messaging (agency_id, help_text) VALUES (a.o_agency_id, v_text)
    ON CONFLICT (agency_id) DO UPDATE SET help_text = EXCLUDED.help_text, updated_at = now();
  INSERT INTO public.audit_log (agency_id, actor_user_id, action, detail)
    VALUES (a.o_agency_id, a.o_user_id, 'messaging.help_text_changed', '{}'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION internal_messaging_lock_recipient(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_messaging_hold_reason(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_messaging_keyword(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_messaging_enqueue(uuid, uuid, text, text, uuid, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION internal_messaging_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION messages_refuse_suppressed() FROM PUBLIC;
REVOKE ALL ON FUNCTION messages_touch_conversation() FROM PUBLIC;
REVOKE ALL ON FUNCTION memberships_unassign_conversations() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_number_reserve(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_number_complete(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_message_reply(uuid, text, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_conversation_assign(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_conversation_mark_read(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_suppression_add(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_suppression_remove(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_messaging_set_help_text(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_number_reserve(text, text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_number_complete(uuid, text, text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_message_reply(uuid, text, boolean, text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_conversation_assign(uuid, uuid) TO tt_app;
GRANT EXECUTE ON FUNCTION app_conversation_mark_read(uuid) TO tt_app;
GRANT EXECUTE ON FUNCTION app_suppression_add(text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_suppression_remove(text) TO tt_app;
GRANT EXECUTE ON FUNCTION app_messaging_set_help_text(text) TO tt_app;
