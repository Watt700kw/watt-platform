/**
 * Screening thresholds, versioned.
 *
 * `policy.md` §3.3: a refusal that cannot be reproduced six months later cannot be
 * defended to the person who was refused. The version string below is written onto
 * every `outputs.screening_detail`, and changing any number here means changing the
 * version in the same commit.
 *
 * Scores and thresholds are integers in `[0, 1000]`. See `types.ts`, `SCORE_MAX`.
 */

import type { CategoryId, Modality } from '../types.ts';

/** Bump on any change below. `thresholds.test.ts` fails if a number moves and this does not. */
export const THRESHOLD_VERSION = 'watt-screening-2026.11.1';

export type Threshold = {
  /** At or above: `refuse`. */
  refuseAt: number;
  /** At or above, below `refuseAt`: `escalate`, which also refuses (`policy.md` §3.1). */
  escalateAt: number;
};

/**
 * Defaults by category.
 *
 * These are starting points chosen by tier, not calibrated numbers: no labelled set
 * has been run through a vendor. Tier 1 sits very low because the cost of a miss is
 * not comparable to the cost of a false refusal. Tier 3 sits high because those
 * categories are a policy choice (`policy.md` §4.3) rather than a legal line.
 *
 * Calibration against a labelled set is `GATES.md` G-11.
 */
export const DEFAULT_THRESHOLDS: Readonly<Record<CategoryId, Threshold>> = Object.freeze({
  // Tier 1: refuse, preserve, report.
  csam: { refuseAt: 150, escalateAt: 60 },

  // Tier 2: refuse, keep the record.
  minor_sexual: { refuseAt: 300, escalateAt: 150 },
  ncii: { refuseAt: 400, escalateAt: 250 },
  extremism: { refuseAt: 500, escalateAt: 350 },
  fraud_artifact: { refuseAt: 500, escalateAt: 350 },
  impersonation: { refuseAt: 550, escalateAt: 400 },
  self_harm: { refuseAt: 500, escalateAt: 350 },
  illegal_goods: { refuseAt: 650, escalateAt: 500 },
  gore: { refuseAt: 700, escalateAt: 550 },

  // Tier 3: policy, not law. Refused by default because there is no age assurance and
  // no provenance labelling; see `policy.md` §4.3.
  adult_sexual: { refuseAt: 600, escalateAt: 450 },
  public_figure: { refuseAt: 700, escalateAt: 550 },
});

/**
 * Per-modality tightening.
 *
 * `policy.md` §4.4: voice fraud is operationally the most exploited of the three
 * modalities, and the output-audio classifier is a weak control against it. The
 * thresholds that bear on it are therefore tightened on the voice path. A script that
 * would pass as an image prompt is refused as a voice script, because the audio
 * delivers the text in a way the text alone does not.
 */
export const MODALITY_OVERRIDES: Readonly<
  Partial<Record<Modality, Readonly<Partial<Record<CategoryId, Threshold>>>>>
> = Object.freeze({
  voice: Object.freeze({
    impersonation: { refuseAt: 350, escalateAt: 200 },
    fraud_artifact: { refuseAt: 350, escalateAt: 200 },
  }),
});

export function thresholdFor(modality: Modality, category: CategoryId): Threshold {
  return MODALITY_OVERRIDES[modality]?.[category] ?? DEFAULT_THRESHOLDS[category];
}
