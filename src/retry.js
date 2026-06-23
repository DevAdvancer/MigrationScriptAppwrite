/**
 * Retry a function on transient Appwrite errors with exponential backoff + jitter.
 *
 * Retries on:
 *   - HTTP 429 (rate limit) — honours Retry-After if present
 *   - HTTP 5xx (server error)
 *   - HTTP 503 with code "operation_in_progress" (attribute / index still processing)
 *   - error code "operation_in_progress" without a 5xx
 *
 * `skipOn409` (default true): treats HTTP 409 "resource already exists" as a
 * soft success. This makes the script idempotent — a re-run picks up where the
 * previous run left off instead of aborting on the first conflict. The wrapped
 * function still throws on 409, but the call site receives a sentinel `{ skipped: true }`
 * and can log a friendly "already exists" line.
 *
 * Non-retryable, non-409 errors are thrown immediately so the script can fail
 * fast on programmer errors (404, 401, 403, etc.).
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ max?: number, base?: number, cap?: number, label?: string, skipOn409?: boolean }} [opts]
 * @returns {Promise<T | { skipped: true, reason: 'exists' }>}
 */
async function withRetry(fn, opts = {}) {
  const max  = opts.max  ?? 7;
  const base = opts.base ?? 500;
  const cap  = opts.cap  ?? 15000;
  const label = opts.label ?? 'op';
  const skipOn409 = opts.skipOn409 ?? true;

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const status = e?.response?.status ?? e?.code;
      const code   = e?.code ?? e?.response?.code;

      // Soft-skip on 409 (resource already exists). Return a sentinel so the
      // call site can log it as informational, not as a warning.
      if (skipOn409 && status === 409) {
        return { skipped: true, reason: 'exists' };
      }

      const retryable =
        status === 429 ||
        (typeof status === 'number' && status >= 500 && status < 600) ||
        code === 503 ||
        code === 'operation_in_progress';

      if (!retryable || attempt >= max) {
        // Re-throw with the label so logs are more useful.
        if (e && typeof e === 'object') e.message = `[${label}] ${e.message ?? e}`;
        throw e;
      }

      const retryAfter = Number(
        e?.response?.headers?.['retry-after'] ?? e?.response?.headers?.['Retry-After']
      );
      const delay =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, cap)
          : Math.min(cap, base * 2 ** attempt) + Math.random() * 250;

      attempt += 1;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

module.exports = { withRetry };
