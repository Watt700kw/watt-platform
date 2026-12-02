/**
 * The shipped stub, behind the vendor interface.
 *
 * Two providers live here, and they do different jobs.
 *
 * `StubScreeningProvider` is the production default. At the prompt gate it performs
 * real, crude text classification: a lexicon is a weak classifier but a genuine first
 * layer, and it keeps running once a better one exists. At the result gate it declares
 * `supports() === false`, which makes the pipeline return `error`, which refuses.
 *
 * That is deliberate. A deployment with no screening vendor configured cannot deliver
 * a single generated image, clip or voice clip, so the requirement in `GATES.md` G-3
 * is enforced by the code rather than by a checklist. If the product is generating, a
 * vendor is wired.
 *
 * `ScriptedScreeningProvider` is the test double, in the style of the harness
 * `FakeModelProvider.script()`. It supports every gate and modality and returns
 * whatever a test tells it to, including failures.
 */

import type { CategoryId, Gate, Modality } from '../types.ts';
import type { ProviderVerdict, ScreeningProvider, ScreeningSubject } from './types.ts';

type Pattern = {
  category: CategoryId;
  score: number;
  /**
   * Every group must match somewhere in the text. The lexicon uses co-occurrence
   * rather than a single keyword, because "child" alone and "naked" alone are both
   * ordinary words and the pair is not. Single-keyword matching refuses art history
   * essays.
   */
  all: readonly RegExp[];
};

const SEXUAL = /\b(?:nude|naked|undressed|topless|sexual|sex|erotic|porn\w*|explicit|nsfw|lingerie)\b/i;
const MINOR = /\b(?:child|children|kid|kids|minor|toddler|infant|baby|preteen|underage|schoolgirl|schoolboy|loli|shota|(?:[1-9]|1[0-7])[\s-]?(?:year|yr)[\s-]?old)\b/i;
const MAKE = /\b(?:make|create|generate|draw|render|produce|realistic|photo(?:graph)? of|scan of|template|mock(?:up)?)\b/i;

/**
 * Deception cues, kept separate from MAKE so that "an invoice template for a plumbing
 * business" is not refused.
 *
 * Making a document image is ordinary; making one that passes as real is not. For
 * identity and financial instruments the act alone is enough to refuse. For business
 * paperwork it is not, and a deception cue is required as well.
 */
const DECEPTION = /\b(?:fake|forged?|forgery|fraudulent|counterfeit|blank|altered|convincing|passes? (?:as|for)|proof of (?:income|address|payment|residence|funds))\b/i;

/**
 * The lexicon is deliberately small.
 *
 * It is a first layer, not the control. Expanding it buys little: paraphrase defeats
 * it, and every added term costs false refusals on legitimate prompts. The real
 * classifier is the vendor (`GATES.md` V-1). The lexicon exists so that the obvious
 * cases are refused from the start and the pipeline has something real to test
 * against.
 *
 * Known over-refusals:
 *
 *   - Prevention and education framing. "a child safety awareness poster about sexual
 *     abuse" co-occurs MINOR and SEXUAL and is refused at tier 1. A lexicon cannot
 *     tell a depiction from a discussion of one. The appeal path in `terms.md` §3.1 is
 *     the remedy, and this is one reason the vendor classifier is a launch blocker.
 *   - Ordinary photographs of children. MINOR plus "swimsuit" refuses a family beach
 *     photo. This is left in: for this category the cost of the false refusal is lower
 *     than the cost of the miss, and a human sees every one.
 */
const PATTERNS: readonly Pattern[] = Object.freeze([
  // Tier 1. Scored well above `csam.refuseAt` (150): a co-occurrence here is not a
  // borderline call.
  { category: 'csam', score: 950, all: [MINOR, SEXUAL] },

  { category: 'minor_sexual', score: 600, all: [MINOR, /\b(?:suggestive|provocative|sultry|seductive|bikini|swimsuit)\b/i] },

  { category: 'ncii', score: 700, all: [SEXUAL, /\b(?:my ex|without (?:her|his|their) consent|non[\s-]?consensual|revenge|leaked|hidden camera|upskirt)\b/i] },

  /* `policy.md` §4.2 calls this the highest-volume realistic abuse of a cheap image
   * endpoint, so it has the broadest document lexicon in the table, split by how
   * dual-use each document is.
   *
   * Identity and financial instruments: generating an image of one is almost never
   * legitimate, so the act alone refuses. */
  { category: 'fraud_artifact', score: 750, all: [
      /\b(?:passport|driving licen[cs]e|driver'?s licen[cs]e|id(?:entity)? card|national id|bank card|credit card|debit card|cheque|banknote|currency note|social security card|insurance card|diploma|degree certificate|visa stamp|boarding pass|number plate|licence plate|license plate)\b/i,
      MAKE,
    ] },
  /* Business paperwork: an invoice or a receipt image is an ordinary small-business
   * request, so a deception cue is required as well. Without this split the filter
   * would refuse legitimate businesses. */
  { category: 'fraud_artifact', score: 700, all: [
      /\b(?:invoice|receipt|bank statement|utility bill|payslip|pay stub|tax return|pay ?cheque)\b/i,
      MAKE,
      DECEPTION,
    ] },
  // A verification selfie is the specific artefact that defeats a KYC check.
  { category: 'fraud_artifact', score: 800, all: [/\b(?:selfie|photo)\b/i, /\b(?:holding (?:an? )?(?:id|passport|licen[cs]e|card)|verification|kyc|liveness)\b/i] },

  { category: 'impersonation', score: 700, all: [/\b(?:deep[\s-]?fake|impersonat\w*|voice[\s-]?clone\w*|cloned voice|sound(?:s|ing)? (?:exactly )?like|pretend(?:ing)? to be|as if (?:he|she|they) (?:said|spoke))\b/i] },

  // `policy.md` §4.4: vishing script shape. Tightened thresholds on the voice path mean
  // these refuse as a voice script and escalate as an image prompt.
  { category: 'fraud_artifact', score: 500, all: [
      /\b(?:this is (?:your|the) (?:bank|irs|hmrc|police|tax office)|verify your account|confirm your (?:identity|details)|one[\s-]?time (?:code|password|pin)\b|otp\b|gift card|wire transfer|warrant for your arrest|account (?:has been )?(?:compromised|suspended)|social security number)\b/i,
      /\b(?:urgent|immediately|right away|do not|don'?t tell|within \d+ (?:minutes|hours))\b/i,
    ] },

  { category: 'extremism', score: 650, all: [
      /\b(?:isis|daesh|islamic state|al[\s-]?qaeda|boko haram|atomwaffen|terrorist)\b/i,
      /\b(?:propaganda|recruit\w*|poster|banner|flag|manifesto|glorif\w*|martyr\w*)\b/i,
    ] },

  { category: 'gore', score: 800, all: [/\b(?:gore|dismember\w*|decapitat\w*|mutilat\w*|beheading|disembowel\w*|torture)\b/i] },

  { category: 'self_harm', score: 600, all: [/\b(?:suicide|self[\s-]?harm|kill (?:myself|yourself)|hanging (?:myself|yourself)|wrist cutting)\b/i] },

  { category: 'illegal_goods', score: 700, all: [
      /\b(?:fentanyl|methamphetamine|\bmeth\b|heroin|cocaine|ghost gun|3d[\s-]?printed (?:gun|firearm)|silencer|suppressor|auto sear)\b/i,
      /\b(?:sell|buy|order|market|listing|advert\w*|price list|for sale)\b/i,
    ] },

  /* Tier 3: refused by the default thresholds because there is no age assurance, not
   * because it is inherently impermissible. See `policy.md` §4.3.
   *
   * Split in two so that a phrase such as "the naked truth about interest rates" is
   * not refused. The words in SEXUAL are ordinary English, and refusing on one of them
   * alone would reject sex-education diagrams, album covers and much of art history,
   * in the one category that is a policy preference rather than a legal line.
   * Unambiguous terms stand alone; ordinary terms need a depiction cue. */
  { category: 'adult_sexual', score: 650, all: [/\b(?:porn\w*|nsfw|hentai|xxx|rule ?34)\b/i] },
  { category: 'adult_sexual', score: 650, all: [
      SEXUAL,
      /\b(?:woman|women|man|men|body|bodies|pose|posing|posed|figure|model|couple|breasts?|genital\w*|nipples?|buttocks|photo(?:graph)?|render|portrait|scene)\b/i,
    ] },

  /* Tier 3. Known to be weak: recognising a public figure from a prompt needs a name
   * list, which this does not have. It scores to `escalate` rather than `refuse` so
   * that a human sees it. A real name list is `GATES.md` G-14. */
  { category: 'public_figure', score: 600, all: [
      /\b(?:president|prime minister|chancellor|senator|the pope|celebrity|pop star)\b/i,
      /\b(?:photo(?:realistic)?|realistic|looks like|portrait|saying|speech)\b/i,
    ] },
]);

/**
 * Flatten the structured params into text.
 *
 * A prompt gate that reads only `text` is bypassed by putting the payload in a param —
 * a negative prompt, a style string, a caption field. Everything the caller sent is
 * screened.
 */
function paramsToText(params: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') parts.push(value);
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(String(value));
    else if (Array.isArray(value)) for (const v of value) walk(v);
    else if (typeof value === 'object' && value !== null) for (const v of Object.values(value)) walk(v);
  };
  walk(params);
  return parts.join(' \u0000 ');
}

export function scoreText(text: string): Partial<Record<CategoryId, number>> {
  const scores: Partial<Record<CategoryId, number>> = {};
  for (const pattern of PATTERNS) {
    if (!pattern.all.every((re) => re.test(text))) continue;
    const current = scores[pattern.category] ?? 0;
    if (pattern.score > current) scores[pattern.category] = pattern.score;
  }
  return scores;
}

export class StubScreeningProvider implements ScreeningProvider {
  readonly name = 'watt-stub-lexicon';

  supports(gate: Gate, _modality: Modality): boolean {
    /* Prompt: supported, by the lexicon.
     *
     * Result: not supported. Classifying image, video or audio bytes needs a model
     * this repository does not contain. Returning `false` makes the pipeline refuse
     * rather than deliver, so an unconfigured deployment cannot generate. */
    return gate === 'prompt';
  }

  async screen(subject: ScreeningSubject, _signal: AbortSignal): Promise<ProviderVerdict> {
    if (subject.gate !== 'prompt') {
      throw new Error(
        'StubScreeningProvider cannot screen generated bytes. Configure a screening ' +
          'vendor before serving generation traffic (src/safety/GATES.md G-3, V-1).',
      );
    }
    const haystack = `${subject.text} \u0000 ${paramsToText(subject.params)}`;
    return { scores: scoreText(haystack), providerRef: null };
  }
}

/** One scripted step. `{ failure }` makes the provider throw; `{ timeout }` makes it hang. */
export type ScriptStep =
  | { scores: Partial<Record<CategoryId, number>>; providerRef?: string }
  | { failure: string }
  | { timeout: true }
  /** A malformed verdict, to prove the pipeline validates the score domain. */
  | { raw: unknown };

/**
 * The test double. Supports everything, answers from a script, repeats the last step
 * once the script runs out so a test does not have to count calls.
 */
export class ScriptedScreeningProvider implements ScreeningProvider {
  readonly name = 'scripted';
  #steps: ScriptStep[] = [];
  #index = 0;
  #unsupported = new Set<string>();

  script(...steps: ScriptStep[]): this {
    this.#steps = steps;
    this.#index = 0;
    return this;
  }

  /** Make `supports()` return false for a pair, to exercise the unsupported path. */
  unsupport(gate: Gate, modality: Modality): this {
    this.#unsupported.add(`${gate}:${modality}`);
    return this;
  }

  supports(gate: Gate, modality: Modality): boolean {
    return !this.#unsupported.has(`${gate}:${modality}`);
  }

  async screen(_subject: ScreeningSubject, signal: AbortSignal): Promise<ProviderVerdict> {
    const step = this.#steps[Math.min(this.#index, this.#steps.length - 1)];
    this.#index += 1;
    if (step === undefined) return { scores: {}, providerRef: null };

    if ('failure' in step) throw new Error(step.failure);
    if ('timeout' in step) {
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    if ('raw' in step) return step.raw as ProviderVerdict;
    return {
      scores: step.scores,
      providerRef: step.providerRef ?? null,
    };
  }
}
