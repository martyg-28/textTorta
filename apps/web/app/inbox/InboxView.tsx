'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, handle } from '../_components/api';

interface Conversation {
  id: string;
  contact: string;
  number: string;
  assignedTo: string | null;
  assignedEmail: string | null;
  unreadCount: number;
  lastMessage: string;
  optedOut: boolean;
}

interface Message {
  id: string;
  direction: 'inbound' | 'outbound';
  kind: 'user' | 'optout_confirmation' | 'resubscribe_confirmation' | 'help_reply';
  body: string;
  status: string;
  holdReason: keyof typeof HOLD_TEXT | null;
  provider: 'telnyx' | 'sandbox' | null;
  createdAt: string;
}

const HOLD_TEXT = {
  live_sending_disabled: 'live sending is switched off for this system',
  agency_not_approved: 'this agency is not yet approved to send',
} as const;

const KIND_TEXT: Readonly<Record<Message['kind'], string>> = {
  user: '',
  optout_confirmation: 'Automatic opt-out confirmation',
  resubscribe_confirmation: 'Automatic resubscribe confirmation',
  help_reply: 'Automatic HELP reply',
};

/** What happened to a message, in words that never claim more than is known. */
function statusText(m: Message): string {
  if (m.direction === 'inbound') return 'Received';
  if (m.status === 'held') {
    return `Held, not sent: ${m.holdReason === null ? 'sending is off' : HOLD_TEXT[m.holdReason]}`;
  }
  if (m.provider === 'sandbox' && (m.status === 'sent' || m.status === 'delivered')) {
    return 'Sandbox: not actually sent';
  }
  const text: Record<string, string> = {
    queued: 'Queued',
    sending: 'Sending',
    sent: 'Sent to the provider, delivery not confirmed',
    delivered: 'Delivered',
    failed: 'Failed',
    blocked: 'Not sent: the recipient opted out',
    unknown: 'Unknown whether it was sent; it will not be resent',
  };
  return text[m.status] ?? m.status;
}

export function InboxView({
  agencyId,
  userId,
  role,
  members,
  holdReason,
  sandbox,
}: {
  agencyId: string;
  userId: string;
  role: 'owner' | 'admin' | 'agent';
  members: { userId: string; email: string }[];
  holdReason: keyof typeof HOLD_TEXT | null;
  sandbox: boolean;
}) {
  const base = `/api/agencies/${agencyId}/conversations`;
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [thread, setThread] = useState<{ id: string; messages: Message[] } | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const selectedRef = useRef<string | null>(null);
  // Only the newest reload may write state: an older, slower answer is dropped.
  const generation = useRef(0);

  const reload = useCallback(async (): Promise<void> => {
    const mine = ++generation.current;
    const open = selectedRef.current;
    const list = await api<{ conversations: Conversation[] }>('GET', base);
    if (mine !== generation.current) return;
    if (!list.ok) {
      setError(list.message);
      return;
    }
    setConversations(list.data.conversations);
    if (open === null) return;
    const detail = await api<{ messages: Message[] }>('GET', `${base}/${open}/messages`);
    if (mine !== generation.current || !detail.ok) return;
    setThread({ id: open, messages: detail.data.messages });
    if (list.data.conversations.some((c) => c.id === open && c.unreadCount > 0)) {
      const read = await api('POST', `${base}/${open}/read`);
      if (mine !== generation.current || !read.ok) return;
      setConversations(
        list.data.conversations.map((c) => (c.id === open ? { ...c, unreadCount: 0 } : c)),
      );
    }
  }, [base]);

  useEffect(() => {
    const events = new EventSource(`/api/agencies/${agencyId}/inbox/events`);
    const changed = handle(async () => {
      setLive(true);
      await reload();
    });
    events.addEventListener('ready', changed);
    events.addEventListener('change', changed);
    events.onerror = () => setLive(false);
    handle(reload)();
    return () => events.close();
  }, [agencyId, reload]);

  const choose = handle(async (id: string) => {
    selectedRef.current = id;
    setSelected(id);
    setError(null);
    setDraft('');
    await reload();
  });

  async function act(request: ReturnType<typeof api>): Promise<boolean> {
    setBusy(true);
    setError(null);
    const result = await request;
    setBusy(false);
    if (!result.ok) setError(result.message);
    await reload();
    return result.ok;
  }

  const send = handle(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selected === null || draft.trim() === '') return;
    if (await act(api('POST', `${base}/${selected}/messages`, { body: draft }))) setDraft('');
  });

  const assign = handle(async (assignee: string | null) => {
    await act(api('PATCH', `${base}/${selected}/assignment`, { userId: assignee }));
  });

  const current = conversations?.find((c) => c.id === selected) ?? null;
  const canAssignAnyone = role !== 'agent';

  return (
    <>
      {holdReason === null ? null : (
        <p className="notice" data-testid="held-banner">
          Replies are stored but <strong>not sent</strong>: {HOLD_TEXT[holdReason]}. Held messages
          are not sent later, even after sending is switched on.
        </p>
      )}
      {sandbox ? (
        <p className="notice" data-testid="sandbox-banner">
          Sandbox provider: no message leaves this system.
        </p>
      ) : null}
      <p className="muted" data-testid="live-status" role="status">
        {live ? 'Live updates on' : 'Connecting for live updates'}
      </p>
      <div className="inbox">
        <section aria-label="Conversations" className="card">
          {conversations === null ? (
            <p className="muted">Loading.</p>
          ) : conversations.length === 0 ? (
            <p className="muted">
              No conversations yet. Messages sent to one of your numbers appear here.
            </p>
          ) : (
            <ul className="conversations">
              {conversations.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    className="secondary conversation"
                    aria-current={c.id === selected}
                    data-testid="conversation"
                    onClick={() => choose(c.id)}
                  >
                    <span>
                      <strong>{c.contact}</strong>
                      {c.unreadCount > 0 ? (
                        <span className="badge" data-testid="unread">
                          {c.unreadCount} unread
                        </span>
                      ) : null}
                      {c.optedOut ? <span className="badge unverified">opted out</span> : null}
                    </span>
                    <span className="muted preview">{c.lastMessage}</span>
                    <span className="muted">
                      {c.assignedEmail === null ? 'Unassigned' : `Assigned to ${c.assignedEmail}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-label="Thread" className="card">
          {current === null ? (
            <p className="muted">Select a conversation.</p>
          ) : (
            <>
              <h2>{current.contact}</h2>
              <p className="muted">To your number {current.number}</p>
              <div className="actions">
                {canAssignAnyone ? (
                  <label>
                    Assigned to{' '}
                    <select
                      value={current.assignedTo ?? ''}
                      disabled={busy}
                      onChange={(e) => assign(e.target.value === '' ? null : e.target.value)}
                    >
                      <option value="">Unassigned</option>
                      {members.map((m) => (
                        <option key={m.userId} value={m.userId}>
                          {m.email}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : current.assignedTo === null ? (
                  <button type="button" disabled={busy} onClick={() => assign(userId)}>
                    Assign to me
                  </button>
                ) : current.assignedTo === userId ? (
                  <button type="button" disabled={busy} onClick={() => assign(null)}>
                    Unassign me
                  </button>
                ) : (
                  <span>Assigned to {current.assignedEmail}</span>
                )}
              </div>
              <ol className="thread">
                {(thread?.id === current.id ? thread.messages : []).map((m) => (
                  <li key={m.id} className={`message ${m.direction}`} data-testid="message">
                    {KIND_TEXT[m.kind] === '' ? null : (
                      <span className="muted">{KIND_TEXT[m.kind]}</span>
                    )}
                    <span className="body">{m.body}</span>
                    <span className="muted status" data-testid="message-status">
                      {statusText(m)}
                    </span>
                  </li>
                ))}
              </ol>
              {current.optedOut ? (
                <p className="notice" data-testid="blocked-banner">
                  This number opted out or is suppressed. Replies are blocked.
                </p>
              ) : null}
              <form onSubmit={send}>
                <div className="field">
                  <label htmlFor="reply">Reply</label>
                  <textarea
                    id="reply"
                    rows={3}
                    maxLength={1600}
                    value={draft}
                    disabled={current.optedOut}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                </div>
                <button type="submit" disabled={busy || current.optedOut || draft.trim() === ''}>
                  Send
                </button>
              </form>
              {error === null ? null : (
                <p role="alert" className="error">
                  {error}
                </p>
              )}
            </>
          )}
        </section>
      </div>
    </>
  );
}
