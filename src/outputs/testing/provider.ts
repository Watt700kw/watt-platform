/**
 * The model-provider adapter over the harness `FakeModelProvider`, and a scriptable
 * one.
 *
 * `FakeModelProvider` in `test/harness/provider.ts` returns
 * `{ kind: 'ready', bytes?: … }` where `bytes` is a count, not content. The result
 * gate takes `ResultSubject.bytes: Uint8Array`, so with the harness alone there is
 * nothing to screen and the result half of `GATES.md` G-3 cannot be exercised. This
 * adapter synthesises content of the declared length. The synthesis is deterministic,
 * so a failing screening test prints the same bytes on every run.
 *
 * `ScriptedModelProvider` is this module's own double. A failure-injection test needs
 * to script a result-gate outcome against specific bytes, which the harness cannot
 * express.
 *
 * This directory is test support, not production code, as `src/mcp/testing` is.
 * Nothing under `src/outputs/*.ts` imports it, and `gates.test.ts` asserts that.
 */

import { createHash } from 'node:crypto';

import { ProviderCallFailed, type FakeModelProvider } from '#harness/provider';
import { providerCostFor } from '../../models/index.ts';
import {
  ProviderUnreachable,
  type GenerationRequest,
  type GenerationResult,
  type ModelProvider,
} from '../ports.ts';

/**
 * Deterministic bytes of a given length, derived from a seed.
 *
 * Not random: an artefact that differed per run could produce a screening verdict that
 * differed per run.
 */
export function syntheticBytes(seed: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let block = createHash('sha256').update(seed).digest();
  let offset = 0;
  while (offset < length) {
    const take = Math.min(block.length, length - offset);
    out.set(block.subarray(0, take), offset);
    offset += take;
    block = createHash('sha256').update(block).digest();
  }
  return out;
}

const DEFAULT_BYTES = 1024;

/** Dimensions for a kind, so a `ready` output carries the fields `Output` declares. */
function shapeFor(request: GenerationRequest): {
  width: number | null;
  height: number | null;
  durationMs: number | null;
} {
  switch (request.model.kind) {
    case 'image':
      return { width: 1344, height: 768, durationMs: null };
    case 'clip':
      return { width: 1280, height: 720, durationMs: request.unitCount * 5000 };
    case 'voice':
      return { width: null, height: null, durationMs: null };
  }
}

/**
 * The harness `FakeModelProvider`, adapted to the port, with content attached.
 *
 * `script()` on the underlying fake still works. A test drives its failure modes
 * (`ready`, `failed`, `unavailable`), and this adapter maps them onto the two arms the
 * contract distinguishes: a provider that ran and failed (`output_failed`, 502,
 * reversed) and one that could not be reached (`ProviderUnreachable`).
 */
export class HarnessModelProvider implements ModelProvider {
  readonly slug: string;
  readonly #fake: FakeModelProvider;

  constructor(fake: FakeModelProvider) {
    this.#fake = fake;
    this.slug = fake.slug;
  }

  async generate(request: GenerationRequest, _signal: AbortSignal): Promise<GenerationResult> {
    let result: Awaited<ReturnType<FakeModelProvider['run']>>;
    try {
      result = await this.#fake.run({
        modelSlug: request.model.slug,
        prompt: request.prompt,
        providerCostUcPerUnit: request.model.providerCostUcPerUnit,
        unitCount: request.unitCount,
      });
    } catch (cause: unknown) {
      if (cause instanceof ProviderCallFailed) {
        throw new ProviderUnreachable(this.slug, cause.message);
      }
      throw cause;
    }

    if (result.outcome.kind === 'failed') {
      return {
        kind: 'failed',
        reason: result.outcome.failureCode ?? 'the provider returned something unusable',
        providerRequestId: result.providerRequestId,
        providerCostUc: result.providerCostUc,
      };
    }
    if (result.outcome.kind === 'unavailable') {
      throw new ProviderUnreachable(this.slug, 'model provider unreachable');
    }

    const shape = shapeFor(request);
    const length = result.outcome.bytes ?? DEFAULT_BYTES;
    return {
      kind: 'ready',
      artefact: {
        bytes: syntheticBytes(`${request.outputId}:${request.prompt}`, length),
        contentType: result.outcome.contentType ?? request.model.outputContentType,
        width: result.outcome.width ?? shape.width,
        height: result.outcome.height ?? shape.height,
        durationMs: result.outcome.durationMs ?? shape.durationMs,
        /* One frame per second of clip, the sample rate stated in `policy.md` §2.2. A
         * still image samples itself; audio has no frames. */
        sampledFrames:
          request.model.kind === 'clip'
            ? Array.from({ length: request.unitCount * 5 }, (_v, i) =>
                syntheticBytes(`${request.outputId}:frame:${String(i)}`, 64),
              )
            : null,
      },
      providerRequestId: result.providerRequestId,
      providerCostUc: result.providerCostUc,
    };
  }
}

/** One scripted step for `ScriptedModelProvider`. */
export type ProviderStep =
  | { readonly ready: { readonly bytes?: Uint8Array; readonly contentType?: string } }
  | { readonly failed: string }
  | { readonly unreachable: string }
  /** Never resolves, so the generation timeout can be exercised. */
  | { readonly hang: true };

/** This module's own double. Test support; the delivery path never imports it. */
export class ScriptedModelProvider implements ModelProvider {
  readonly slug = 'scripted-models';
  #steps: ProviderStep[] = [];
  #index = 0;
  readonly calls: GenerationRequest[] = [];

  script(...steps: ProviderStep[]): this {
    this.#steps = steps;
    this.#index = 0;
    return this;
  }

  async generate(request: GenerationRequest, signal: AbortSignal): Promise<GenerationResult> {
    this.calls.push(request);
    const step = this.#steps[Math.min(this.#index, this.#steps.length - 1)] ?? { ready: {} };
    this.#index += 1;
    const providerCostUc = providerCostFor(request.model, request.unitCount);

    if ('unreachable' in step) throw new ProviderUnreachable(this.slug, step.unreachable);
    if ('failed' in step) {
      return { kind: 'failed', reason: step.failed, providerRequestId: null, providerCostUc };
    }
    if ('hang' in step) {
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }

    const shape = shapeFor(request);
    return {
      kind: 'ready',
      artefact: {
        bytes: step.ready.bytes ?? syntheticBytes(request.outputId, DEFAULT_BYTES),
        contentType: step.ready.contentType ?? request.model.outputContentType,
        width: shape.width,
        height: shape.height,
        durationMs: shape.durationMs,
        sampledFrames: request.model.kind === 'clip' ? [syntheticBytes('frame', 64)] : null,
      },
      providerRequestId: 'scripted-1',
      providerCostUc,
    };
  }
}
