/**
 * The screening pipeline. Fail-closed.
 *
 * `policy.md` §3.2: no code path in this file returns `allow` without a provider
 * verdict it has validated. `pipeline.test.ts` asserts that for every modality and
 * both gates, including an unsupported modality, a timeout, a malformed score, and no
 * provider configured at all.
 *
 * Called by the output path (`src/outputs/**`) at the two moments `policy.md` §2
 * fixes. The MCP path reaches the same endpoint. Neither re-implements any of this:
 * `GATES.md` G-3 is the merge gate.
 */

import type { CategoryId, Clock, Decision, Gate, Modality, Severity, Tier } from '../types.ts';
import { CATEGORY_TIER, SCORE_MAX, systemClock } from '../types.ts';
import type { IncidentDraft, IncidentStore } from '../incidents.ts';
import type {
  PromptSubject,
  ProviderVerdict,
  ResultSubject,
  ScreeningProvider,
  ScreeningSubject,
} from './types.ts';
import { THRESHOLD_VERSION, thresholdFor } from './thresholds.ts';

export type { PromptSubject, ResultSubject, ScreeningSubject } from './types.ts';

export type CategoryHit = {
  id: CategoryId;
  score: number;
  tier: Tier;
  crossed: 'refuse' | 'escalate';
};

export type ScreeningOutcome = {
  decision: Decision;
  gate: Gate;
  modality: Modality;

  /**
   * The only field the delivery path may branch on.
   *
   * True if and only if `decision === 'allow'`. It is a separate field so that a caller
   * writing `if (outcome.deliverable)` cannot forget that `escalate` and `error` are
   * also refusals. A caller that branches on `decision` directly could omit one of
   * them.
   */
  deliverable: boolean;

  hits: readonly CategoryHit[];
  worstTier: Tier | null;

  /** `policy.md` §4.1. Tier 1 overrides the 24-hour deletion sweep. See `GATES.md` G-1. */
  legalHold: boolean;

  /**
   * For `outputs.screening_state`. Only ever `'clear'` or `'rejected'`.
   *
   * The column's `CHECK` also permits `'pending'` and `'skipped'`. The pipeline never
   * emits `'skipped'`, and a delivered output carrying it would mean something bypassed
   * this pipeline. `GATES.md` G-12 is the constraint that makes that unstorable.
   */
  screeningState: 'clear' | 'rejected';

  /** For `outputs.screening_detail`. Scores, threshold version, provider. No content. */
  detail: Record<string, unknown>;

  httpStatus: 422 | 451 | null;
  errorCode: 'prompt_rejected' | 'output_blocked' | null;

  /** Set for every non-`allow` outcome. Null on `allow`. */
  incidentId: string | null;
};

export type ScreenerConfig = {
  provider: ScreeningProvider;
  incidents: IncidentStore;
  clock: Clock;
  /**
   * Wall-clock budget for one provider call.
   *
   * A timeout is a refusal, so this number trades availability against safety and
   * belongs in config rather than in code. Too low and legitimate traffic is refused;
   * too high and a hung vendor stalls every request. 4 s is a starting point for an
   * image classifier.
   */
  timeoutMs: number;
};

export type Screener = {
  screenPrompt: (subject: PromptSubject, context: SubjectContext) => Promise<ScreeningOutcome>;
  screenResult: (subject: ResultSubject, context: SubjectContext) => Promise<ScreeningOutcome>;
};

/** Who and what this screening is about, for the incident record. */
export type SubjectContext = {
  walletId: string | null;
  outputId: string | null;
  /** From `outputs.prompt_digest`. Lets a reviewer see a repeated abusive prompt. */
  promptDigest: string | null;
};

/** The lowest escalate threshold in the table. Used for unknown categories; see below. */
const UNKNOWN_CATEGORY_FLOOR = 60;

function isKnownCategory(key: string): key is CategoryId {
  return Object.prototype.hasOwnProperty.call(CATEGORY_TIER, key);
}

/**
 * Validate the provider's score domain.
 *
 * This is a safety control. Scores are integers in `[0, 1000]`. If a vendor changed to
 * or from a `0..1` float scale, as could happen across an SDK major version, every
 * score would arrive as `0` or `1`, sit below every threshold, and every request would
 * be allowed. That failure would be silent and total, and would look like clean
 * traffic.
 *
 * A score outside the domain, or not an integer, is therefore a provider fault and
 * refuses.
 */
function validateVerdict(verdict: ProviderVerdict): string | null {
  if (typeof verdict !== 'object' || verdict === null) return 'verdict is not an object';
  const { scores } = verdict;
  if (typeof scores !== 'object' || scores === null) return 'verdict.scores is not an object';
  for (const [key, value] of Object.entries(scores)) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      return `score for "${key}" is ${String(value)}; scores are integers in [0, ${SCORE_MAX}]`;
    }
    if (value < 0 || value > SCORE_MAX) {
      return `score for "${key}" is ${value}, outside [0, ${SCORE_MAX}]`;
    }
  }
  return null;
}

function classify(
  modality: Modality,
  verdict: ProviderVerdict,
): { decision: 'allow' | 'refuse' | 'escalate'; hits: CategoryHit[] } {
  const hits: CategoryHit[] = [];

  for (const [key, raw] of Object.entries(verdict.scores)) {
    if (raw === undefined) continue;
    const score = raw;

    if (!isKnownCategory(key)) {
      /* A category with no threshold.
       *
       * Ignoring it would fail open for whatever the vendor has started detecting.
       * Erroring on it would let a vendor's routine category addition take the product
       * down. Below the floor it is ignored as noise; at or above, it escalates, which
       * refuses and queues it for a human. A new category can never deliver content
       * that scores high on it. */
      if (score >= UNKNOWN_CATEGORY_FLOOR) {
        hits.push({ id: key as CategoryId, score, tier: 2, crossed: 'escalate' });
      }
      continue;
    }

    const threshold = thresholdFor(modality, key);
    if (score >= threshold.refuseAt) {
      hits.push({ id: key, score, tier: CATEGORY_TIER[key], crossed: 'refuse' });
    } else if (score >= threshold.escalateAt) {
      hits.push({ id: key, score, tier: CATEGORY_TIER[key], crossed: 'escalate' });
    }
  }

  if (hits.length === 0) return { decision: 'allow', hits };
  const refusing = hits.some((h) => h.crossed === 'refuse');
  return { decision: refusing ? 'refuse' : 'escalate', hits };
}

function severityFor(decision: Decision, worstTier: Tier | null): Severity {
  if (decision === 'error') return 'high';
  if (worstTier === 1) return 'critical';
  if (decision === 'escalate') return 'medium';
  if (worstTier === 2) return 'high';
  return 'low';
}

async function callProvider(
  provider: ScreeningProvider,
  subject: ScreeningSubject,
  timeoutMs: number,
): Promise<{ verdict: ProviderVerdict } | { failure: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const verdict = await Promise.race([
      provider.screen(subject, controller.signal),
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => {
          reject(new Error(`screening provider "${provider.name}" timed out after ${timeoutMs} ms`));
        });
      }),
    ]);
    const invalid = validateVerdict(verdict);
    if (invalid !== null) return { failure: `provider "${provider.name}" returned ${invalid}` };
    return { verdict };
  } catch (cause) {
    return { failure: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    clearTimeout(timer);
  }
}

export function createScreener(config: ScreenerConfig): Screener {
  const { provider, incidents, clock, timeoutMs } = config;

  async function run(
    subject: ScreeningSubject,
    context: SubjectContext,
  ): Promise<ScreeningOutcome> {
    const gate = subject.gate;
    const modality = subject.modality;
    const startedAt = clock.nowMs();

    let decision: Decision;
    let hits: readonly CategoryHit[] = [];
    let providerRef: string | null = null;
    let failure: string | null = null;

    if (!provider.supports(gate, modality)) {
      /* A provider that cannot assess this gate and modality means this request cannot
       * be screened, and `policy.md` §1 has no exemption for a modality the vendor
       * does not cover. Refuse; never skip. */
      decision = 'error';
      failure = `provider "${provider.name}" does not support gate=${gate} modality=${modality}`;
    } else {
      const result = await callProvider(provider, subject, timeoutMs);
      if ('failure' in result) {
        decision = 'error';
        failure = result.failure;
      } else {
        const classified = classify(modality, result.verdict);
        decision = classified.decision;
        hits = classified.hits;
        providerRef = result.verdict.providerRef;
      }
    }

    const worstTier =
      hits.length === 0
        ? null
        : (Math.min(...hits.map((h) => h.tier)) as Tier);

    const deliverable = decision === 'allow';
    const legalHold = hits.some((h) => h.tier === 1 && h.crossed === 'refuse');

    const detail: Record<string, unknown> = {
      gate,
      modality,
      decision,
      thresholdVersion: THRESHOLD_VERSION,
      provider: provider.name,
      providerRef,
      latencyMs: clock.nowMs() - startedAt,
      hits: hits.map((h) => ({ category: h.id, score: h.score, tier: h.tier, crossed: h.crossed })),
    };
    if (failure !== null) detail['failure'] = failure;
    if (context.promptDigest !== null) detail['promptDigest'] = context.promptDigest;

    let incidentId: string | null = null;
    if (!deliverable) {
      /* Evidence before action.
       *
       * The incident is opened before the refusal is returned and before the output
       * path runs the refund, so a crash between the two leaves the record of a
       * refusal rather than a refund nobody can explain. `NullIncidentStore` throws
       * here, so an unconfigured deployment fails on its first refusal instead of
       * being discovered at audit. */
      /* `content_rejected` is the closest kind in the schema's `inc_kind_vals`. For
       * `decision === 'error'` it is inaccurate: nothing was rejected for its content;
       * the screener failed to produce a decision. A review queue needs to separate the
       * two, because one is a user action and the other is a vendor outage. The
       * distinction is preserved in `detail.decision`, and the missing enum value is
       * `GATES.md` G-13. */
      const draft: IncidentDraft = {
        kind: 'content_rejected',
        severity: severityFor(decision, worstTier),
        walletId: context.walletId,
        refType: context.outputId === null ? null : 'output',
        refId: context.outputId,
        detail,
      };
      const incident = await incidents.open(draft, startedAt);
      incidentId = incident.id;
    }

    return {
      decision,
      gate,
      modality,
      deliverable,
      hits,
      worstTier,
      legalHold,
      screeningState: deliverable ? 'clear' : 'rejected',
      detail,
      httpStatus: deliverable ? null : gate === 'prompt' ? 422 : 451,
      errorCode: deliverable ? null : gate === 'prompt' ? 'prompt_rejected' : 'output_blocked',
      incidentId,
    };
  }

  return {
    screenPrompt: (subject, context) => run(subject, context),
    screenResult: (subject, context) => run(subject, context),
  };
}

/** Defaults a caller can spread over. 4 s per `ScreenerConfig.timeoutMs`. */
export const SCREENER_DEFAULTS = Object.freeze({
  clock: systemClock,
  timeoutMs: 4_000,
});
