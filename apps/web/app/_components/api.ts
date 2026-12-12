export interface ApiFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

export interface ApiSuccess<T> {
  ok: true;
  status: number;
  data: T;
}

/**
 * Call the JSON API from the browser. The browser adds the Origin header to same-origin POST, PATCH and
 * DELETE requests, which is what the server's CSRF check looks for. Errors come back as `{ code, message }`.
 */
export async function api<T = unknown>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<ApiSuccess<T> | ApiFailure> {
  try {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === '' ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (response.ok) return { ok: true, status: response.status, data: parsed as T };
    const error = (parsed as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    return {
      ok: false,
      status: response.status,
      code: typeof error?.code === 'string' ? error.code : 'error',
      message:
        typeof error?.message === 'string' ? error.message : 'Something went wrong. Try again.',
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'network',
      message: 'The server could not be reached. Check your connection and try again.',
    };
  }
}
