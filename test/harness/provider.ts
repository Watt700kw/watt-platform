/**
 * The fake compute provider.
 *
 * Compute implements `ComputeProvider` more than once, so that the service never depends
 * on a single supplier. This implementation is the one every test uses: no credentials,
 * no money, no network, and failure modes that can be requested on purpose.
 *
 * The failure that must be tested and is almost impossible to arrange against a real
 * provider is `never_answers`: the machine is allocated, billed by the supplier, and
 * never comes up. `spec/errors.md` §2 promises the user is charged nothing in that case,
 * and `instances.ins_never_answered_never_charged` in `spec/data-model.md` §5.1 refuses
 * to record anything else.
 */

import { type Clock, systemClock } from './clock.ts';

export type ProviderOffer = {
  providerSku: string;
  machineClassSlug: string;
  region: string | null;
  available: boolean;
  availableCount: number;
  providerCostUcPerHour: number;
  observedAt: string;
};

export type ProviderInstanceState =
  | 'provisioning'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed';

export type ProviderAccess = {
  host: string;
  port: number;
  user: string;
  notebookUrl: string | null;
};

export type ProviderInstance = {
  providerInstanceId: string;
  providerSku: string;
  machineClassSlug: string;
  state: ProviderInstanceState;
  /** When the machine answered. Null means it never answered and is never charged. */
  answeredAt: string | null;
  stoppedAt: string | null;
  failureReason: string | null;
  access: ProviderAccess | null;
};

export type StartRequest = {
  providerSku: string;
  machineClassSlug: string;
  sshPublicKeys: string[];
  notebook: boolean;
};

/**
 * The one interface. The real adapters implement exactly this, so swapping a supplier is
 * a constructor argument rather than a rewrite.
 */
export interface ComputeProvider {
  readonly slug: string;
  listOffers(): Promise<ProviderOffer[]>;
  start(request: StartRequest): Promise<ProviderInstance>;
  get(providerInstanceId: string): Promise<ProviderInstance>;
  stop(providerInstanceId: string): Promise<ProviderInstance>;
}

/** What the next `start()` should do. Queue them to script a retry. */
export type Behaviour =
  /** Answers after `answerAfterMs`, then runs until stopped. The normal case. */
  | { kind: 'answers'; answerAfterMs?: number }
  /** Allocated, billed by the supplier, never comes up. The case that must cost the user nothing. */
  | { kind: 'never_answers' }
  /** Answers, runs, then the provider kills it. */
  | { kind: 'drops_after'; answerAfterMs?: number; dropAfterMs: number }
  /** `start()` throws. The adapter must surface `provider_unavailable`, not a 500. */
  | { kind: 'start_throws'; message?: string }
  /** `start()` reports no capacity. */
  | { kind: 'unavailable' }
  /** Answers with less memory than advertised. The full rental is refunded. */
  | { kind: 'wrong_size'; deliveredMemoryGb: number; answerAfterMs?: number };

export type FakeProviderOptions = {
  slug?: string;
  clock?: Clock;
  offers?: ProviderOffer[];
  /** Default behaviour once the scripted queue is empty. */
  defaultBehaviour?: Behaviour;
  /** How long after `start()` a machine answers, when the behaviour does not say. */
  answerAfterMs?: number;
};

export class ProviderCallFailed extends Error {
  readonly providerSlug: string;
  constructor(providerSlug: string, message: string) {
    super(message);
    this.name = 'ProviderCallFailed';
    this.providerSlug = providerSlug;
  }
}

type Internal = ProviderInstance & {
  startedAtMs: number;
  answerAtMs: number | null;
  dropAtMs: number | null;
  deliveredMemoryGb: number | null;
  /** Counts `stop()` calls, so a test can prove a doubled stop adds no charge. */
  stopCalls: number;
};

export class FakeComputeProvider implements ComputeProvider {
  readonly slug: string;
  private readonly clock: Clock;
  private readonly offers: ProviderOffer[];
  private readonly defaultBehaviour: Behaviour;
  private readonly answerAfterMs: number;
  private readonly queue: Behaviour[] = [];
  private readonly instances = new Map<string, Internal>();
  private sequence = 0;

  /** Every call, in order, for assertions. */
  readonly calls: Array<{ method: string; at: string; detail: string }> = [];

  constructor(options: FakeProviderOptions = {}) {
    this.slug = options.slug ?? 'fake';
    this.clock = options.clock ?? systemClock;
    this.offers = options.offers ?? [];
    this.answerAfterMs = options.answerAfterMs ?? 5_000;
    this.defaultBehaviour = options.defaultBehaviour ?? { kind: 'answers' };
  }

  /** Script the next `start()` calls. Two entries model "fails, then the retry works". */
  script(...behaviours: Behaviour[]): this {
    this.queue.push(...behaviours);
    return this;
  }

  /** Advance the fake provider's view of the world. Pair with a `testClock`. */
  private sync(instance: Internal): Internal {
    const now = this.clock.nowMs();
    if (instance.state === 'stopped' || instance.state === 'failed') return instance;

    if (instance.answerAtMs !== null && now >= instance.answerAtMs && instance.answeredAt === null) {
      instance.answeredAt = new Date(instance.answerAtMs).toISOString();
      instance.state = 'running';
      instance.access = {
        host: `${instance.providerInstanceId}.machines.invalid`,
        port: 22,
        user: 'root',
        notebookUrl: null,
      };
    }
    if (instance.dropAtMs !== null && now >= instance.dropAtMs && instance.state === 'running') {
      instance.state = 'failed';
      instance.stoppedAt = new Date(instance.dropAtMs).toISOString();
      instance.failureReason = 'provider_dropped';
    }
    return instance;
  }

  async listOffers(): Promise<ProviderOffer[]> {
    this.calls.push({ method: 'listOffers', at: this.clock.nowIso(), detail: '' });
    return this.offers.map((o) => ({ ...o, observedAt: this.clock.nowIso() }));
  }

  async start(request: StartRequest): Promise<ProviderInstance> {
    this.calls.push({ method: 'start', at: this.clock.nowIso(), detail: request.machineClassSlug });
    const behaviour = this.queue.shift() ?? this.defaultBehaviour;

    if (behaviour.kind === 'start_throws') {
      throw new ProviderCallFailed(this.slug, behaviour.message ?? 'provider refused the request');
    }
    if (behaviour.kind === 'unavailable') {
      throw new ProviderCallFailed(this.slug, 'no capacity');
    }

    this.sequence += 1;
    const now = this.clock.nowMs();
    const id = `${this.slug}-i-${String(this.sequence).padStart(6, '0')}`;

    const answerDelay =
      behaviour.kind === 'answers' || behaviour.kind === 'drops_after' || behaviour.kind === 'wrong_size'
        ? (behaviour.answerAfterMs ?? this.answerAfterMs)
        : null;

    const internal: Internal = {
      providerInstanceId: id,
      providerSku: request.providerSku,
      machineClassSlug: request.machineClassSlug,
      state: 'starting',
      answeredAt: null,
      stoppedAt: null,
      failureReason: null,
      access: null,
      startedAtMs: now,
      answerAtMs: answerDelay === null ? null : now + answerDelay,
      dropAtMs: behaviour.kind === 'drops_after' ? now + behaviour.dropAfterMs : null,
      deliveredMemoryGb: behaviour.kind === 'wrong_size' ? behaviour.deliveredMemoryGb : null,
      stopCalls: 0,
    };
    this.instances.set(id, internal);
    return snapshot(internal);
  }

  async get(providerInstanceId: string): Promise<ProviderInstance> {
    this.calls.push({ method: 'get', at: this.clock.nowIso(), detail: providerInstanceId });
    const found = this.instances.get(providerInstanceId);
    if (!found) throw new ProviderCallFailed(this.slug, `unknown instance ${providerInstanceId}`);
    return snapshot(this.sync(found));
  }

  async stop(providerInstanceId: string): Promise<ProviderInstance> {
    this.calls.push({ method: 'stop', at: this.clock.nowIso(), detail: providerInstanceId });
    const found = this.instances.get(providerInstanceId);
    if (!found) throw new ProviderCallFailed(this.slug, `unknown instance ${providerInstanceId}`);
    this.sync(found);
    found.stopCalls += 1;
    if (found.state !== 'stopped' && found.state !== 'failed') {
      found.state = 'stopped';
      found.stoppedAt = this.clock.nowIso();
    }
    // A second stop does not move `stoppedAt`. A provider that reports the stop twice
    // must not be able to extend the meter — see spec/data-model.md §5.2.
    return snapshot(found);
  }

  /** How many times `stop()` was called for an instance. For the doubled-stop test. */
  stopCallCount(providerInstanceId: string): number {
    return this.instances.get(providerInstanceId)?.stopCalls ?? 0;
  }

  /** What the machine actually delivered, for the `wrong_size` behaviour. */
  deliveredMemoryGb(providerInstanceId: string): number | null {
    return this.instances.get(providerInstanceId)?.deliveredMemoryGb ?? null;
  }

  /**
   * Report a stop that happened in the past — a provider telling us late. The meter must
   * bill to `atIso`, not to now, and must not bill at all past a stop it already
   * recorded.
   */
  reportLateStop(providerInstanceId: string, atIso: string): ProviderInstance {
    const found = this.instances.get(providerInstanceId);
    if (!found) throw new ProviderCallFailed(this.slug, `unknown instance ${providerInstanceId}`);
    found.state = 'stopped';
    found.stoppedAt = atIso;
    found.stopCalls += 1;
    return snapshot(found);
  }
}

function snapshot(internal: Internal): ProviderInstance {
  return {
    providerInstanceId: internal.providerInstanceId,
    providerSku: internal.providerSku,
    machineClassSlug: internal.machineClassSlug,
    state: internal.state,
    answeredAt: internal.answeredAt,
    stoppedAt: internal.stoppedAt,
    failureReason: internal.failureReason,
    access: internal.access === null ? null : { ...internal.access },
  };
}

export type ModelOutcome =
  | { kind: 'ready'; bytes?: number; contentType?: string; width?: number; height?: number; durationMs?: number }
  /** The provider broke it. The user must be refunded and we still pay the cost. */
  | { kind: 'failed'; failureCode?: string }
  /** The provider was unreachable. */
  | { kind: 'unavailable' };

export type ModelResult = {
  providerRequestId: string;
  outcome: ModelOutcome;
  /** What this attempt cost us, whether or not it worked. A failed output is still billed to us. */
  providerCostUc: number;
};

/**
 * The fake model provider.
 *
 * `providerCostUc` is returned even on a failure, on purpose: that is the fact behind
 * `spec/ledger.md` §9.2. A refunded output has negative margin, and the public books
 * publish it.
 */
export class FakeModelProvider {
  readonly slug: string;
  private readonly clock: Clock;
  private readonly queue: ModelOutcome[] = [];
  private readonly defaultOutcome: ModelOutcome;
  private sequence = 0;
  readonly calls: Array<{ model: string; at: string; promptChars: number }> = [];

  constructor(options: { slug?: string; clock?: Clock; defaultOutcome?: ModelOutcome } = {}) {
    this.slug = options.slug ?? 'fake-models';
    this.clock = options.clock ?? systemClock;
    this.defaultOutcome = options.defaultOutcome ?? { kind: 'ready' };
  }

  script(...outcomes: ModelOutcome[]): this {
    this.queue.push(...outcomes);
    return this;
  }

  async run(args: { modelSlug: string; prompt: string; providerCostUcPerUnit: number; unitCount: number }): Promise<ModelResult> {
    this.calls.push({ model: args.modelSlug, at: this.clock.nowIso(), promptChars: args.prompt.length });
    const outcome = this.queue.shift() ?? this.defaultOutcome;
    this.sequence += 1;
    if (outcome.kind === 'unavailable') {
      throw new ProviderCallFailed(this.slug, 'model provider unreachable');
    }
    return {
      providerRequestId: `${this.slug}-r-${String(this.sequence).padStart(6, '0')}`,
      outcome,
      providerCostUc: args.providerCostUcPerUnit * args.unitCount,
    };
  }
}
