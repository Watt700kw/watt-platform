/**
 * A typed client for the WATT HTTP contract.
 *
 * It covers only the operations the agent tool set needs. There is no method for
 * `POST /v1/keys`, `PATCH /v1/keys/{id}`, `POST /v1/keys/{id}/disable|enable` or
 * `POST /v1/payouts`. An API key can never manage keys and can never move money off the
 * platform (`spec/openapi.yaml`, `ApiKeyScope`), so the agent layer has no code that
 * could call those operations. A leaked key cannot widen its own access, and a
 * compromised agent cannot silence the switch that stops it. `tools.test.ts` asserts this
 * against the contract.
 *
 * Everything non-2xx throws a `WattError` carrying the code, the status, the details and
 * the `request_id`. Nothing here interprets money: amounts pass through as the integers
 * the contract sends.
 */

import { errorFromResponse, gatewayError, WattError } from './errors.ts';

/* ------------------------------------------------------------------- contract types */

export type MicroCredits = number;

export type Balance = {
  balance_uc: MicroCredits;
  held_uc: MicroCredits;
  available_uc: MicroCredits;
  refundable_uc: MicroCredits;
  granted_uc: MicroCredits;
  version: number;
  updated_at: string;
};

export type ApiKeyScope =
  | 'balance:read'
  | 'outputs:read'
  | 'outputs:write'
  | 'machines:read'
  | 'machines:write'
  | 'keys:read'
  | 'receipts:read'
  | 'ssh:read'
  | 'ssh:write';

export type Me = {
  wallet: { id: string; address: string; chain_id: number; status: string; created_at: string };
  credential: {
    type: 'session' | 'api_key';
    api_key_id?: string | null;
    scopes?: ApiKeyScope[];
    daily_cap_uc?: number | null;
    remaining_today_uc?: number | null;
  };
};

export type ApiKeyUsage = {
  api_key_id: string;
  daily_cap_uc: MicroCredits;
  days: Array<{ utc_date: string; spent_uc: MicroCredits; charge_count: number }>;
};

export type Model = {
  slug: string;
  display_name: string;
  kind: 'image' | 'clip' | 'voice';
  what_you_get: string;
  unit: 'image' | 'five_seconds' | 'hundred_words';
  price_uc_per_unit: MicroCredits;
  min_unit_count: number;
  max_unit_count: number;
  max_prompt_chars: number;
  params_schema?: Record<string, unknown>;
  available: boolean;
};

export type MachineClass = {
  slug: string;
  display_name: string;
  memory_gb: number;
  vcpus: number;
  ram_gb: number;
  disk_gb: number;
  rate_uc_per_hour: MicroCredits;
  rate_uc_per_second_display: string;
  available: boolean;
  updated_at: string;
};

export type Output = {
  id: string;
  model: string;
  kind: 'image' | 'clip' | 'voice';
  state: 'quoted' | 'queued' | 'running' | 'screening' | 'ready' | 'failed' | 'blocked' | 'expired' | 'deleted';
  unit_count: number;
  quoted_uc: MicroCredits;
  charged_uc: MicroCredits;
  refunded_uc: MicroCredits;
  failure_code?: string | null;
  file_url?: string | null;
  content_type?: string | null;
  bytes?: number | null;
  width?: number | null;
  height?: number | null;
  duration_ms?: number | null;
  receipt_id?: string | null;
  created_at: string;
  completed_at?: string | null;
  expires_at: string;
};

export type Instance = {
  id: string;
  machine_class: string;
  display_name?: string;
  state: 'requested' | 'provisioning' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  rate_uc_per_hour: MicroCredits;
  requested_at: string;
  answered_at?: string | null;
  stopped_at?: string | null;
  stop_reason?: string | null;
  metered_seconds: number;
  charged_uc: MicroCredits;
  attempt_count: number;
  seconds_of_balance_remaining?: number | null;
  notebook_url?: string | null;
};

export type InstanceAccess = {
  ssh: Record<string, unknown>;
  notebook?: Record<string, unknown>;
};

export type SshKey = {
  id: string;
  label: string;
  algorithm: 'ssh-ed25519' | 'ecdsa-sha2-nistp256' | 'ecdsa-sha2-nistp384' | 'ssh-rsa';
  fingerprint: string;
  created_at: string;
};

export type Receipt = {
  id: string;
  kind: string;
  ref: { type: string; id: string };
  hour: string;
  amount_uc: MicroCredits;
  direction: 'debit_user' | 'credit_user';
  entry_count?: number;
  state: 'open' | 'final' | 'sealed';
  line: Record<string, unknown>;
  leaf_hash?: string | null;
  seal_hour?: string | null;
  opened_at: string;
  finalized_at?: string | null;
  sealed_at?: string | null;
};

export type Page = { next_cursor: string | null; has_more: boolean };

export type OutputCreateRequest = {
  model: string;
  prompt: string;
  unit_count?: number;
  params?: Record<string, unknown>;
  max_price_uc?: MicroCredits;
};

export type InstanceCreateRequest =
  | { machine_class: string; ssh_key_ids: string[]; notebook?: boolean }
  | { auto: true; min_memory_gb: number; ssh_key_ids: string[]; notebook?: boolean };

/* ------------------------------------------------------------------------- client */

export type Credential = 'default' | 'session' | 'key' | 'none';

export type WattClientOptions = {
  baseUrl: string;
  apiKey?: string | null;
  sessionToken?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export type WattResponse<T> = {
  status: number;
  body: T;
  /** True when the server served this from its idempotency record. */
  idempotentReplay: boolean;
  requestId: string | null;
  headers: Headers;
};

type RequestSpec = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  credential?: Credential;
  extraHeaders?: Record<string, string>;
  /** Statuses to return rather than throw on. Used by the x402 challenge handshake. */
  expect?: number[];
};

export class WattClient {
  readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly sessionToken: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: WattClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey ?? null;
    this.sessionToken = options.sessionToken ?? null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Which credential the client will present by default: the key if it has one. */
  get defaultCredential(): 'key' | 'session' | 'none' {
    if (this.apiKey !== null) return 'key';
    if (this.sessionToken !== null) return 'session';
    return 'none';
  }

  private bearer(credential: Credential): string | null {
    const choice = credential === 'default' ? this.defaultCredential : credential;
    if (choice === 'key') return this.apiKey;
    if (choice === 'session') return this.sessionToken;
    return null;
  }

  async request<T>(spec: RequestSpec): Promise<WattResponse<T>> {
    const url = new URL(this.baseUrl + spec.path);
    for (const [name, value] of Object.entries(spec.query ?? {})) {
      if (value === undefined) continue;
      url.searchParams.set(name, String(value));
    }

    const headers: Record<string, string> = { accept: 'application/json' };
    const token = this.bearer(spec.credential ?? 'default');
    if (token !== null) headers['authorization'] = `Bearer ${token}`;
    if (spec.idempotencyKey !== undefined) headers['idempotency-key'] = spec.idempotencyKey;
    let payload: string | undefined;
    if (spec.body !== undefined) {
      payload = JSON.stringify(spec.body);
      headers['content-type'] = 'application/json';
    }
    Object.assign(headers, spec.extraHeaders ?? {});

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: spec.method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        signal: controller.signal,
      });
    } catch (cause: unknown) {
      const reason = cause instanceof Error ? cause.name : 'unknown';
      throw gatewayError(
        'dependency_unavailable',
        reason === 'AbortError'
          ? `The WATT API did not answer within ${this.timeoutMs} ms.`
          : 'The WATT API could not be reached.',
        { retry_after_seconds: 10 },
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    const requestId = response.headers.get('x-request-id');
    const replay = response.headers.get('idempotent-replay') === 'true';

    const expected = spec.expect ?? [];
    const ok = (response.status >= 200 && response.status < 300) || expected.includes(response.status);
    if (!ok) throw errorFromResponse(response.status, response.headers, text);

    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        throw new WattError({
          code: 'internal_error',
          message: `The WATT API answered ${response.status} with a body that is not JSON.`,
          status: response.status,
          requestId,
        });
      }
    }

    return {
      status: response.status,
      body: body as T,
      idempotentReplay: replay,
      requestId,
      headers: response.headers,
    };
  }

  /* reads */

  getMe(): Promise<WattResponse<Me>> {
    return this.request({ method: 'GET', path: '/v1/me' });
  }

  getBalance(): Promise<WattResponse<Balance>> {
    return this.request({ method: 'GET', path: '/v1/balance' });
  }

  getApiKeyUsage(keyId: string, query: { from?: string; to?: string } = {}): Promise<WattResponse<ApiKeyUsage>> {
    return this.request({ method: 'GET', path: `/v1/keys/${encodeURIComponent(keyId)}/usage`, query });
  }

  listModels(): Promise<WattResponse<{ data: Model[] }>> {
    return this.request({ method: 'GET', path: '/v1/models' });
  }

  listMachineClasses(): Promise<WattResponse<{ data: MachineClass[] }>> {
    return this.request({ method: 'GET', path: '/v1/machines' });
  }

  listOutputs(query: { cursor?: string; limit?: number; state?: string; kind?: string } = {}): Promise<
    WattResponse<{ data: Output[]; page: Page }>
  > {
    return this.request({ method: 'GET', path: '/v1/outputs', query });
  }

  getOutput(id: string): Promise<WattResponse<Output>> {
    return this.request({ method: 'GET', path: `/v1/outputs/${encodeURIComponent(id)}` });
  }

  /**
   * The bytes of a ready output.
   *
   * This is the one operation whose response is not JSON, so it does not go through
   * `request`. The declared content types are `image/png`, `image/jpeg`, `video/mp4` and
   * `audio/mpeg`. An error is still the JSON envelope, so a failure is parsed as usual
   * and only a 2xx is read as bytes.
   */
  async getOutputFile(
    id: string,
  ): Promise<{ bytes: Buffer; contentType: string; requestId: string | null }> {
    const url = `${this.baseUrl}/v1/outputs/${encodeURIComponent(id)}/file`;
    const headers: Record<string, string> = {};
    const token = this.bearer('default');
    if (token !== null) headers['authorization'] = `Bearer ${token}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
    } catch (cause: unknown) {
      const reason = cause instanceof Error ? cause.name : 'unknown';
      throw gatewayError(
        'dependency_unavailable',
        reason === 'AbortError'
          ? `The WATT API did not answer within ${this.timeoutMs} ms.`
          : 'The WATT API could not be reached.',
        { retry_after_seconds: 10 },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw errorFromResponse(response.status, response.headers, await response.text());
    }

    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      requestId: response.headers.get('x-request-id'),
    };
  }

  listInstances(query: { cursor?: string; limit?: number; state?: string } = {}): Promise<
    WattResponse<{ data: Instance[]; page: Page }>
  > {
    return this.request({ method: 'GET', path: '/v1/instances', query });
  }

  getInstance(id: string): Promise<WattResponse<Instance>> {
    return this.request({ method: 'GET', path: `/v1/instances/${encodeURIComponent(id)}` });
  }

  getInstanceAccess(id: string): Promise<WattResponse<InstanceAccess>> {
    return this.request({ method: 'GET', path: `/v1/instances/${encodeURIComponent(id)}/access` });
  }

  listSshKeys(): Promise<WattResponse<{ data: SshKey[] }>> {
    return this.request({ method: 'GET', path: '/v1/ssh-keys' });
  }

  listReceipts(query: { cursor?: string; limit?: number; from?: string; to?: string } = {}): Promise<
    WattResponse<{ data: Receipt[]; page: Page }>
  > {
    return this.request({ method: 'GET', path: '/v1/receipts', query });
  }

  getReceipt(id: string): Promise<WattResponse<Receipt>> {
    return this.request({ method: 'GET', path: `/v1/receipts/${encodeURIComponent(id)}` });
  }

  /* writes — the four the agent layer is allowed to make */

  createOutput(
    body: OutputCreateRequest,
    idempotencyKey: string,
    options: { credential?: Credential; payment?: string; expect?: number[] } = {},
  ): Promise<WattResponse<Output>> {
    return this.request({
      method: 'POST',
      path: '/v1/outputs',
      body,
      idempotencyKey,
      ...(options.credential === undefined ? {} : { credential: options.credential }),
      ...(options.payment === undefined ? {} : { extraHeaders: { 'x-payment': options.payment } }),
      ...(options.expect === undefined ? {} : { expect: options.expect }),
    });
  }

  createInstance(body: InstanceCreateRequest, idempotencyKey: string): Promise<WattResponse<Instance>> {
    return this.request({ method: 'POST', path: '/v1/instances', body, idempotencyKey });
  }

  stopInstance(id: string, idempotencyKey: string): Promise<WattResponse<Instance>> {
    return this.request({
      method: 'POST',
      path: `/v1/instances/${encodeURIComponent(id)}/stop`,
      idempotencyKey,
    });
  }

  createSshKey(
    body: { label: string; public_key: string },
    idempotencyKey: string,
  ): Promise<WattResponse<SshKey>> {
    return this.request({ method: 'POST', path: '/v1/ssh-keys', body, idempotencyKey });
  }

  deleteSshKey(id: string): Promise<WattResponse<null>> {
    return this.request({ method: 'DELETE', path: `/v1/ssh-keys/${encodeURIComponent(id)}` });
  }
}
