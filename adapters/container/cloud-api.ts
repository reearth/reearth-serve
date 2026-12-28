export const CALL_TIMEOUT_MS = 30_000;

/**
 * A refused or failed call to the API of a cloud. It holds no text of the
 * answer, because an answer may repeat the request, and with it the grant of a run.
 */
export class CloudApiError extends Error {
  /** Null when no answer arrived, so the call may have had its effect. */
  readonly status: number | null;
  readonly code: string | undefined;

  constructor(operation: string, status: number | null, code: string | undefined) {
    super(`${operation} failed (${[status ?? "no answer", code].filter(Boolean).join(" ")})`);
    this.name = "CloudApiError";
    this.status = status;
    this.code = code;
  }
}

/** Sends `request` and returns the JSON of a successful answer. `codeOf` finds the reason in another one. */
export async function callForJson(operation: string, request: Request, codeOf: (body: unknown) => unknown): Promise<unknown> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(request, { redirect: "error", signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    const text = await response.text();
    body = text === "" ? {} : parse(text);
  } catch (e) {
    const { name, cause } = e as Error & { cause?: { code?: string } };
    throw new CloudApiError(operation, null, cause?.code ?? name);
  }
  if (response.ok && body !== undefined) return body;
  const code = codeOf(body);
  throw new CloudApiError(operation, response.status, typeof code === "string" && /^[\w.#-]{1,100}$/.test(code) ? code : undefined);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Replaced this long before its end, so that a request signed just before has time to arrive. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;

/** Calls `renew` only when the last value is about to end, once for everyone who waits. */
export function renewed<T>(renew: () => Promise<{ value: T; expiresAt: number }>, now: () => number = Date.now): () => Promise<T> {
  let current: { value: T; expiresAt: number } | null = null;
  let renewal: Promise<void> | null = null;
  return async () => {
    if (!current || now() >= current.expiresAt - RENEW_BEFORE_MS) {
      renewal ??= renew()
        .then((next) => void (current = next))
        .finally(() => (renewal = null));
      try {
        await renewal;
      } catch (e) {
        if (!current || now() >= current.expiresAt) throw e;
      }
    }
    if (!current) throw new Error("no credentials");
    return current.value;
  };
}
