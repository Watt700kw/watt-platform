/**
 * Display formatting for the agent layer.
 *
 * `spec/ledger.md` §12 keeps formatting outside the money directories so that the float
 * ban is not weakened by it, and specifies this helper. It serves the plain-language half
 * of a tool result and is never used to compute anything.
 *
 * It truncates by string slicing rather than dividing: a balance of 1,999,999 uc shows as
 * `$1.9999`, never `$2.00`, so an agent is never shown more money than it has.
 */

/** `2162000` -> `"$2.1620"`. Truncates, as the spec requires. */
export function formatUc(uc: number, dp: 0 | 2 | 4 | 6 = 4): string {
  const sign = uc < 0 ? '-' : '';
  const abs = Math.abs(uc);
  const whole = Math.floor(abs / 1_000_000);
  const frac = String(abs % 1_000_000).padStart(6, '0').slice(0, dp);
  return `${sign}$${whole.toLocaleString('en-US')}${dp === 0 ? '' : `.${frac}`}`;
}

/** The UTC date of an RFC3339 instant, `YYYY-MM-DD`. Caps reset on the UTC day. */
export function utcDate(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new Error(`format: not a timestamp: ${iso}`);
  return at.toISOString().slice(0, 10);
}

/**
 * The next UTC midnight after `iso` — when a daily cap resets.
 *
 * Computed from the date parts rather than by adding 86_400_000 milliseconds. The cap
 * resets at the start of the next UTC day, not twenty-four hours after some instant, and
 * the two differ for any `iso` that is not already midnight.
 */
export function nextUtcMidnight(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new Error(`format: not a timestamp: ${iso}`);
  const next = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
  return new Date(next).toISOString().replace(/\.\d{3}Z$/, '.000Z');
}
