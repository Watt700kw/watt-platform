/**
 * The receipt line's `what` string, per `spec/data-model.md` §7.1.
 *
 * This is the canonical implementation, and it lives here because `what` is inside the
 * hash. It is a field of the hashed receipt line, so two renderers that disagree about
 * whether 4324 seconds is `1h 12m 04s` or `1h 12m 4s` produce two different leaf
 * hashes for the same charge, and one of them fails to verify against the seal. A
 * renderer that drifts by one space breaks every proof it touches.
 *
 * Several modules render these strings (the landing page, the public meter, the
 * dashboard, compute). They all import this one definition;
 * `test/harness/receipt.ts` re-exports it.
 */

export type ReceiptKind =
  | 'machine'
  | 'output'
  | 'deposit'
  | 'payout'
  | 'refund'
  | 'grant'
  | 'adjustment';

/** The middle dot, with a space either side. One separator, used everywhere. */
const SEP = ' · ';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * The three duration forms, chosen by magnitude. There is no fourth.
 *
 *     < 60      Ns              9s
 *     < 3600    Mm SSs          1m 12s
 *     else      Hh MMm SSs      1h 12m 04s
 */
export function duration(seconds: number): string {
  if (!Number.isInteger(seconds) || seconds < 0) {
    throw new Error(`duration: whole non-negative seconds only, got ${seconds}`);
  }
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m ${pad2(seconds % 60)}s`;
  }
  const hours = Math.floor(seconds / 3600);
  const rest = seconds % 3600;
  return `${hours}h ${pad2(Math.floor(rest / 60))}m ${pad2(rest % 60)}s`;
}

/** `rtx 4090 · 9s` */
export function machineWhat(displayName: string, meteredSeconds: number): string {
  return `${displayName}${SEP}${duration(meteredSeconds)}`;
}

/**
 * `picture · wide`, `clip · 5s`, `voice · 22s`, or `picture · wide × 3`.
 *
 * A clip and a voice recording have a length, and the length is what the buyer
 * recognises on their receipt: `clip · 5s`, not `clip × 1`. A picture has none, so its
 * line is the model name, with the count appended only when more than one was bought.
 *
 *   clip   contentSeconds = 5 * unit_count, known before the work starts
 *   voice  contentSeconds = the recording's actual length, known once it is made
 *   image  contentSeconds omitted
 */
export function outputWhat(
  displayName: string,
  options: { unitCount: number; contentSeconds?: number },
): string {
  const { unitCount, contentSeconds } = options;
  if (!Number.isInteger(unitCount) || unitCount < 1) {
    throw new Error(`outputWhat: unit_count must be a positive integer, got ${unitCount}`);
  }
  if (contentSeconds !== undefined) return `${displayName}${SEP}${duration(contentSeconds)}`;
  return unitCount === 1 ? displayName : `${displayName} × ${unitCount}`;
}

/** `clip · 5s` for one unit, `clip · 15s` for three. Five seconds per unit, by definition. */
export function clipWhat(displayName: string, unitCount: number): string {
  return outputWhat(displayName, { unitCount, contentSeconds: 5 * unitCount });
}

/** `voice · 22s`. The length of the recording, which is only known once it is made. */
export function voiceWhat(displayName: string, recordingSeconds: number): string {
  return outputWhat(displayName, { unitCount: 1, contentSeconds: recordingSeconds });
}

/** `top-up · USDG` */
export function depositWhat(asset: string): string {
  return `top-up${SEP}${asset}`;
}

/** `payout · USDG` */
export function payoutWhat(asset: string): string {
  return `payout${SEP}${asset}`;
}

/** `refund · picture · wide`: the original line's `what`, prefixed. */
export function refundWhat(originalWhat: string): string {
  return `refund${SEP}${originalWhat}`;
}

/** `credit · launch` */
export function grantWhat(campaign = 'launch'): string {
  return `credit${SEP}${campaign}`;
}

/** `adjustment · provider invoice` */
export function adjustmentWhat(reason: string): string {
  return `adjustment${SEP}${reason}`;
}
