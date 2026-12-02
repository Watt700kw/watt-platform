/**
 * The tool set.
 *
 * Eighteen tools over the WATT contract: balance and budget, the model and machine
 * catalogues, making and reading outputs, renting and ending a machine, SSH keys, and
 * receipts. Each one maps onto exactly one operation in `spec/openapi.yaml`.
 *
 * There is no tool that creates, edits, disables or enables an API key, and no tool that
 * requests a payout. `spec/openapi.yaml` gives `ApiKeyScope` no `keys:write` and no
 * `payouts:write`: a leaked key must not be able to widen its own access, and a
 * compromised agent must not be able to silence the switch that stops it. Both operations
 * need a session. This layer contains no code that could call them, and `tools.test.ts`
 * checks that against the contract.
 *
 * Every failure comes back as a `tools/call` result with `isError: true`, the WATT error
 * envelope in `structuredContent.error`, and retry advice the agent can act on. Two cases
 * matter most:
 *
 * - `spend_cap_exceeded` is a `402` and is marked not retryable. It is never a `429`,
 *   which would tell a well-behaved agent to wait and retry until the cap resets at
 *   midnight.
 * - A refund restores the balance and not the day's budget, so an agent that sees an
 *   output fail must not assume its budget came back. Every money-moving tool result
 *   carries `spent_today_uc` where the gateway knows it, and the failure text says so.
 */

import {
  chargedUcFor,
  gatewayError,
  isWattError,
  LEDGER_EFFECT,
  type WattError,
} from './errors.ts';
import { formatUc } from './format.ts';
import {
  budgetFromMe,
  remainingUc,
  spendCapExceeded,
  withUsage,
  wouldExceedCap,
  REFUND_DOES_NOT_RESTORE_BUDGET,
  type Budget,
} from './budget.ts';
import { deriveKey, isValidIdempotencyKey } from './idempotency.ts';
import { owedUc, priceOutput } from './quote.ts';
import {
  payAndRetry,
  type PaymentRequirement,
  type X402Signer,
} from './x402.ts';
import type {
  InstanceCreateRequest,
  Model,
  OutputCreateRequest,
  WattClient,
} from './client.ts';
import type { ToolDescriptor, ToolResult } from './protocol.ts';
import type { PreflightMode } from './config.ts';

/** Ten minutes at the machine's locked rate: the hold `spec/ledger.md` §10 requires. */
const MINIMUM_USEFUL_SECONDS = 600;

export type ToolContext = {
  client: WattClient;
  preflight: PreflightMode;
  signer: X402Signer | null;
  x402MaxPriceUc: number | null;
  now: () => Date;
};

type Handler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;

export type ToolSpec = ToolDescriptor & {
  /** The contract operation this tool maps to. Each tool maps to exactly one. */
  operationId: string;
  /** The API-key scopes a call needs. Checked against `ApiKeyScope` by the tests. */
  scopes: readonly string[];
  handler: Handler;
};

/* ------------------------------------------------------------------- result helpers */

function text(...lines: string[]): ToolResult['content'] {
  return [{ type: 'text', text: lines.filter((l) => l !== '').join('\n') }];
}

/** The largest file the gateway will inline into a tool reply, unless told otherwise. */
const DEFAULT_MAX_INLINE_BYTES = 1_048_576;

function ok(lines: string[], structured: Record<string, unknown>): ToolResult {
  return { content: text(...lines), structuredContent: structured };
}

/**
 * A failure, as a successful tool call with `isError: true`.
 *
 * `charged` is stated explicitly. Every code this layer raises itself has charged nothing
 * because no request was sent, and every code with `none` in the Ledger column of
 * `spec/errors.md` §2 has charged nothing because the check ran inside the transaction
 * before any posting.
 */
function errorResult(error: WattError, extra: Record<string, unknown> = {}): ToolResult {
  const advice = error.retry;
  // Taken from the money guarantee table of `spec/errors.md` §2, not from the status. A
  // status heuristic is wrong for `instance_start_failed`, a 409 that charged nothing,
  // and for `output_failed`, a 502 that has already been refunded.
  const effect = error.origin === 'gateway' ? 'none' : (LEDGER_EFFECT[error.code] ?? 'unknown');
  const chargedUc = chargedUcFor(error.code, error.origin);

  const moneyLine =
    effect === 'none'
      ? 'Nothing was charged.'
      : effect === 'reversed'
        ? `The charge was reversed automatically, so this cost you nothing. ${REFUND_DOES_NOT_RESTORE_BUDGET}`
        : effect === 'charged'
          ? 'The charge for this work stands; the work happened.'
          : 'Whether this was charged is not knowable from here. Retry with the same Idempotency-Key to find out.';

  const lines = [
    `${error.code}: ${error.message}`,
    moneyLine,
    advice.retryable
      ? `Retryable. ${advice.reason}${advice.afterSeconds === null ? '' : ` Wait ${advice.afterSeconds}s.`}`
      : `Not retryable. ${advice.reason}`,
    error.requestId === null ? '' : `request_id: ${error.requestId}`,
  ];

  return {
    content: text(...lines),
    isError: true,
    structuredContent: {
      ...error.toBody(),
      http_status: error.status,
      ledger_effect: effect,
      charged_uc: chargedUc,
      retry: {
        retryable: advice.retryable,
        after_seconds: advice.afterSeconds,
        same_idempotency_key: advice.sameIdempotencyKey,
        reason: advice.reason,
      },
      ...extra,
    },
  };
}

/* ---------------------------------------------------------------------- argument IO */

function str(args: Record<string, unknown>, name: string, required = true): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === '') {
    if (!required) return undefined;
    throw gatewayError('validation_failed', `"${name}" is required.`, {
      fields: [{ path: name, code: 'required', message: 'Required.' }],
    });
  }
  if (typeof value !== 'string') {
    throw gatewayError('validation_failed', `"${name}" must be a string.`, {
      fields: [{ path: name, code: 'wrong_type', message: 'A string.' }],
    });
  }
  return value;
}

function int(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw gatewayError('validation_failed', `"${name}" must be an integer.`, {
      fields: [{ path: name, code: 'not_an_integer', message: 'An integer.' }],
    });
  }
  return value;
}

function idempotencyKeyFrom(args: Record<string, unknown>, kind: string, work: unknown): string {
  const supplied = str(args, 'idempotency_key', false);
  if (supplied === undefined) return deriveKey(kind, work);
  if (!isValidIdempotencyKey(supplied)) {
    throw gatewayError(
      'idempotency_key_malformed',
      'An Idempotency-Key must be 8 to 255 characters of letters, digits, and _ . : or -.',
    );
  }
  return supplied;
}

/* --------------------------------------------------------------------- the budget */

/**
 * Read the presenting credential's budget.
 *
 * `GET /v1/me` is the only operation an API key can use to learn its own key id, so it
 * is the entry point. `credential.remaining_today_uc` is optional in the contract, so
 * when it is absent and there is a key id, `GET /v1/keys/{key_id}/usage` fills in the
 * monotonic spend for the day. When neither says, the budget is unknown, which is not
 * zero: the pre-flight check stands down and `charge()` decides.
 */
export async function loadBudget(ctx: ToolContext): Promise<Budget> {
  const nowIso = ctx.now().toISOString();
  const me = await ctx.client.getMe();
  let budget = budgetFromMe(me.body, nowIso);
  if (budget.credential === 'api_key' && budget.remainingTodayUc === null && budget.apiKeyId !== null) {
    try {
      const usage = await ctx.client.getApiKeyUsage(budget.apiKeyId);
      budget = withUsage(budget, usage.body, nowIso);
    } catch (error: unknown) {
      // `keys:read` is a separate scope and a key may not hold it. This is not fatal:
      // the server still enforces the cap.
      if (!isWattError(error) || error.status !== 403) throw error;
    }
  }
  return budget;
}

/* ----------------------------------------------------------------------- the tools */

const MODEL_CACHE_MS = 30_000;

/**
 * The registry, briefly cached and keyed by the upstream it came from. One process can
 * talk to two servers (the tests do, and so does a gateway pointed at staging and then
 * production), so a single unkeyed cache would serve one server's catalogue for another.
 */
const modelCache = new Map<string, { at: number; models: Model[] }>();

async function models(ctx: ToolContext): Promise<Model[]> {
  const nowMs = ctx.now().getTime();
  const key = ctx.client.baseUrl;
  const cached = modelCache.get(key);
  if (cached !== undefined && nowMs - cached.at < MODEL_CACHE_MS) return cached.models;
  const response = await ctx.client.listModels();
  modelCache.set(key, { at: nowMs, models: response.body.data });
  return response.body.data;
}

/** Only for tests that move the clock or swap the server under one process. */
export function resetModelCache(): void {
  modelCache.clear();
}

const budgetTool: ToolSpec = {
  name: 'watt_budget',
  title: 'Budget and identity',
  description:
    'Who this credential belongs to and how much of today’s spend cap is left. ' +
    'Caps reset at UTC midnight. A refund restores the balance and not the day’s ' +
    'budget, so this number never goes up because something failed.',
  operationId: 'getMe',
  scopes: [],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const budget = await loadBudget(ctx);
    const remaining = remainingUc(budget);
    return ok(
      [
        `credential: ${budget.credential}${budget.apiKeyId === null ? '' : ` (${budget.apiKeyId})`}`,
        budget.dailyCapUc === null
          ? 'daily cap: none on this credential'
          : `daily cap: ${formatUc(budget.dailyCapUc)}`,
        budget.spentTodayUc === null ? '' : `spent today: ${formatUc(budget.spentTodayUc)}`,
        remaining === null
          ? 'remaining today: unknown from this server; the cap is still enforced when you spend'
          : `remaining today: ${formatUc(remaining)}`,
        `resets at: ${budget.resetsAt}`,
        REFUND_DOES_NOT_RESTORE_BUDGET,
      ],
      {
        credential: budget.credential,
        api_key_id: budget.apiKeyId,
        daily_cap_uc: budget.dailyCapUc,
        spent_today_uc: budget.spentTodayUc,
        remaining_today_uc: remaining,
        resets_at: budget.resetsAt,
        refund_restores_budget: false,
      },
    );
  },
};

const balanceTool: ToolSpec = {
  name: 'watt_balance',
  title: 'Balance',
  description:
    'The credits balance in integer micro-credits. `available_uc` is what can be spent ' +
    'now: balance minus holds. One micro-credit is $0.000001.',
  operationId: 'getBalance',
  scopes: ['balance:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const { body } = await ctx.client.getBalance();
    return ok(
      [
        `balance: ${formatUc(body.balance_uc)}`,
        `available: ${formatUc(body.available_uc)} (held ${formatUc(body.held_uc)})`,
        `refundable: ${formatUc(body.refundable_uc)}, granted ${formatUc(body.granted_uc)}`,
      ],
      body as unknown as Record<string, unknown>,
    );
  },
};

const listModelsTool: ToolSpec = {
  name: 'watt_list_models',
  title: 'What you can buy per piece',
  description:
    'The output registry: picture, clip, voice. `price_uc_per_unit` is the price of one ' +
    'unit and the quote is price times unit_count, with no division and so no rounding. ' +
    'This is the number on the button.',
  operationId: 'listModels',
  scopes: [],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const all = await models(ctx);
    return ok(
      all.map(
        (m) =>
          `${m.slug}  ${formatUc(m.price_uc_per_unit)} per ${m.unit}  — ${m.what_you_get}` +
          `${m.available ? '' : '  (unavailable)'}`,
      ),
      { data: all },
    );
  },
};

const listMachinesTool: ToolSpec = {
  name: 'watt_list_machines',
  title: 'The machine catalogue',
  description:
    'Machine classes and their published rates in micro-credits per hour. A rented ' +
    'machine is metered by the second from the moment it answers.',
  operationId: 'listMachineClasses',
  scopes: ['machines:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const { body } = await ctx.client.listMachineClasses();
    return ok(
      body.data.map(
        (m) =>
          `${m.slug}  ${m.display_name}  ${m.memory_gb}GB  ${formatUc(m.rate_uc_per_hour, 2)}/hr` +
          `${m.available ? '' : '  (none free)'}`,
      ),
      body as unknown as Record<string, unknown>,
    );
  },
};

const makeOutputTool: ToolSpec = {
  name: 'watt_make_output',
  title: 'Make one output',
  description:
    'One line of text in, one output back. The price is known before the work starts and ' +
    'is locked into the quote. Send max_price_uc: it turns a surprising price into a ' +
    'refusal rather than a charge. ' +
    'If the daily cap would be crossed this fails with spend_cap_exceeded (HTTP 402) and ' +
    'charges nothing — that is not a rate limit and retrying before the cap resets ' +
    'cannot succeed. ' +
    'With no account configured, this pays over x402 instead: the server quotes a price, ' +
    'the configured signer pays it, and the identical request is retried. ' +
    'The idempotency key defaults to a digest of the work, so a retry returns the first ' +
    'output rather than making a second. Pass idempotency_key to make a second one.',
  operationId: 'createOutput',
  scopes: ['outputs:write'],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    required: ['model', 'prompt'],
    additionalProperties: false,
    properties: {
      model: { type: 'string', description: 'A model slug from watt_list_models.' },
      prompt: { type: 'string', minLength: 1, maxLength: 8192 },
      unit_count: { type: 'integer', minimum: 1, description: 'Units of work. Defaults to 1.' },
      params: { type: 'object', description: "Model-specific options, per the model's params_schema." },
      max_price_uc: {
        type: 'integer',
        minimum: 0,
        description:
          'Ceiling in micro-credits. Over it, the call is refused before anything is ' +
          'charged. Always send this.',
      },
      idempotency_key: {
        type: 'string',
        description:
          'Overrides the key derived from the work. Use it when you want a second output ' +
          'from the same prompt rather than the first one back.',
      },
      pay_with: {
        type: 'string',
        enum: ['account', 'x402'],
        description:
          'Default: the configured account if there is one, otherwise x402. x402 pays per ' +
          'request from a wallet and has no account and therefore no daily cap.',
      },
    },
  },
  handler: async (args, ctx) => {
    const request: OutputCreateRequest = {
      model: str(args, 'model')!,
      prompt: str(args, 'prompt')!,
      ...(int(args, 'unit_count') === undefined ? {} : { unit_count: int(args, 'unit_count')! }),
      ...(args['params'] === undefined ? {} : { params: args['params'] as Record<string, unknown> }),
      ...(int(args, 'max_price_uc') === undefined ? {} : { max_price_uc: int(args, 'max_price_uc')! }),
    };

    // The order below is `spec/errors.md` §5.1 as far as a client can run it: the body,
    // then the model registry, then the price ceiling, then the cap. Prompt screening and
    // `charge()` run on the server afterwards. Every step here refuses before a request
    // is sent, so every refusal has charged nothing.
    const quote = priceOutput(await models(ctx), request);

    const requested = str(args, 'pay_with', false);
    const configured = ctx.client.defaultCredential;
    const payWith = requested ?? (configured === 'none' ? 'x402' : 'account');
    if (payWith !== 'account' && payWith !== 'x402') {
      throw gatewayError('validation_failed', 'pay_with must be "account" or "x402".', {
        fields: [{ path: 'pay_with', code: 'not_in_enum', message: 'account or x402.' }],
      });
    }

    const key = idempotencyKeyFrom(args, 'out', { ...request, pay_with: payWith });

    let budget: Budget | null = null;
    if (payWith === 'account' && ctx.preflight === 'cap') {
      budget = await loadBudget(ctx);
      if (wouldExceedCap(budget, quote.quoteUc)) {
        // Refused here, so no request is sent and no charge is possible. The code, the
        // status and the `details` match the server's, so an agent handles both alike.
        throw spendCapExceeded(budget, quote.quoteUc);
      }
    }

    const priceLine = `${quote.what}: ${formatUc(quote.quoteUc)} for ${quote.unitCount} × ${quote.model.unit}`;

    if (payWith === 'x402') {
      const result = await payAndRetry({
        signer: ctx.signer,
        policy: {
          /* The lowest of the three, and never null.
           *
           * Neither the request ceiling nor the configured ceiling is set by default,
           * and a null ceiling means "no ceiling", so without the quote in this list an
           * agent would sign whatever price a challenge asked for.
           *
           * `quote.quoteUc` is the price the gateway computed from the catalog it
           * fetched, and it never signs for more than its own quote. A server whose
           * price has moved above a stale cached catalog is declined rather than paid.
           * The refusal names both figures and the agent can refetch. */
          maxPriceUc: Math.min(
            ...[request.max_price_uc, ctx.x402MaxPriceUc, quote.quoteUc].filter(
              (value): value is number => typeof value === 'number',
            ),
          ),
          now: () => ctx.now().getTime(),
        },
        attempt: async (payment) => {
          const response = await ctx.client.createOutput(request, key, {
            credential: 'none',
            ...(payment === null ? {} : { payment }),
          });
          return { status: response.status, body: response.body };
        },
      });
      const output = result.body as Record<string, unknown>;
      return ok(
        [
          priceLine,
          result.paid === null
            ? 'Paid from the configured account.'
            : `Paid over x402: ${(result.paid as PaymentRequirement).amount} ${(result.paid as PaymentRequirement).asset} on ${(result.paid as PaymentRequirement).network}.`,
          `output ${String(output['id'])}: ${String(output['state'])}`,
          output['file_url'] == null ? '' : `file: ${String(output['file_url'])}`,
        ],
        {
          ...output,
          quote_uc: quote.quoteUc,
          paid_with: 'x402',
          x402: result.paid === null ? { paid: false } : { paid: true, requirement: result.paid },
          idempotency_key: key,
        },
      );
    }

    const response = await ctx.client.createOutput(request, key);
    const output = response.body;
    return ok(
      [
        priceLine,
        `output ${output.id}: ${output.state}`,
        `charged ${formatUc(output.charged_uc)}${output.refunded_uc > 0 ? `, refunded ${formatUc(output.refunded_uc)} — ${REFUND_DOES_NOT_RESTORE_BUDGET}` : ''}`,
        output.file_url == null ? '' : `file: ${output.file_url}`,
        response.idempotentReplay
          ? 'This was a replay of an earlier identical call. No second output was made and nothing was charged again.'
          : '',
      ],
      {
        ...(output as unknown as Record<string, unknown>),
        quote_uc: quote.quoteUc,
        paid_with: 'account',
        idempotent_replay: response.idempotentReplay,
        idempotency_key: key,
        ...(budget === null
          ? {}
          : {
              spent_today_uc: budget.spentTodayUc,
              remaining_today_before_uc: remainingUc(budget),
            }),
      },
    );
  },
};

const getOutputTool: ToolSpec = {
  name: 'watt_get_output',
  title: 'Read one output',
  description:
    'The state and, when ready, the file URL. `output_not_ready` means poll, not fail. ' +
    'After 24 hours the bytes are gone and the state is expired; the receipt is not gone.',
  operationId: 'getOutput',
  scopes: ['outputs:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    required: ['output_id'],
    additionalProperties: false,
    properties: { output_id: { type: 'string' } },
  },
  handler: async (args, ctx) => {
    const { body } = await ctx.client.getOutput(str(args, 'output_id')!);
    return ok(
      [
        `${body.id}: ${body.state}`,
        `quoted ${formatUc(body.quoted_uc)}, charged ${formatUc(body.charged_uc)}, refunded ${formatUc(body.refunded_uc)}`,
        body.refunded_uc > 0 ? REFUND_DOES_NOT_RESTORE_BUDGET : '',
        body.file_url == null ? '' : `file: ${body.file_url}`,
        body.failure_code == null ? '' : `failure: ${body.failure_code}`,
      ],
      body as unknown as Record<string, unknown>,
    );
  },
};

const fetchOutputTool: ToolSpec = {
  name: 'watt_fetch_output',
  title: 'Fetch the bytes',
  description:
    'The output itself. An image comes back as an image you can look at and audio as ' +
    'audio you can listen to. ' +
    'This exists because `file_url` needs a credential and an MCP client holds none, so ' +
    'without it an agent could buy a picture and have no way to see it. ' +
    'Large files are refused rather than inlined: anything over max_bytes (one mebibyte ' +
    'by default) is reported with its size instead, because a few megabytes of base64 ' +
    'in a reply is an expensive way to learn a file is big. ' +
    'Available for 24 hours from creation; after that the bytes are gone and the receipt ' +
    'is not.',
  operationId: 'getOutputFile',
  scopes: ['outputs:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    required: ['output_id'],
    additionalProperties: false,
    properties: {
      output_id: { type: 'string' },
      max_bytes: {
        type: 'integer',
        minimum: 1,
        description: `Refuse anything larger. Defaults to ${DEFAULT_MAX_INLINE_BYTES}.`,
      },
    },
  },
  handler: async (args, ctx) => {
    const id = str(args, 'output_id')!;
    const limit = int(args, 'max_bytes') ?? DEFAULT_MAX_INLINE_BYTES;

    const file = await ctx.client.getOutputFile(id);
    const mimeType = file.contentType.split(';')[0]?.trim() ?? 'application/octet-stream';
    const structured = {
      output_id: id,
      content_type: mimeType,
      bytes: file.bytes.length,
      inlined: false,
    };

    if (file.bytes.length > limit) {
      return {
        content: text(
          `${id} is ${file.bytes.length} bytes of ${mimeType}, over the ${limit}-byte limit, so it was not inlined.`,
          `Raise max_bytes, or fetch GET /v1/outputs/${id}/file with your credential.`,
        ),
        structuredContent: structured,
      };
    }

    const data = file.bytes.toString('base64');
    if (mimeType.startsWith('image/')) {
      return {
        content: [
          { type: 'text', text: `${id}: ${file.bytes.length} bytes of ${mimeType}` },
          { type: 'image', data, mimeType },
        ],
        structuredContent: { ...structured, inlined: true },
      };
    }
    if (mimeType.startsWith('audio/')) {
      return {
        content: [
          { type: 'text', text: `${id}: ${file.bytes.length} bytes of ${mimeType}` },
          { type: 'audio', data, mimeType },
        ],
        structuredContent: { ...structured, inlined: true },
      };
    }

    // Video and anything else. MCP has no content block for it, so the reply says what
    // the file is and where it is.
    return {
      content: text(
        `${id} is ${file.bytes.length} bytes of ${mimeType}.`,
        `There is no inline form for it — fetch GET /v1/outputs/${id}/file with your credential.`,
      ),
      structuredContent: structured,
    };
  },
};

const listOutputsTool: ToolSpec = {
  name: 'watt_list_outputs',
  title: 'Your outputs',
  description: 'Newest first. Rows older than 24 hours are present with state expired and no file URL.',
  operationId: 'listOutputs',
  scopes: ['outputs:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cursor: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      state: { type: 'string' },
      kind: { type: 'string', enum: ['image', 'clip', 'voice'] },
    },
  },
  handler: async (args, ctx) => {
    const { body } = await ctx.client.listOutputs({
      ...(str(args, 'cursor', false) === undefined ? {} : { cursor: str(args, 'cursor', false)! }),
      ...(int(args, 'limit') === undefined ? {} : { limit: int(args, 'limit')! }),
      ...(str(args, 'state', false) === undefined ? {} : { state: str(args, 'state', false)! }),
      ...(str(args, 'kind', false) === undefined ? {} : { kind: str(args, 'kind', false)! }),
    });
    return ok(
      body.data.map((o) => `${o.id}  ${o.model}  ${o.state}  charged ${formatUc(o.charged_uc)}`),
      body as unknown as Record<string, unknown>,
    );
  },
};

const rentTool: ToolSpec = {
  name: 'watt_rent_machine',
  title: 'Rent one machine',
  description:
    'Rent one machine, metered by the second from the moment it answers. A machine that ' +
    'never answers is never charged. At least one SSH key is required — a machine ' +
    'you cannot reach is a machine you are paying for and cannot use. ' +
    'There is no up-front total, so the daily cap is enforced on each meter tick rather ' +
    'than here; this call refuses only when the key has no budget left at all. ' +
    'Pass idempotency_key when retrying, or you may rent a second machine.',
  operationId: 'createInstance',
  scopes: ['machines:write'],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    required: ['ssh_key_ids'],
    additionalProperties: false,
    properties: {
      machine_class: { type: 'string', description: 'A slug from watt_list_machines.' },
      auto: { type: 'boolean', description: 'Ask for the cheapest machine that fits min_memory_gb.' },
      min_memory_gb: { type: 'integer', minimum: 1, description: 'Required with auto.' },
      ssh_key_ids: {
        type: 'array',
        minItems: 1,
        maxItems: 10,
        items: { type: 'string' },
        description: 'From watt_list_ssh_keys. At least one.',
      },
      notebook: { type: 'boolean' },
      idempotency_key: { type: 'string' },
    },
  },
  handler: async (args, ctx) => {
    const sshKeyIds = args['ssh_key_ids'];
    if (!Array.isArray(sshKeyIds) || sshKeyIds.length === 0 || !sshKeyIds.every((v) => typeof v === 'string')) {
      throw gatewayError('ssh_key_required', 'Renting needs at least one SSH key id.', { ssh_key_count: 0 });
    }
    const notebook = args['notebook'] === true;
    const className = str(args, 'machine_class', false);
    const auto = args['auto'] === true;
    const minMemory = int(args, 'min_memory_gb');

    if (auto === (className !== undefined)) {
      throw gatewayError(
        'validation_failed',
        'Give exactly one of machine_class or auto with min_memory_gb.',
        { fields: [{ path: 'machine_class', code: 'required', message: 'One of the two.' }] },
      );
    }

    let request: InstanceCreateRequest;
    if (auto) {
      if (minMemory === undefined) {
        throw gatewayError('validation_failed', 'auto needs min_memory_gb.', {
          fields: [{ path: 'min_memory_gb', code: 'required', message: 'Required with auto.' }],
        });
      }
      request = { auto: true, min_memory_gb: minMemory, ssh_key_ids: sshKeyIds as string[], notebook };
    } else {
      request = { machine_class: className!, ssh_key_ids: sshKeyIds as string[], notebook };
    }

    const notes: string[] = [];
    if (ctx.preflight === 'cap') {
      const budget = await loadBudget(ctx);
      const remaining = remainingUc(budget);
      if (remaining === 0) {
        // Nothing can be metered against this key today, so the machine would be started
        // and then stopped by the first tick. Refusing here charges nothing, whereas
        // starting would place a hold on the balance for no benefit.
        throw spendCapExceeded(budget, 1);
      }
      if (remaining !== null && !auto && className !== undefined) {
        const machines = await ctx.client.listMachineClasses();
        const machineClass = machines.body.data.find((m) => m.slug === className);
        if (machineClass !== undefined) {
          const tenMinutes = owedUc(machineClass.rate_uc_per_hour, MINIMUM_USEFUL_SECONDS);
          if (remaining < tenMinutes) {
            notes.push(
              `Warning: ${formatUc(remaining)} of today's budget is left and ten minutes ` +
                `of this machine costs ${formatUc(tenMinutes)}. The meter will stop it when ` +
                `the cap is reached.`,
            );
          }
        }
      }
    }

    const key = idempotencyKeyFrom(args, 'rent', request);
    const response = await ctx.client.createInstance(request, key);
    const instance = response.body;
    return ok(
      [
        `instance ${instance.id}: ${instance.state} on ${instance.machine_class}`,
        `rate: ${formatUc(instance.rate_uc_per_hour, 2)}/hr, metered from the moment it answers`,
        instance.answered_at == null ? 'not answered yet — nothing is charged until it does' : `answered at ${instance.answered_at}`,
        ...notes,
        response.idempotentReplay ? 'This was a replay; no second machine was rented.' : '',
      ],
      {
        ...(instance as unknown as Record<string, unknown>),
        idempotent_replay: response.idempotentReplay,
        idempotency_key: key,
      },
    );
  },
};

const listInstancesTool: ToolSpec = {
  name: 'watt_list_instances',
  title: 'Your machines',
  description: 'Rented machines, newest first, with what each has cost so far.',
  operationId: 'listInstances',
  scopes: ['machines:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cursor: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      state: { type: 'string' },
    },
  },
  handler: async (args, ctx) => {
    const { body } = await ctx.client.listInstances({
      ...(str(args, 'cursor', false) === undefined ? {} : { cursor: str(args, 'cursor', false)! }),
      ...(int(args, 'limit') === undefined ? {} : { limit: int(args, 'limit')! }),
      ...(str(args, 'state', false) === undefined ? {} : { state: str(args, 'state', false)! }),
    });
    return ok(
      body.data.map(
        (i) => `${i.id}  ${i.machine_class}  ${i.state}  ${i.metered_seconds}s  ${formatUc(i.charged_uc)}`,
      ),
      body as unknown as Record<string, unknown>,
    );
  },
};

const getInstanceTool: ToolSpec = {
  name: 'watt_get_instance',
  title: 'Read one machine',
  description:
    'State, metered seconds, and what it has cost. `answered_at: null` means the meter ' +
    'has not started and nothing has been charged.',
  operationId: 'getInstance',
  scopes: ['machines:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    required: ['instance_id'],
    additionalProperties: false,
    properties: { instance_id: { type: 'string' } },
  },
  handler: async (args, ctx) => {
    const { body } = await ctx.client.getInstance(str(args, 'instance_id')!);
    return ok(
      [
        `${body.id}: ${body.state} on ${body.machine_class}`,
        `${body.metered_seconds}s metered, ${formatUc(body.charged_uc)} charged at ${formatUc(body.rate_uc_per_hour, 2)}/hr`,
        body.seconds_of_balance_remaining == null
          ? ''
          : `${body.seconds_of_balance_remaining}s of balance left at this rate`,
      ],
      body as unknown as Record<string, unknown>,
    );
  },
};

const instanceAccessTool: ToolSpec = {
  name: 'watt_instance_access',
  title: 'How to reach a machine',
  description:
    'SSH details, and the notebook tunnel when one was asked for. ' +
    '`instance_access_not_ready` means the machine has not answered yet — poll.',
  operationId: 'getInstanceAccess',
  scopes: ['machines:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    required: ['instance_id'],
    additionalProperties: false,
    properties: { instance_id: { type: 'string' } },
  },
  handler: async (args, ctx) => {
    const { body } = await ctx.client.getInstanceAccess(str(args, 'instance_id')!);
    return ok([`ssh: ${JSON.stringify(body.ssh)}`], body as unknown as Record<string, unknown>);
  },
};

const endInstanceTool: ToolSpec = {
  name: 'watt_end_instance',
  title: 'End a machine',
  description:
    'Stop the meter. Idempotent: stopping a stopped machine returns its terminal state ' +
    'and is not an error, so a retry is always safe. ' +
    'The daily cap is never checked before a stop — refusing to stop a machine ' +
    'because a budget is spent would leave the meter running.',
  operationId: 'stopInstance',
  scopes: ['machines:write'],
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    required: ['instance_id'],
    additionalProperties: false,
    properties: { instance_id: { type: 'string' }, idempotency_key: { type: 'string' } },
  },
  handler: async (args, ctx) => {
    const id = str(args, 'instance_id')!;
    // No pre-flight check runs here. See the description.
    const key = idempotencyKeyFrom(args, 'stop', { instance_id: id });
    const response = await ctx.client.stopInstance(id, key);
    const instance = response.body;
    return ok(
      [
        `${instance.id}: ${instance.state}`,
        `${instance.metered_seconds}s metered, ${formatUc(instance.charged_uc)} charged`,
        instance.stop_reason == null ? '' : `reason: ${instance.stop_reason}`,
      ],
      {
        ...(instance as unknown as Record<string, unknown>),
        idempotent_replay: response.idempotentReplay,
        idempotency_key: key,
      },
    );
  },
};

const listSshKeysTool: ToolSpec = {
  name: 'watt_list_ssh_keys',
  title: 'SSH keys on this wallet',
  description: 'The public keys that can be installed on a rented machine. Ten per wallet.',
  operationId: 'listSshKeys',
  scopes: ['ssh:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const { body } = await ctx.client.listSshKeys();
    return ok(
      body.data.map((k) => `${k.id}  ${k.label}  ${k.algorithm}  ${k.fingerprint}`),
      body as unknown as Record<string, unknown>,
    );
  },
};

const addSshKeyTool: ToolSpec = {
  name: 'watt_add_ssh_key',
  title: 'Add an SSH key',
  description:
    'Register an OpenSSH **public** key. Never send a private key: this tool takes the ' +
    'contents of a .pub file and nothing else.',
  operationId: 'createSshKey',
  scopes: ['ssh:write'],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    required: ['label', 'public_key'],
    additionalProperties: false,
    properties: {
      label: { type: 'string', maxLength: 64 },
      public_key: { type: 'string', description: 'One line, as in a .pub file.' },
      idempotency_key: { type: 'string' },
    },
  },
  handler: async (args, ctx) => {
    const label = str(args, 'label')!;
    const publicKey = str(args, 'public_key')!;
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(publicKey)) {
      // Refused here rather than sent. A private key that reaches a server must be
      // treated as compromised.
      throw gatewayError(
        'ssh_key_invalid',
        'That is a private key. Send the public half — the contents of the .pub file.',
        { accepted_algorithms: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa'], min_rsa_bits: 3072 },
      );
    }
    const body = { label, public_key: publicKey };
    const key = idempotencyKeyFrom(args, 'sshadd', body);
    const response = await ctx.client.createSshKey(body, key);
    return ok(
      [`${response.body.id}  ${response.body.label}  ${response.body.algorithm}  ${response.body.fingerprint}`],
      {
        ...(response.body as unknown as Record<string, unknown>),
        idempotent_replay: response.idempotentReplay,
        idempotency_key: key,
      },
    );
  },
};

const removeSshKeyTool: ToolSpec = {
  name: 'watt_remove_ssh_key',
  title: 'Remove an SSH key',
  description: 'Idempotent: removing a key that is already gone succeeds.',
  operationId: 'deleteSshKey',
  scopes: ['ssh:write'],
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    required: ['ssh_key_id'],
    additionalProperties: false,
    properties: { ssh_key_id: { type: 'string' } },
  },
  handler: async (args, ctx) => {
    const id = str(args, 'ssh_key_id')!;
    await ctx.client.deleteSshKey(id);
    return ok([`${id}: removed`], { ssh_key_id: id, removed: true });
  },
};

const listReceiptsTool: ToolSpec = {
  name: 'watt_list_receipts',
  title: 'Your receipts',
  description:
    'One line per billable thing per UTC hour, each with its seal once the hour is ' +
    'sealed. A thirty-hour machine produces thirty receipts, so every line is sealed ' +
    'while it is still accruing.',
  operationId: 'listReceipts',
  scopes: ['receipts:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cursor: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      from: { type: 'string', description: 'Inclusive lower bound, RFC3339.' },
      to: { type: 'string', description: 'Exclusive upper bound, RFC3339.' },
    },
  },
  handler: async (args, ctx) => {
    const { body } = await ctx.client.listReceipts({
      ...(str(args, 'cursor', false) === undefined ? {} : { cursor: str(args, 'cursor', false)! }),
      ...(int(args, 'limit') === undefined ? {} : { limit: int(args, 'limit')! }),
      ...(str(args, 'from', false) === undefined ? {} : { from: str(args, 'from', false)! }),
      ...(str(args, 'to', false) === undefined ? {} : { to: str(args, 'to', false)! }),
    });
    return ok(
      body.data.map(
        (r) => `${r.id}  ${r.hour}  ${r.kind}  ${formatUc(r.amount_uc)}  ${r.direction}  ${r.state}`,
      ),
      body as unknown as Record<string, unknown>,
    );
  },
};

const getReceiptTool: ToolSpec = {
  name: 'watt_get_receipt',
  title: 'Read one receipt',
  description: 'The receipt and the line that is inside its leaf hash.',
  operationId: 'getReceipt',
  scopes: ['receipts:read'],
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    required: ['receipt_id'],
    additionalProperties: false,
    properties: { receipt_id: { type: 'string' } },
  },
  handler: async (args, ctx) => {
    const { body } = await ctx.client.getReceipt(str(args, 'receipt_id')!);
    return ok(
      [`${body.id}  ${body.hour}  ${body.kind}  ${formatUc(body.amount_uc)}  ${body.state}`],
      body as unknown as Record<string, unknown>,
    );
  },
};

export const TOOLS: readonly ToolSpec[] = Object.freeze([
  budgetTool,
  balanceTool,
  listModelsTool,
  listMachinesTool,
  makeOutputTool,
  getOutputTool,
  fetchOutputTool,
  listOutputsTool,
  rentTool,
  listInstancesTool,
  getInstanceTool,
  instanceAccessTool,
  endInstanceTool,
  listSshKeysTool,
  addSshKeyTool,
  removeSshKeyTool,
  listReceiptsTool,
  getReceiptTool,
]);

export const INSTRUCTIONS = [
  'WATT sells metered compute: rent one machine by the second, or pay per output.',
  '',
  'Money is integer micro-credits. One micro-credit is $0.000001. No field holds a',
  'decimal and no amount is ever a float.',
  '',
  'Before you spend:',
  '  - watt_budget tells you how much of today’s cap is left and when it resets.',
  '  - watt_list_models gives the exact price of an output before you ask for one.',
  '  - send max_price_uc on watt_make_output. It turns a surprising price into a refusal',
  '    rather than a charge.',
  '',
  'When a call fails:',
  '  - spend_cap_exceeded (402) means the key is out of budget for the UTC day and',
  '    nothing was charged. It is NOT a rate limit. Stop spending until it resets; a',
  '    retry before then cannot succeed.',
  '  - rate_limited (429) and 5xx are the retryable ones, and every error result says',
  '    which it is and whether to reuse the same Idempotency-Key.',
  '  - a refund restores your balance and NOT the day’s budget. ' + REFUND_DOES_NOT_RESTORE_BUDGET,
  '',
  'This tool set cannot manage API keys and cannot move money off the platform. Both',
  'require a session, deliberately: a leaked key must not be able to widen its own',
  'access, and a compromised agent must not be able to turn off the switch that stops it.',
].join('\n');

/* --------------------------------------------------------------------- the tool host */

export function toolHost(ctx: ToolContext): {
  list(): ToolDescriptor[];
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  instructions(): string;
} {
  const byName = new Map(TOOLS.map((t) => [t.name, t]));

  return {
    list(): ToolDescriptor[] {
      return TOOLS.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.annotations === undefined ? {} : { annotations: t.annotations }),
      }));
    },

    async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      const tool = byName.get(name);
      if (tool === undefined) {
        throw new Error(`mcp: no tool called "${name}".`);
      }
      try {
        return await tool.handler(args, ctx);
      } catch (error: unknown) {
        if (isWattError(error)) return errorResult(error, { tool: name });
        // An unexpected throw is reported as `internal_error` with no details, as
        // `spec/errors.md` §1.1 requires: log the detail, return the code.
        const unexpected = gatewayError(
          'internal_error',
          'Something went wrong in the agent gateway. The detail is in its log.',
        );
        console.error(`mcp: unhandled failure in ${name}:`, error);
        return errorResult(unexpected, { tool: name });
      }
    },

    instructions(): string {
      return INSTRUCTIONS;
    },
  };
}
