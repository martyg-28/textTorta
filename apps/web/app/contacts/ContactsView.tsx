'use client';

import { useState, type FormEvent } from 'react';
import { api } from '../_components/api';

export interface ContactRow {
  id: string;
  phone: string;
  phoneDisplay: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  company: string | null;
  region: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContactPageData {
  items: ContactRow[];
  /** null when no page follows. */
  next_cursor: string | null;
  /** A search could not look at everything that may match: the best matches are shown. */
  partial: boolean;
}

interface Props {
  agencyId: string;
  canWrite: boolean;
  regions: string[];
  initial: ContactPageData;
}

const SOURCE_LABEL: Readonly<Record<string, string>> = {
  manual: 'Added by hand',
  import: 'Import',
  research_promotion: 'Research',
  inbound: 'Inbound',
};

const PAGE_SIZE = 25;
/** MAX_QUERY_LENGTH of @texttorta/core, which a client component cannot import. */
const MAX_QUERY = 200;

interface FormValues {
  phone: string;
  firstName: string;
  lastName: string;
  email: string;
  company: string;
  region: string;
}

const EMPTY: FormValues = {
  phone: '',
  firstName: '',
  lastName: '',
  email: '',
  company: '',
  region: '',
};

const fromRow = (c: ContactRow): FormValues => ({
  phone: c.phoneDisplay,
  firstName: c.firstName ?? '',
  lastName: c.lastName ?? '',
  email: c.email ?? '',
  company: c.company ?? '',
  region: c.region ?? '',
});

/** A blank optional field is sent as null, which clears it on a change and leaves it empty on create. */
const blankToNull = (value: string): string | null => (value.trim() === '' ? null : value);

function ContactForm(props: {
  idPrefix: string;
  heading: string;
  submitLabel: string;
  initial: FormValues;
  regions: string[];
  busy: boolean;
  error: string | null;
  onSubmit: (values: FormValues) => void;
  onCancel: () => void;
}) {
  const [values, setValues] = useState(props.initial);
  const set = (key: keyof FormValues) => (value: string) => setValues({ ...values, [key]: value });
  const id = (name: string) => `${props.idPrefix}-${name}`;
  const errorId = id('error');
  const text = (key: Exclude<keyof FormValues, 'region'>, label: string, type = 'text') => (
    <div className="field">
      <label htmlFor={id(key)}>{label}</label>
      <input
        id={id(key)}
        type={type}
        value={values[key]}
        onChange={(e) => set(key)(e.target.value)}
        autoComplete="off"
        aria-describedby={props.error === null ? undefined : errorId}
        required={key === 'phone'}
      />
    </div>
  );
  function submit(event: FormEvent): void {
    event.preventDefault();
    props.onSubmit(values);
  }
  return (
    <form className="card" onSubmit={submit} aria-label={props.heading}>
      <h2>{props.heading}</h2>
      {text('phone', 'Phone')}
      {text('firstName', 'First name')}
      {text('lastName', 'Last name')}
      {text('email', 'Email', 'email')}
      {text('company', 'Company')}
      <div className="field">
        <label htmlFor={id('region')}>Region</label>
        <select
          id={id('region')}
          value={values.region}
          onChange={(e) => set('region')(e.target.value)}
        >
          <option value="">None</option>
          {props.regions.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </div>
      <div className="actions">
        <button type="submit" disabled={props.busy}>
          {props.submitLabel}
        </button>
        <button type="button" className="secondary" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
      {props.error === null ? null : (
        <p id={errorId} role="alert" className="error">
          {props.error}
        </p>
      )}
    </form>
  );
}

/**
 * The contact list: search, next and previous, and (only for roles with contact.write) add, edit and delete.
 * Hiding the controls is a convenience; the API and the database refuse the writes of anyone else.
 */
export function ContactsView({ agencyId, canWrite, regions, initial }: Props) {
  const base = `/api/agencies/${agencyId}/contacts`;
  const [page, setPage] = useState(initial);
  // stack[i] is the cursor that opens page i; the first page has none.
  const [stack, setStack] = useState<(string | null)[]>([null]);
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ContactRow | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  async function load(q: string, cursor: string | null, nextStack: (string | null)[]) {
    setBusy(true);
    setError(null);
    // A search is a POST so that what was typed never appears in a URL; the plain listing is a GET.
    const result =
      q === ''
        ? await api<ContactPageData>(
            'GET',
            `${base}?${new URLSearchParams({
              limit: String(PAGE_SIZE),
              ...(cursor === null ? {} : { cursor }),
            }).toString()}`,
          )
        : await api<ContactPageData>('POST', `${base}/search`, {
            q,
            limit: PAGE_SIZE,
            ...(cursor === null ? {} : { cursor }),
          });
    setBusy(false);
    if (result.ok) {
      setPage(result.data);
      setStack(nextStack);
      setQuery(q);
      return true;
    }
    setError(result.message);
    return false;
  }

  const current = stack[stack.length - 1] ?? null;
  const reload = () => load(query, current, stack);

  function search(event: FormEvent): void {
    event.preventDefault();
    void load(input.trim(), null, [null]);
  }

  async function save(values: FormValues, existing: ContactRow | null): Promise<void> {
    setBusy(true);
    setFormError(null);
    const body = {
      phone: values.phone,
      firstName: blankToNull(values.firstName),
      lastName: blankToNull(values.lastName),
      email: blankToNull(values.email),
      company: blankToNull(values.company),
      region: blankToNull(values.region),
    };
    const result =
      existing === null
        ? await api('POST', base, body)
        : await api('PATCH', `${base}/${existing.id}`, body);
    setBusy(false);
    if (!result.ok) {
      setFormError(result.message);
      return;
    }
    setAdding(false);
    setEditing(null);
    if (existing === null) {
      setInput('');
      await load('', null, [null]);
    } else {
      await reload();
    }
  }

  async function remove(contact: ContactRow): Promise<void> {
    setBusy(true);
    setError(null);
    const result = await api('DELETE', `${base}/${contact.id}`);
    setBusy(false);
    setConfirming(null);
    if (result.ok) await reload();
    else setError(result.message);
  }

  const name = (c: ContactRow): string =>
    [c.firstName, c.lastName].filter((p) => p !== null).join(' ');

  return (
    <>
      <form className="card" role="search" onSubmit={search} aria-label="Search contacts">
        <div className="field">
          <label htmlFor="contact-search">Search by name, phone or email</label>
          <div className="actions">
            <input
              id="contact-search"
              type="search"
              value={input}
              maxLength={MAX_QUERY}
              onChange={(e) => setInput(e.target.value)}
              autoComplete="off"
            />
            <button type="submit" disabled={busy}>
              Search
            </button>
            {query === '' ? null : (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setInput('');
                  void load('', null, [null]);
                }}
              >
                Clear
              </button>
            )}
          </div>
        </div>
        <p className="muted">
          Type at least 2 characters: every word you type must appear somewhere in the name, company
          or email. Phone search matches from the start of the number (for example &quot;415…&quot;,
          at least 3 digits).
        </p>
      </form>

      {error === null ? null : (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {canWrite && !adding && editing === null ? (
        <p>
          <button
            type="button"
            onClick={() => {
              setFormError(null);
              setAdding(true);
            }}
          >
            Add contact
          </button>
        </p>
      ) : null}
      {canWrite && adding ? (
        <ContactForm
          idPrefix="add"
          heading="Add contact"
          submitLabel="Save contact"
          initial={EMPTY}
          regions={regions}
          busy={busy}
          error={formError}
          onSubmit={(v) => void save(v, null)}
          onCancel={() => setAdding(false)}
        />
      ) : null}
      {canWrite && editing !== null ? (
        <ContactForm
          key={editing.id}
          idPrefix="edit"
          heading="Edit contact"
          submitLabel="Save changes"
          initial={fromRow(editing)}
          regions={regions}
          busy={busy}
          error={formError}
          onSubmit={(v) => void save(v, editing)}
          onCancel={() => setEditing(null)}
        />
      ) : null}

      <section aria-labelledby="contacts-heading" className="card">
        <h2 id="contacts-heading">{query === '' ? 'All contacts' : `Results for "${query}"`}</h2>
        {page.items.length === 0 ? (
          <p className="muted" data-testid="contacts-empty">
            {query === ''
              ? canWrite
                ? 'No contacts yet. Add the first one with the button above.'
                : 'No contacts yet. An owner or admin can add them.'
              : page.next_cursor === null
                ? 'No contacts match this search.'
                : 'Still searching… Choose Next to continue.'}
          </p>
        ) : (
          <div
            className="table-scroll"
            role="region"
            aria-labelledby="contacts-heading"
            tabIndex={0}
          >
            <table>
              <caption className="muted">
                {query === '' ? 'Contacts, newest first' : 'Best matches first'}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Phone</th>
                  <th scope="col">Email</th>
                  <th scope="col">Company</th>
                  <th scope="col">Region</th>
                  <th scope="col">Source</th>
                  <th scope="col">Created</th>
                  {canWrite ? <th scope="col">Actions</th> : null}
                </tr>
              </thead>
              <tbody>
                {page.items.map((c) => (
                  <tr key={c.id} data-testid="contact-row">
                    <td>{name(c)}</td>
                    <td className="nowrap">{c.phoneDisplay}</td>
                    <td>{c.email}</td>
                    <td>{c.company}</td>
                    <td>{c.region}</td>
                    <td>{SOURCE_LABEL[c.source] ?? c.source}</td>
                    <td>
                      <time dateTime={c.createdAt}>{c.createdAt.slice(0, 10)}</time>
                    </td>
                    {canWrite ? (
                      <td>
                        <div className="actions">
                          <button
                            type="button"
                            className="secondary"
                            aria-label={`Edit ${c.phoneDisplay}`}
                            onClick={() => {
                              setFormError(null);
                              setAdding(false);
                              setEditing(c);
                            }}
                          >
                            Edit
                          </button>
                          {confirming === c.id ? (
                            <>
                              <button
                                type="button"
                                className="danger"
                                disabled={busy}
                                onClick={() => void remove(c)}
                              >
                                Confirm delete {c.phoneDisplay}
                              </button>
                              <button
                                type="button"
                                className="secondary"
                                onClick={() => setConfirming(null)}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="danger"
                              aria-label={`Delete ${c.phoneDisplay}`}
                              onClick={() => setConfirming(c.id)}
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {page.partial ? (
          <p className="muted" data-testid="contacts-partial">
            Showing the best matches. Narrow your search to see more.
          </p>
        ) : null}
        <nav className="actions pager" aria-label="Pages">
          <button
            type="button"
            className="secondary"
            disabled={busy || stack.length < 2}
            onClick={() => {
              const next = stack.slice(0, -1);
              void load(query, next[next.length - 1] ?? null, next);
            }}
          >
            Previous
          </button>
          <span className="muted">Page {stack.length}</span>
          <button
            type="button"
            className="secondary"
            disabled={busy || page.next_cursor === null}
            onClick={() => {
              if (page.next_cursor !== null)
                void load(query, page.next_cursor, [...stack, page.next_cursor]);
            }}
          >
            Next
          </button>
        </nav>
      </section>
    </>
  );
}
