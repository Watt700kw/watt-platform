/**
 * Converts a provider's price, which arrives as a float, to integer micro-credits.
 *
 * Providers quote dollars per hour as JSON numbers. This is the one place those values
 * become integers, so that there is a single conversion.
 */

/**
 * Dollars an hour as integer micro-credits, rounded up.
 *
 * The conversion goes through the decimal string rather than multiplication:
 * `0.79 * 1e6` is `789999.9999999999` in binary floating point. It rounds up because a
 * cost rounded down would overstate the margin.
 *
 * The money guard flags the `toFixed` below, since `toFixed` is a common way for floats
 * to become wrong money values. Here it reads the float out to twelve places so that the
 * integer is built from digits instead of from arithmetic.
 */
export function dollarsPerHourToUc(value: unknown): number | null {
  /* `null` rather than a throw, and `unknown` rather than `number`. The input is whatever
   * a provider's JSON contained, and one unpriced card must not fail the whole sync. The
   * caller skips it. */
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const [whole = '0', fraction = ''] = value.toFixed(12).split('.'); // money-guard:allow reading a float out exactly, not formatting one; see above
  const micros = fraction.slice(0, 6).padEnd(6, '0');
  /* Anything past the sixth decimal is a fraction of a micro-credit. It rounds up, so a
   * cost is never understated. */
  const remainder = fraction.slice(6).replace(/0+$/, '');
  const exact = Number.parseInt(whole, 10) * 1_000_000 + Number.parseInt(micros, 10);
  return remainder === '' ? exact : exact + 1;
}
