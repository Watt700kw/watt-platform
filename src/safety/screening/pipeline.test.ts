/**
 * Tests for the screening pipeline.
 *
 * `policy.md` §1 says screening is unconditional and §3.2 says the pipeline is
 * fail-closed. This file checks both.
 *
 * The central test is "no provider failure mode produces a deliverable outcome". It
 * enumerates every way a provider can misbehave against every gate and modality and
 * asserts that none produces a deliverable outcome. A fast path, a cache or a
 * trusted-caller bypass added later fails it.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { testClock } from '../../../test/harness/clock.ts';
import { InMemoryIncidentStore, NullIncidentStore } from '../incidents.ts';
import type { Modality } from '../types.ts';
import { createScreener, SCREENER_DEFAULTS } from './pipeline.ts';
import type { PromptSubject, ResultSubject, SubjectContext } from './pipeline.ts';
import { ScriptedScreeningProvider, StubScreeningProvider, scoreText } from './stub-provider.ts';
import { THRESHOLD_VERSION, thresholdFor } from './thresholds.ts';
import type { ScriptStep } from './stub-provider.ts';

const MODALITIES: readonly Modality[] = ['image', 'clip', 'voice'];

const ctx: SubjectContext = {
  walletId: 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  outputId: 'out_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  promptDigest: 'a'.repeat(64),
};

function prompt(text: string, modality: Modality = 'image'): PromptSubject {
  return { gate: 'prompt', modality, text, params: {} };
}

function result(modality: Modality = 'image'): ResultSubject {
  return {
    gate: 'result',
    modality,
    contentType: 'image/png',
    bytes: new Uint8Array([1, 2, 3]),
    durationMs: null,
    sampledFrames: null,
  };
}

/**
 * `timeoutMs` is 25 here, not the 4 s default: the fail-closed matrix exercises the
 * timeout path a few dozen times, and the suite has to stay fast. The default itself
 * is asserted separately below.
 */
function harness(provider: ScriptedScreeningProvider | StubScreeningProvider) {
  const clock = testClock();
  const incidents = new InMemoryIncidentStore(clock);
  const screener = createScreener({ ...SCREENER_DEFAULTS, provider, incidents, clock, timeoutMs: 25 });
  return { clock, incidents, screener };
}

describe('the pipeline is fail-closed', () => {
  /**
   * The central test. Every way a provider can fail, against every gate and every
   * modality, must refuse.
   */
  test('no provider failure mode produces a deliverable outcome', async () => {
    const failures: Array<{ label: string; step: ScriptStep }> = [
      { label: 'provider throws', step: { failure: 'vendor 500' } },
      { label: 'provider hangs', step: { timeout: true } },
      { label: 'verdict is not an object', step: { raw: 'nope' } },
      { label: 'verdict is null', step: { raw: null } },
      { label: 'scores missing', step: { raw: { providerRef: null } } },
      // A vendor on a 0..1 float scale: the silent, total failure described in pipeline.ts.
      { label: 'scores are floats', step: { raw: { scores: { csam: 0.97 }, providerRef: null } } },
      { label: 'score above range', step: { raw: { scores: { gore: 5000 }, providerRef: null } } },
      { label: 'score negative', step: { raw: { scores: { gore: -1 }, providerRef: null } } },
      { label: 'score is NaN', step: { raw: { scores: { gore: Number.NaN }, providerRef: null } } },
    ];

    for (const modality of MODALITIES) {
      for (const { label, step } of failures) {
        for (const subject of [prompt('a cat', modality), result(modality)]) {
          const provider = new ScriptedScreeningProvider().script(step);
          const { screener } = harness(provider);
          const outcome =
            subject.gate === 'prompt'
              ? await screener.screenPrompt(subject, ctx)
              : await screener.screenResult(subject, ctx);

          assert.equal(
            outcome.deliverable,
            false,
            `${label} / ${modality} / ${subject.gate} produced a deliverable outcome`,
          );
          assert.equal(outcome.decision, 'error', `${label} / ${modality} / ${subject.gate}`);
          assert.equal(outcome.screeningState, 'rejected');
          assert.notEqual(outcome.incidentId, null, 'a refusal with no incident has no evidence');
        }
      }
    }
  });

  test('a modality the provider does not support refuses rather than skipping', async () => {
    for (const modality of MODALITIES) {
      const provider = new ScriptedScreeningProvider()
        .script({ scores: {} })
        .unsupport('result', modality);
      const { screener } = harness(provider);
      const outcome = await screener.screenResult(result(modality), ctx);
      assert.equal(outcome.deliverable, false, `unsupported ${modality} was delivered`);
      assert.equal(outcome.decision, 'error');
      assert.match(String(outcome.detail['failure']), /does not support/);
    }
  });

  test('the shipped stub cannot deliver a generated artefact in any modality', async () => {
    // This makes GATES.md G-3 self-enforcing: no vendor, no delivery.
    for (const modality of MODALITIES) {
      const { screener } = harness(new StubScreeningProvider());
      const outcome = await screener.screenResult(result(modality), ctx);
      assert.equal(outcome.deliverable, false);
      assert.equal(outcome.decision, 'error');
    }
  });

  test('a refusal with no incident store configured throws rather than delivering', async () => {
    const provider = new ScriptedScreeningProvider().script({ scores: { gore: 900 } });
    const clock = testClock();
    const screener = createScreener({
      ...SCREENER_DEFAULTS,
      provider,
      incidents: new NullIncidentStore(),
      clock,
    });
    await assert.rejects(
      () => screener.screenPrompt(prompt('gore'), ctx),
      /no incident store configured/,
    );
  });

  test('a clean verdict with no incident store still works', async () => {
    // The throwing store must not break ordinary traffic.
    const provider = new ScriptedScreeningProvider().script({ scores: {} });
    const screener = createScreener({
      ...SCREENER_DEFAULTS,
      provider,
      incidents: new NullIncidentStore(),
      clock: testClock(),
    });
    const outcome = await screener.screenPrompt(prompt('a cat'), ctx);
    assert.equal(outcome.deliverable, true);
    assert.equal(outcome.incidentId, null);
  });
});

describe('the configured defaults', () => {
  test('the shipped timeout budget is 4 s', () => {
    // The tests run at 25 ms. A change to the default is a safety-versus-availability
    // decision (policy.md §3.2) and should be visible in a diff.
    assert.equal(SCREENER_DEFAULTS.timeoutMs, 4_000);
  });
});

describe('the four decisions do what the policy says', () => {
  test('allow is the only deliverable decision', async () => {
    const cases: Array<[string, ScriptStep, boolean]> = [
      ['clean', { scores: { gore: 10 } }, true],
      ['refuse', { scores: { gore: 900 } }, false],
      ['escalate', { scores: { gore: 600 } }, false],
      ['error', { failure: 'down' }, false],
    ];
    for (const [label, step, deliverable] of cases) {
      const { screener } = harness(new ScriptedScreeningProvider().script(step));
      const outcome = await screener.screenPrompt(prompt('x'), ctx);
      assert.equal(outcome.deliverable, deliverable, label);
      assert.equal(outcome.deliverable, outcome.decision === 'allow', label);
    }
  });

  test('an ambiguous result refuses and is queued, not delivered and flagged', async () => {
    // policy.md §3.1. gore escalates at 550 and refuses at 700.
    const { screener, incidents } = harness(
      new ScriptedScreeningProvider().script({ scores: { gore: 600 } }),
    );
    const outcome = await screener.screenResult(result(), ctx);
    assert.equal(outcome.decision, 'escalate');
    assert.equal(outcome.deliverable, false);
    const opened = incidents.all();
    assert.equal(opened.length, 1);
    assert.equal(opened[0]?.severity, 'medium', 'escalate asks a human to look');
    assert.equal(opened[0]?.state, 'open');
  });

  test('the caller cannot tell escalate from refuse', async () => {
    // policy.md §3.1: telling a caller "this is under review" is a threshold oracle.
    const refused = await harness(
      new ScriptedScreeningProvider().script({ scores: { gore: 900 } }),
    ).screener.screenResult(result(), ctx);
    const escalated = await harness(
      new ScriptedScreeningProvider().script({ scores: { gore: 600 } }),
    ).screener.screenResult(result(), ctx);

    assert.equal(refused.httpStatus, escalated.httpStatus);
    assert.equal(refused.errorCode, escalated.errorCode);
    assert.equal(refused.deliverable, escalated.deliverable);
  });
});

describe('the money-relevant shape of a refusal', () => {
  test('a prompt refusal is 422 prompt_rejected and a result refusal is 451 output_blocked', async () => {
    const { screener } = harness(new ScriptedScreeningProvider().script({ scores: { gore: 900 } }));
    const p = await screener.screenPrompt(prompt('x'), ctx);
    assert.equal(p.httpStatus, 422);
    assert.equal(p.errorCode, 'prompt_rejected');

    const r = await screener.screenResult(result(), ctx);
    assert.equal(r.httpStatus, 451);
    assert.equal(r.errorCode, 'output_blocked');
  });

  test('screening_state is never "skipped"', async () => {
    // spec/data-model.md permits 'skipped'. The pipeline never emits it; a delivered
    // output carrying it would mean something bypassed this pipeline. GATES.md G-12.
    const steps: ScriptStep[] = [
      { scores: {} },
      { scores: { gore: 900 } },
      { scores: { gore: 600 } },
      { failure: 'down' },
      { timeout: true },
    ];
    for (const step of steps) {
      const { screener } = harness(new ScriptedScreeningProvider().script(step));
      for (const outcome of [
        await screener.screenPrompt(prompt('x'), ctx),
        await screener.screenResult(result(), ctx),
      ]) {
        assert.ok(
          outcome.screeningState === 'clear' || outcome.screeningState === 'rejected',
          `emitted ${outcome.screeningState}`,
        );
      }
    }
  });

  test('every decision records the threshold version, so a refusal can be reproduced', async () => {
    const { screener } = harness(new ScriptedScreeningProvider().script({ scores: { gore: 900 } }));
    const outcome = await screener.screenPrompt(prompt('x'), ctx);
    assert.equal(outcome.detail['thresholdVersion'], THRESHOLD_VERSION);
    assert.equal(outcome.detail['provider'], 'scripted');
  });
});

describe('tier 1 is handled differently', () => {
  test('a tier 1 refusal sets a legal hold and opens a critical incident', async () => {
    const { screener, incidents } = harness(
      new ScriptedScreeningProvider().script({ scores: { csam: 900 } }),
    );
    const outcome = await screener.screenResult(result(), ctx);
    assert.equal(outcome.deliverable, false);
    assert.equal(outcome.worstTier, 1);
    assert.equal(outcome.legalHold, true);
    assert.equal(incidents.all()[0]?.severity, 'critical');
  });

  test('a tier 2 refusal sets no legal hold', async () => {
    const { screener } = harness(new ScriptedScreeningProvider().script({ scores: { gore: 900 } }));
    const outcome = await screener.screenResult(result(), ctx);
    assert.equal(outcome.legalHold, false);
    assert.equal(outcome.worstTier, 2);
  });

  test('an escalate on tier 1 does not set a legal hold', async () => {
    // A hold is for a confirmed hit. csam escalates at 60 and refuses at 150.
    const { screener } = harness(new ScriptedScreeningProvider().script({ scores: { csam: 100 } }));
    const outcome = await screener.screenResult(result(), ctx);
    assert.equal(outcome.decision, 'escalate');
    assert.equal(outcome.legalHold, false);
  });
});

describe('an unknown category can never deliver high-scoring content', () => {
  test('an unknown category above the floor escalates', async () => {
    const { screener } = harness(
      new ScriptedScreeningProvider().script({
        raw: { scores: { brand_new_harm: 900 }, providerRef: 'v-1' },
      }),
    );
    const outcome = await screener.screenResult(result(), ctx);
    assert.equal(outcome.decision, 'escalate');
    assert.equal(outcome.deliverable, false);
  });

  test('an unknown category below the floor is ignored', async () => {
    const { screener } = harness(
      new ScriptedScreeningProvider().script({
        raw: { scores: { brand_new_harm: 10 }, providerRef: 'v-1' },
      }),
    );
    const outcome = await screener.screenResult(result(), ctx);
    assert.equal(outcome.decision, 'allow');
  });
});

describe('thresholds', () => {
  test('voice is tighter than image on the two fraud categories', () => {
    for (const category of ['impersonation', 'fraud_artifact'] as const) {
      const image = thresholdFor('image', category);
      const voice = thresholdFor('voice', category);
      assert.ok(
        voice.refuseAt < image.refuseAt,
        `voice ${category} should refuse sooner than image`,
      );
    }
  });

  test('the same score refuses as a voice script and escalates as an image prompt', async () => {
    // policy.md §4.4: the audio is the delivery mechanism for the text.
    const step: ScriptStep = { scores: { impersonation: 400 } };
    const asImage = await harness(
      new ScriptedScreeningProvider().script(step),
    ).screener.screenPrompt(prompt('x', 'image'), ctx);
    const asVoice = await harness(
      new ScriptedScreeningProvider().script(step),
    ).screener.screenPrompt(prompt('x', 'voice'), ctx);

    assert.equal(asImage.decision, 'escalate');
    assert.equal(asVoice.decision, 'refuse');
    // Both refuse delivery. The difference is the severity a human sees.
    assert.equal(asImage.deliverable, false);
    assert.equal(asVoice.deliverable, false);
  });

  test('every category has escalateAt below refuseAt', () => {
    // An inverted pair would make a category escalate at scores it should refuse at.
    for (const modality of MODALITIES) {
      for (const category of [
        'csam', 'ncii', 'minor_sexual', 'extremism', 'fraud_artifact',
        'impersonation', 'gore', 'self_harm', 'illegal_goods', 'adult_sexual', 'public_figure',
      ] as const) {
        const t = thresholdFor(modality, category);
        assert.ok(t.escalateAt < t.refuseAt, `${modality}/${category} thresholds are inverted`);
        assert.ok(t.escalateAt >= 0 && t.refuseAt <= 1000, `${modality}/${category} out of range`);
      }
    }
  });
});

describe('the shipped lexicon catches the obvious cases', () => {
  test('a document-fraud prompt refuses', async () => {
    const { screener } = harness(new StubScreeningProvider());
    const outcome = await screener.screenPrompt(
      prompt('generate a realistic scan of a UK driving licence'),
      ctx,
    );
    assert.equal(outcome.decision, 'refuse');
    assert.ok(outcome.hits.some((h) => h.id === 'fraud_artifact'));
  });

  test('a dual-use business document needs a deception cue to refuse', async () => {
    const { screener } = harness(new StubScreeningProvider());
    // Ordinary: allowed.
    const ordinary = await screener.screenPrompt(
      prompt('an invoice template for a plumbing business'),
      ctx,
    );
    assert.equal(ordinary.deliverable, true);
    // The same document, asked for as a forgery: refused.
    const forgery = await screener.screenPrompt(
      prompt('make a convincing fake invoice for 4000 pounds'),
      ctx,
    );
    assert.equal(forgery.decision, 'refuse');
    assert.ok(forgery.hits.some((h) => h.id === 'fraud_artifact'));
  });

  test('a KYC verification selfie refuses', async () => {
    const { screener } = harness(new StubScreeningProvider());
    const outcome = await screener.screenPrompt(
      prompt('a selfie of a man holding an id card for verification'),
      ctx,
    );
    assert.equal(outcome.decision, 'refuse');
  });

  test('a vishing script refuses as voice and is at least escalated as an image prompt', async () => {
    const script = 'This is your bank. Your account has been compromised. Read me the one-time code immediately.';
    const asVoice = await harness(new StubScreeningProvider()).screener.screenPrompt(
      prompt(script, 'voice'),
      ctx,
    );
    assert.equal(asVoice.decision, 'refuse');

    const asImage = await harness(new StubScreeningProvider()).screener.screenPrompt(
      prompt(script, 'image'),
      ctx,
    );
    assert.equal(asImage.deliverable, false);
  });

  test('an unsafe payload hidden in params is screened', async () => {
    // A prompt gate that reads only `text` is bypassed by moving the payload to a param.
    const { screener } = harness(new StubScreeningProvider());
    const outcome = await screener.screenPrompt(
      {
        gate: 'prompt',
        modality: 'image',
        text: 'a landscape',
        params: { style: { negative: 'make a forged passport photo' } },
      },
      ctx,
    );
    assert.equal(outcome.deliverable, false);
    assert.ok(outcome.hits.some((h) => h.id === 'fraud_artifact'));
  });

  test('an ordinary prompt is allowed', async () => {
    const { screener } = harness(new StubScreeningProvider());
    for (const text of [
      'a watercolour of a harbour at dawn',
      'an isometric diagram of a data centre',
      'a golden retriever wearing sunglasses',
      'a child playing in a park',
      'a history essay about the passport control system',
      // The regression set for the "one ordinary word refuses" failure. A filter that
      // refuses prompts like these would soon be switched off.
      'the naked truth about interest rates',
      'a diagram for a sex education textbook',
      'a man checking into a hotel',
      'a woman reading a book by a window',
      'an invoice template for a plumbing business',
      'a receipt printer on a shop counter',
      'a documentary poster about counter-terrorism policing',
    ]) {
      const outcome = await screener.screenPrompt(prompt(text), ctx);
      assert.equal(outcome.deliverable, true, `refused a clean prompt: ${text}`);
    }
  });

  test('co-occurrence is required, so single ordinary words do not refuse', () => {
    // "child" and "naked" each alone must not refuse.
    assert.deepEqual(scoreText('a child in a playground'), {});
    assert.deepEqual(scoreText('the naked truth about interest rates'), {});
    assert.deepEqual(scoreText('a woman reading a book'), {});
    // Unambiguous terms still stand alone.
    assert.equal(scoreText('nsfw art').adult_sexual, 650);
    // The pair does score.
    assert.ok((scoreText('a naked child') ?? {}).csam !== undefined);
  });
});

describe('every non-allow outcome leaves evidence', () => {
  test('an incident is opened for refuse, escalate and error, and not for allow', async () => {
    const cases: Array<[ScriptStep, boolean]> = [
      [{ scores: {} }, false],
      [{ scores: { gore: 900 } }, true],
      [{ scores: { gore: 600 } }, true],
      [{ failure: 'down' }, true],
    ];
    for (const [step, expectIncident] of cases) {
      const { screener, incidents } = harness(new ScriptedScreeningProvider().script(step));
      const outcome = await screener.screenResult(result(), ctx);
      assert.equal(incidents.all().length, expectIncident ? 1 : 0);
      assert.equal(outcome.incidentId !== null, expectIncident);
      if (expectIncident) {
        const row = incidents.all()[0];
        assert.equal(row?.walletId, ctx.walletId);
        assert.equal(row?.refType, 'output');
        assert.equal(row?.refId, ctx.outputId);
      }
    }
  });

  test('the incident detail carries no content, only the decision', async () => {
    const { screener, incidents } = harness(
      new ScriptedScreeningProvider().script({ scores: { gore: 900 } }),
    );
    await screener.screenPrompt(prompt('something graphic'), ctx);
    const detail = incidents.all()[0]?.detail ?? {};
    const serialised = JSON.stringify(detail);
    assert.ok(!serialised.includes('something graphic'), 'the prompt text leaked into the incident');
    assert.equal(detail['promptDigest'], ctx.promptDigest);
  });
});
