/**
 * The browser console: served correctly, and pointed at endpoints that exist.
 *
 * A browser renders `undefined` without complaining, so a page that reads a field the
 * API does not return fails silently. The page's reads are therefore declared here and
 * checked against `spec/openapi.yaml` in both directions: a field the contract does not
 * declare fails, and a declared read the page no longer makes fails too.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { operations, deref } from '#harness/contract';
import {
  COMMUNITY_NOTICE_VERSION,
  HOST_TERMS_VERSION,
  IMAGE_DISK_GB,
  MAX_GPUS_PER_MACHINE,
  MAX_MACHINES_PER_HOST,
  MIN_CUDA_VERSION,
  MIN_ENGINE_MAJOR,
  MIN_GPU_TOOLKIT_VERSION,
  MIN_HOST_RESERVE_RAM_GB,
  MIN_HOST_RESERVE_VCPUS,
} from '../marketplace/constants.ts';
import { createWattServer } from './http.ts';
import { consoleAssets } from './pages.ts';

const PAGE = new URL('../../web/index.html', import.meta.url);
const DESIGN = new URL('../../docs/marketplace.md', import.meta.url);
const AGENT = new URL('../../host-agent/', import.meta.url);

/**
 * What the page reads, per operation and status. `a.b` walks an object, `[]` an array.
 *
 * Every entry is checked in both directions: declared by the contract, and present in
 * the page. A line here that the page does not use is as much a failure as a field the
 * contract does not have.
 */
const READS: ReadonlyArray<{ op: string; status: string; fields: readonly string[] }> = [
  { op: 'getHealth', status: '200', fields: ['status', 'version'] },
  { op: 'createAuthNonce', status: '201', fields: ['nonce', 'statement'] },
  { op: 'verifyAuthSignature', status: '201', fields: ['session_token', 'wallet.id', 'wallet.address'] },
  { op: 'getMe', status: '200', fields: ['wallet.id', 'wallet.address'] },
  {
    op: 'getTokenStanding',
    status: '200',
    fields: ['enabled', 'balance_tokens', 'tier', 'machine_limit', 'tiers[].name', 'tiers[].min_tokens', 'tiers[].machine_limit'],
  },
  {
    op: 'getBalance',
    status: '200',
    fields: ['balance_uc', 'held_uc', 'available_uc', 'granted_uc', 'refundable_uc'],
  },
  {
    op: 'listReceipts',
    status: '200',
    fields: [
      'data[].kind',
      'data[].amount_uc',
      'data[].direction',
      'data[].state',
      'data[].ref.type',
      'data[].ref.id',
      'data[].opened_at',
    ],
  },
  { op: 'createApiKey', status: '201', fields: ['secret', 'key.key_prefix', 'key.daily_cap_uc', 'key.resets_at'] },
  {
    op: 'listApiKeys',
    status: '200',
    fields: [
      'data[].label',
      'data[].key_prefix',
      'data[].daily_cap_uc',
      'data[].spent_today_uc',
      'data[].enabled',
      'data[].last_used_at',
    ],
  },
  {
    op: 'listMachineClasses',
    status: '200',
    fields: [
      'data[].slug',
      'data[].display_name',
      'data[].memory_gb',
      'data[].vcpus',
      'data[].ram_gb',
      'data[].disk_gb',
      'data[].rate_uc_per_hour',
      'data[].rate_uc_per_second_display',
      'data[].available',
      /* When the offers behind `available` were last seen. The page says nothing about
       * freshness when it is absent rather than inventing a time. */
      'data[].availability_observed_at',
      /* Community-hosted offers, listed apart and badged (docs/marketplace.md §10.4). A
       * null `community_availability_observed_at` is a type the community network has
       * never offered, which keeps the list off the page while the market is closed. */
      'data[].community_available',
      'data[].community_available_count',
      'data[].community_availability_observed_at',
    ],
  },
  { op: 'listSshKeys', status: '200', fields: ['data[].id', 'data[].label', 'data[].algorithm', 'data[].fingerprint'] },
  { op: 'createSshKey', status: '201', fields: ['fingerprint'] },
  {
    op: 'listInstances',
    status: '200',
    fields: [
      'data[].id',
      'data[].display_name',
      'data[].state',
      'data[].rate_uc_per_hour',
      'data[].stop_reason',
      'data[].attempt_count',
      'data[].metered_seconds',
      'data[].charged_uc',
      'data[].seconds_of_balance_remaining',
      'data[].notebook_url',
      'data[].hosting',
    ],
  },
  { op: 'createInstance', status: '201', fields: ['id', 'display_name', 'rate_uc_per_hour', 'hosting'] },
  {
    op: 'getInstanceAccess',
    status: '200',
    fields: ['ssh.command', 'ssh.host', 'ssh.port', 'ssh.user', 'notebook.url', 'notebook.expires_at'],
  },
  /* A plain USDG transfer from the signed-in wallet: the intent hands back ready-made
   * calldata, the wallet sends it, and the page reports the hash. */
  {
    op: 'createTopupIntent',
    status: '201',
    fields: ['id', 'amount_uc', 'transfer.token_address', 'transfer.data', 'transfer.pay_to'],
  },
  { op: 'submitTopupAuthorization', status: '202', fields: ['state', 'confirmations', 'tx_hash'] },
  {
    op: 'listDeposits',
    status: '200',
    fields: ['data[].state', 'data[].confirmations', 'data[].tx_hash', 'data[].credited_uc', 'data[].detected_at'],
  },
  /* The Host tab (docs/marketplace.md §14), all on the session. The profile's earnings
   * stand in for the statement's until it has loaded. */
  {
    op: 'getHost',
    status: '200',
    fields: [
      'state',
      'suspended_reason',
      'share_bps',
      'payout_minimum_uc',
      'earnings.owed_uc',
      'earnings.maturing_uc',
      'earnings.held_uc',
      'earnings.requested_uc',
      'earnings.payable_uc',
      'earnings.paid_uc',
      'earnings.in_flight_uc',
    ],
  },
  { op: 'createHost', status: '201', fields: ['id'] },
  {
    op: 'listHostTokens',
    status: '200',
    fields: [
      'data[].id',
      'data[].label',
      'data[].token_prefix',
      'data[].machine_id',
      'data[].last_used_at',
      'data[].revoked_at',
      'data[].created_at',
    ],
  },
  { op: 'createHostToken', status: '201', fields: ['secret', 'token.token_prefix', 'token.label'] },
  {
    op: 'listHostMachines',
    status: '200',
    fields: [
      'data[].id',
      'data[].label',
      'data[].state',
      'data[].public_ipv4',
      'data[].ssh_port_first',
      'data[].ssh_port_last',
      'data[].agent_version',
      'data[].driver_version',
      'data[].cuda_version',
      'data[].userns_remap',
      'data[].last_heartbeat_at',
      'data[].verified_at',
      'data[].draining',
      'data[].gpus[].index',
      'data[].gpus[].gpu_uuid',
      'data[].gpus[].machine_class',
      'data[].gpus[].state',
      'data[].gpus[].verified_at',
      'data[].gpus[].unhealthy_reason',
      'data[].gpus[].rented',
      'data[].reliability.rentals_started_count',
      'data[].reliability.rentals_completed_count',
      'data[].reliability.rentals_dropped_count',
      'data[].reliability.dropped_wallets_count',
    ],
  },
  { op: 'drainHostMachine', status: '200', fields: ['draining'] },
  { op: 'resumeHostMachine', status: '200', fields: ['draining'] },
  {
    op: 'getHostEarnings',
    status: '200',
    fields: [
      'owed_uc',
      'maturing_uc',
      'held_uc',
      'requested_uc',
      'payable_uc',
      'paid_uc',
      'in_flight_uc',
      'rentals[].job_id',
      'rentals[].machine_class',
      'rentals[].started_at',
      'rentals[].ended_at',
      'rentals[].billed_seconds',
      'rentals[].charged_uc',
      'rentals[].host_share_uc',
      'rentals[].share_bps',
      'rentals[].matures_at',
      'rentals[].matured',
    ],
  },
  {
    op: 'listHostPayoutRequests',
    status: '200',
    fields: [
      'data[].id',
      'data[].amount_uc',
      'data[].state',
      'data[].requested_at',
      'data[].decided_at',
      'data[].decision_note',
    ],
  },
  { op: 'createHostPayoutRequest', status: '201', fields: ['id', 'amount_uc'] },
];

/**
 * The properties a schema declares: its own, and those of every `allOf` member.
 *
 * `HostEarnings` is the summary and the rental lines joined by `allOf`, with no
 * `properties` of its own, so a walker that looked only at `properties` would report every
 * field of the earnings statement as undeclared.
 */
function propertiesOf(schema: unknown): Record<string, unknown> {
  const node = deref<Record<string, unknown>>(schema);
  const parts = Array.isArray(node['allOf']) ? (node['allOf'] as unknown[]) : [];
  return Object.assign({}, ...parts.map(propertiesOf), deref<Record<string, unknown>>(node['properties'] ?? {}));
}

/** `value` matched literally inside a regular expression. */
const literal = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A path with each `${...}` or `{name}` hole made the same hole, so the two compare. */
const hole = (path: string): string => path.replace(/\$\{[^}]*\}/g, '{}').replace(/\{[^}]*\}/g, '{}');

/** Every API call in the page, as `METHOD /path` with its holes, from the source. */
function calls(html: string): string[] {
  const called = [...html.matchAll(/'(GET|POST|PATCH|DELETE)',\s*['`](\/v1\/[^'`]*)['`]/g)].map(
    (m) => `${m[1]} ${hole(m[2]!)}`,
  );
  const direct = [...html.matchAll(/fetch\(['`](\/v1\/[^'`]*)['`]/g)].map((m) => `GET ${hole(m[1]!)}`);
  return [...new Set([...called, ...direct])];
}

/** The text between `<!-- §16 name -->` and `<!-- /§16 name -->` in the page, as read. */
function pageText(html: string, name: string): string {
  const open = `<!-- §16 ${name} -->`;
  const start = html.indexOf(open);
  const end = html.indexOf(`<!-- /§16 ${name} -->`);
  assert.ok(start !== -1 && end > start, `the page marks no §16 ${name}`);
  const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  return html
    .slice(start + open.length, end)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39);/g, (entity) => entities[entity] ?? entity)
    .replace(/\s+/g, ' ')
    .replace(/ ([.,;:])/g, '$1')
    .trim();
}

/**
 * A quoted passage of `docs/marketplace.md` §16, introduced by a line starting `lead`, as
 * a reader sees it: the quote marks, the bold, the list numbers and the checkbox gone.
 */
function designText(markdown: string, lead: string): string {
  const lines = markdown.split('\n');
  const at = lines.findIndex((line) => line.startsWith(lead));
  assert.ok(at !== -1, `docs/marketplace.md has no line starting ${JSON.stringify(lead)}`);
  const quote: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.startsWith('>')) quote.push(line.replace(/^>\s?/, '').replace(/^\s*\d+\.\s+/, ''));
    else if (quote.length > 0 && line.trim() !== '') break;
  }
  return quote.join(' ').replace(/\*\*/g, '').replace(/☐/g, '').replace(/\s+/g, ' ').trim();
}

/** Walks a dotted path through a response schema, following `$ref` at every hop. */
function declares(schema: unknown, path: string): boolean {
  let node = deref<Record<string, unknown>>(schema);
  for (const step of path.split('.')) {
    const name = step.endsWith('[]') ? step.slice(0, -2) : step;
    const properties = propertiesOf(node);
    if (!(name in properties)) return false;
    node = deref<Record<string, unknown>>(properties[name]);
    if (step.endsWith('[]')) {
      if (node['items'] === undefined) return false;
      node = deref<Record<string, unknown>>(node['items']);
    }
  }
  return true;
}

describe('the console page', () => {
  const html = readFileSync(PAGE, 'utf8');

  test('is served at the root as HTML, uncached', async () => {
    const server = createWattServer({ routes: [], pages: consoleAssets().pages, log: () => undefined });
    const res = await server.handle({ method: 'GET', path: '/' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.raw, /<!doctype html>/i);
  });

  test('answers HEAD with no body', async () => {
    const server = createWattServer({ routes: [], pages: consoleAssets().pages, log: () => undefined });
    const res = await server.handle({ method: 'HEAD', path: '/' });
    assert.equal(res.status, 200);
    assert.equal(res.raw, '');
  });

  test('is a document, not an endpoint: POST to it is 404, not 405', async () => {
    const server = createWattServer({ routes: [], pages: consoleAssets().pages, log: () => undefined });
    const res = await server.handle({ method: 'POST', path: '/' });
    assert.equal(res.status, 404);
    assert.equal(res.headers['allow'], undefined);
  });

  test('is absent when no page is configured, so the API alone is unchanged', async () => {
    const server = createWattServer({ routes: [], log: () => undefined });
    const res = await server.handle({ method: 'GET', path: '/' });
    assert.equal(res.status, 404);
  });

  test('finds the page and both libraries', () => {
    const assets = consoleAssets();
    assert.deepEqual(assets.missing, []);
    assert.equal(assets.pages[0]?.path, '/');
    for (const pkg of ['@noble/curves', '@noble/hashes']) {
      assert.ok(
        assets.pages.some((page) => page.path.startsWith(`/vendor/${pkg}/`)),
        `nothing served for ${pkg}`,
      );
    }
  });

  test('serves the signing libraries as JavaScript', async () => {
    const server = createWattServer({ routes: [], pages: consoleAssets().pages, log: () => undefined });
    const res = await server.handle({ method: 'GET', path: '/vendor/@noble/curves/secp256k1.js' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.match(res.raw, /secp256k1/);
  });

  /**
   * Every module the page can reach is served, and the graph stays inside the two
   * packages the import map covers.
   *
   * The walker takes both quote styles and both `import … from` and `export … from`,
   * and the count is asserted to be well above four, because a pattern that matches
   * too little would otherwise pass while checking nothing.
   */
  test('every module the page can reach is served', () => {
    const served = new Set(consoleAssets().pages.map((page) => page.path));
    const specifier = /(?:import|export)[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;
    const entries = ['@noble/curves/secp256k1.js', '@noble/hashes/sha3.js', '@noble/hashes/utils.js'];
    const seen = new Set<string>();
    const outside: string[] = [];
    const unserved: string[] = [];
    const queue = [...entries];
    while (queue.length > 0) {
      const module = queue.pop()!;
      if (seen.has(module)) continue;
      seen.add(module);
      if (!module.startsWith('@noble/')) {
        outside.push(module);
        continue;
      }
      if (!served.has(`/vendor/${module}`)) {
        unserved.push(module);
        continue;
      }
      const source = readFileSync(new URL(`../../node_modules/${module}`, import.meta.url), 'utf8');
      for (const match of source.matchAll(specifier)) {
        const target = match[1] ?? match[2]!;
        queue.push(
          target.startsWith('.')
            ? new URL(target, new URL(module, 'file:///')).pathname.slice(1)
            : target,
        );
      }
    }
    assert.deepEqual(unserved, [], 'the page imports a module the server does not serve');
    assert.deepEqual(outside, [], 'the graph left the vendored packages');
    assert.ok(seen.size > 20, `the walker found only ${seen.size} modules; it is matching nothing`);
  });

  test('the import map points at where the libraries are served', () => {
    const map = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)![1]!) as {
      imports: Record<string, string>;
    };
    assert.deepEqual(map.imports, { '@noble/': '/vendor/@noble/' });
    const served = new Set(consoleAssets().pages.map((page) => page.path));
    for (const match of html.matchAll(/from '(@noble\/[^']+)'/g)) {
      assert.ok(served.has(`/vendor/${match[1]}`), `the page imports ${match[1]}, which is not served`);
    }
  });

  /**
   * Every `fetch`/`api` call in the page, taken from the source rather than listed, so a
   * new call cannot be added without passing through this check.
   *
   * Single quotes, double quotes and template literals are all matched, because a path
   * with an id in it is written as a template literal. A `${...}` hole is compared
   * against the contract's `{instance_id}` as a hole rather than textually, and a floor
   * on the count means that losing a whole group of calls fails the test.
   */
  test('calls only paths the contract declares', () => {
    const declared = new Set(operations().map((op) => `${op.method.toUpperCase()} ${hole(op.path)}`));
    const all = calls(html);
    assert.ok(all.length >= 14, `expected the page to call the API; found ${all.length}`);
    assert.ok(
      all.some((entry) => entry.includes('{}')),
      'no call with an id in the path was matched, so the template-literal branch is dead',
    );
    assert.deepEqual(
      all.filter((entry) => !declared.has(entry)),
      [],
      'the page calls an endpoint spec/openapi.yaml does not declare',
    );
  });

  test('reads only response fields the contract declares', () => {
    const byId = new Map(operations().map((op) => [op.operationId, op]));
    const missing: string[] = [];
    for (const read of READS) {
      const op = byId.get(read.op);
      assert.ok(op !== undefined, `no such operation: ${read.op}`);
      const response = op.responses[read.status];
      assert.ok(response !== undefined, `${read.op} declares no ${read.status}`);
      for (const field of read.fields) {
        if (!declares(response.schema, field)) missing.push(`${read.op} ${read.status}: ${field}`);
      }
    }
    assert.deepEqual(missing, [], 'the page reads fields the contract does not declare');
  });

  test('reads every field it declares reading', () => {
    const unused = READS.flatMap((read) =>
      read.fields
        .map((field) => field.split('.').pop()!.replace(/\[\]$/, ''))
        .filter((name) => !new RegExp(`\\b${name}\\b`).test(html))
        .map((name) => `${read.op}: ${name}`),
    );
    assert.deepEqual(unused, [], 'declared as read by the page, but absent from it');
  });
});

describe('the live numbers page', () => {
  const live = readFileSync(new URL('../../web/live.html', import.meta.url), 'utf8');
  const LIVE_READS: ReadonlyArray<{ op: string; fields: readonly string[] }> = [
    {
      op: 'getNetworkStats',
      fields: [
        'machines_running',
        'machines_started',
        'seconds_metered',
        'wallets',
        'gpu_types',
        'gpu_types_available',
        'as_of',
      ],
    },
    { op: 'listMachineClasses', fields: ['data[].display_name', 'data[].memory_gb', 'data[].available'] },
  ];

  test('is served at /live as HTML', async () => {
    const server = createWattServer({ routes: [], pages: consoleAssets().pages, log: () => undefined });
    const res = await server.handle({ method: 'GET', path: '/live' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.raw, live);
  });

  test('calls only the two open reads, and reads only fields the contract declares', () => {
    const paths = [...live.matchAll(/fetch\('([^']+)'/g)].map((match) => match[1]);
    assert.deepEqual(paths.toSorted(), ['/v1/machines', '/v1/public/network']);

    const byId = new Map(operations().map((op) => [op.operationId, op]));
    for (const read of LIVE_READS) {
      const response = byId.get(read.op)?.responses['200'];
      assert.ok(response !== undefined, `${read.op} declares no 200`);
      for (const field of read.fields) {
        assert.ok(declares(response.schema, field), `${read.op}: ${field} is not in the contract`);
        const name = field.split('.').pop()!.replace(/\[\]$/, '');
        assert.match(live, new RegExp(`\\b${name}\\b`), `${read.op}: ${name} is not read by the page`);
      }
    }
  });

  test('shows no price and holds no credential', () => {
    assert.equal(/rate_uc|_uc\b|\$\d|authorization|localStorage/i.test(live), false);
  });
});

/*
 * The Host tab and community-hosted offers (docs/marketplace.md). What these hold to the
 * platform is what the page cannot ask the API for: which operations a host needs, the
 * versions of the text it shows, the requirements it lists and the words of §16 itself.
 * How the page behaves with them is src/api/dashboard.test.ts, in a browser.
 */
describe('the console page, for hosts', () => {
  const html = readFileSync(PAGE, 'utf8');
  const byRoute = new Map(operations().map((op) => [`${op.method.toUpperCase()} ${hole(op.path)}`, op]));
  const called = calls(html).map((entry) => byRoute.get(entry));

  test("drives every host operation a session has, and never the agent's", () => {
    const ids = new Set(called.map((op) => op?.operationId));
    const host = operations().filter((op) => op.path.startsWith('/v1/host') && !op.path.startsWith('/v1/host/agent/'));
    assert.ok(host.length >= 11, `expected the contract's host operations; found ${host.length}`);
    /* Retiring a machine and rotating a token are in the design but not yet in the API;
     * every host operation the API has is one this page offers. */
    assert.deepEqual(host.filter((op) => !ids.has(op.operationId)).map((op) => op.operationId), []);
    /* The agent's routes take a host token, which this page never holds: a session there
     * is refused, so a call to one would be a page speaking as a machine. */
    assert.deepEqual(
      called.filter((op) => op?.path.startsWith('/v1/host/agent/')).map((op) => op?.operationId),
      [],
    );
  });

  /*
   * The page shows a version of the host terms and of the community notice, and sends that
   * version when they are accepted. The server refuses any other, so a version bumped
   * there and not here would make the page unusable. This test catches the mismatch.
   */
  test('accepts the versions of the host terms and the community notice the platform asks for', () => {
    const constant = (name: string) => new RegExp(`const ${name} = '([^']+)';`).exec(html)?.[1];
    assert.equal(constant('HOST_TERMS_VERSION'), HOST_TERMS_VERSION);
    assert.equal(constant('COMMUNITY_NOTICE_VERSION'), COMMUNITY_NOTICE_VERSION);
    assert.match(html, /body: \{ terms_version: HOST_TERMS_VERSION \}/);
    assert.match(html, /community_notice_version: COMMUNITY_NOTICE_VERSION/);
  });

  /* D-19: §16 is published as written, and "edit §16 and the page together". */
  test('shows the words of §16 as written: the badge line, the notice and the host terms', () => {
    const design = readFileSync(DESIGN, 'utf8');
    assert.equal(pageText(html, 'badge line'), designText(design, '**One line under the badge**'));
    assert.equal(pageText(html, 'notice'), designText(design, '**The notice in the rent dialog**'));
    assert.equal(pageText(html, 'host terms'), designText(design, '**Host terms**'));
    assert.match(design, /\*\*Badge\*\* on an offer, a machine and an instance: `Community hosted`/);
    assert.ok((html.match(/<span class="badge comm">Community hosted<\/span>/g) ?? []).length >= 3);
  });

  test("lists a machine's requirements as the platform checks them", () => {
    const start = html.indexOf('id="reqList"');
    const list = html.slice(start, html.indexOf('</ul>', start)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    const after = html.slice(html.indexOf('</ul>', start), html.indexOf('</div>', html.indexOf('</ul>', start)));
    const agent = JSON.parse(readFileSync(new URL('package.json', AGENT), 'utf8')) as { engines: { node: string } };
    const node = /^>=(\d+\.\d+)\.\d+$/.exec(agent.engines.node)?.[1];
    for (const wanted of [
      `CUDA ${MIN_CUDA_VERSION} or newer`,
      `version ${MIN_ENGINE_MAJOR} or newer`,
      `toolkit, ${MIN_GPU_TOOLKIT_VERSION} or newer`,
      `at least ${MIN_HOST_RESERVE_VCPUS} vCPUs and ${MIN_HOST_RESERVE_RAM_GB} GB of RAM`,
      `${IMAGE_DISK_GB} GB free for the image`,
      `Node.js ${String(node)} or newer`,
    ]) {
      assert.ok(list.includes(wanted), `the requirements do not say "${wanted}"`);
    }
    assert.ok(
      after.includes(`At most ${MAX_GPUS_PER_MACHINE} GPUs per machine and ${MAX_MACHINES_PER_HOST} machines per host`),
      'the limits per machine and per host',
    );
    const checks = /<code id="checkCmds">([\s\S]*?)<\/code>/.exec(html)?.[1] ?? '';
    assert.match(checks, new RegExp(`# ${literal(MIN_GPU_TOOLKIT_VERSION)} or newer`));
    assert.match(checks, new RegExp(`# ${MIN_ENGINE_MAJOR} or newer`));
  });

  /* The commands put the agent where its own unit runs it from, and register it the same way. */
  test('installs the agent where its own systemd unit runs it from', () => {
    const unit = readFileSync(new URL('systemd/watt-agent.service', AGENT), 'utf8');
    const exec = /^ExecStart=(\S+) (\S+) run$/m.exec(unit);
    assert.ok(exec !== null, 'the unit has an ExecStart of the form `<node> <main.ts> run`');
    const [, node, main] = exec;
    const install = /<code id="installCmds">([\s\S]*?)<\/code>/.exec(html)?.[1] ?? '';
    const start = /<code id="startCmds">([\s\S]*?)<\/code>/.exec(html)?.[1] ?? '';
    const root = main?.replace(/\/src\/main\.ts$/, '');
    assert.ok(root !== undefined && root !== main, `the unit runs ${String(main)}, not <root>/src/main.ts`);
    assert.match(install, new RegExp(`^cp -r host-agent/\\. ${literal(root)}/$`, 'm'));
    assert.match(install, new RegExp(`^install -m 0644 ${literal(root)}/systemd/watt-agent\\.service /etc/systemd/system/$`, 'm'));
    assert.match(start, new RegExp(`^node ${literal(main ?? '')} register$`, 'm'));
    assert.ok(html.includes(`The unit runs <span class="mono">${String(node)}</span>`));
  });
});
