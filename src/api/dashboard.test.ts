/**
 * The dashboard in a real browser: the Host tab, and community-hosted offers among the GPUs.
 *
 * `pages.test.ts` reads the page's source against the contract. This drives the page as a
 * person would. It is served exactly as the API serves it (`consoleAssets()`, the vendored
 * modules included), every request it makes is answered by a mock of the API, and every
 * assertion is on what the page shows or on what it sent. The mock checks both halves of
 * each exchange against `spec/openapi.yaml`: the body the page sends against the
 * operation's request schema, and its own reply against the response schema. So neither the
 * page nor these fixtures can drift from the contract without a test saying so.
 *
 * Some of this can only be seen in a browser. A machine's label, a GPU's id, a driver's
 * version and an unhealthy reason are text a host typed or its agent sent, so they are
 * attacker-controlled, and they must reach the page as text. Each such fixture carries
 * markup that would set a flag if it ran, and every test asserts it never did.
 *
 * Skipped with a reason when playwright does not resolve, and a failure under CI, as
 * the site check is (`test/harness/environment.ts`).
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import type { Browser, Page, Route } from 'playwright';

import { contract, match, operation } from '#harness/contract';
import { canResolve, skipOrFail } from '#harness/environment';
import { explain, validate } from '#harness/jsonschema';
import { ConfigError, parseConfig } from '../../host-agent/src/config.ts';
import { DEFAULT_CONFIG_PATH, DEFAULT_TOKEN_PATH } from '../../host-agent/src/constants.ts';
import { COMMUNITY_NOTICE_VERSION, HOST_TERMS_VERSION } from '../marketplace/constants.ts';
import { createWattServer, type WattServer } from './http.ts';
import { consoleAssets } from './pages.ts';

const skip = canResolve('playwright', import.meta)
  ? false
  : skipOrFail(
      'playwright does not resolve, so the dashboard cannot be driven in a browser',
      'npm ci (it is a pinned devDependency) and `npx playwright install --with-deps chromium`',
    );

type Json = Record<string, unknown>;

/** Markup anything a host names could carry. Run, it sets a flag every test looks for. */
const MARKUP = '<img src=x onerror="window.__ran=1">';
const ADDRESS = '0x2cfb000000000000000000000000000000048ba0';
const SECRET = 'wh_7K2M9QXA4B6C8D0E1F3G5H7J9K1M3N5P';
const REQUEST_ID = 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const id = (prefix: string, n: number): string => `${prefix}_01JDPQ7W8Z4X0V9M3K2YT6B5${String(n).padStart(2, '0')}`;
const iso = (agoMs: number): string => new Date(Date.now() - agoMs).toISOString();
const MINUTE = 60_000;
const DAY = 86_400_000;

/* ----------------------------------------------------------------- fixtures */

function machineClass(slug: string, name: string, overrides: Json = {}): Json {
  return {
    slug,
    display_name: name,
    memory_gb: 24,
    vcpus: 8,
    ram_gb: 48,
    disk_gb: 200,
    rate_uc_per_hour: 560_000,
    rate_uc_per_second_display: '0.0001555',
    available: false,
    availability_observed_at: iso(MINUTE),
    community_available: false,
    community_available_count: 0,
    community_availability_observed_at: null,
    updated_at: iso(DAY),
    ...overrides,
  };
}

function hostProfile(overrides: Json = {}): Json {
  return {
    id: id('hst', 0),
    state: 'active',
    terms_version: HOST_TERMS_VERSION,
    current_terms_version: HOST_TERMS_VERSION,
    terms_accepted_at: iso(9 * DAY),
    suspended_reason: null,
    share_bps: 7_500,
    payout_minimum_uc: 20_000_000,
    machine_count: 1,
    earnings: earningsSummary(),
    created_at: iso(9 * DAY),
    ...overrides,
  };
}

function earningsSummary(overrides: Json = {}): Json {
  return {
    owed_uc: 41_250_000,
    maturing_uc: 9_000_000,
    held_uc: 0,
    requested_uc: 0,
    payable_uc: 32_250_000,
    paid_uc: 120_000_000,
    in_flight_uc: 0,
    ...overrides,
  };
}

function hostGpu(n: number, overrides: Json = {}): Json {
  return {
    id: id('hgp', n),
    index: n,
    gpu_uuid: `GPU-5f3e0b1c-2a4d-4e6f-8a9b-0c1d2e3f4a5${String(n)}`,
    machine_class: 'rtx4090-24',
    state: 'ready',
    verified_at: iso(3 * 60 * MINUTE),
    unhealthy_reason: null,
    rented: false,
    ...overrides,
  };
}

function hostMachine(overrides: Json = {}): Json {
  return {
    id: id('hmc', 0),
    label: `basement rig ${MARKUP}`,
    state: 'online',
    public_ipv4: '45.10.20.30',
    ssh_port_first: 40_000,
    ssh_port_last: 40_099,
    agent_version: '0.1.0',
    driver_version: `550.120 ${MARKUP}`,
    cuda_version: '12.4',
    userns_remap: false,
    last_heartbeat_at: iso(9_000),
    verified_at: iso(3 * 60 * MINUTE),
    draining: false,
    registered_at: iso(8 * DAY),
    gpus: [
      hostGpu(0, { rented: true }),
      hostGpu(1),
      hostGpu(2, { state: 'unhealthy', verified_at: null, unhealthy_reason: `xid_79 ${MARKUP}`, gpu_uuid: `GPU-${MARKUP}` }),
    ],
    reliability: { rentals_started_count: 12, rentals_completed_count: 11, rentals_dropped_count: 1, dropped_wallets_count: 1 },
    ...overrides,
  };
}

function hostToken(n: number, overrides: Json = {}): Json {
  return {
    id: id('htk', n),
    label: n === 0 ? 'basement rig' : `spare ${MARKUP}`,
    token_prefix: n === 0 ? 'wh_7K2M9QXA' : 'wh_AB12CD34',
    machine_id: n === 0 ? id('hmc', 0) : null,
    bound_at: n === 0 ? iso(8 * DAY) : null,
    last_used_at: n === 0 ? iso(30_000) : null,
    revoked_at: null,
    created_at: iso(8 * DAY),
    ...overrides,
  };
}

function rentalLine(n: number, overrides: Json = {}): Json {
  return {
    job_id: id('hjb', n),
    machine_class: 'rtx4090-24',
    started_at: iso(2 * DAY),
    ended_at: iso(2 * DAY - 120 * MINUTE),
    billed_seconds: 7_200,
    charged_uc: 1_120_000,
    host_share_uc: 840_000,
    share_bps: 7_500,
    matures_at: new Date(Date.now() + 5 * DAY).toISOString(),
    matured: false,
    ...overrides,
  };
}

function payoutRequest(n: number, overrides: Json = {}): Json {
  return {
    id: id('hpr', n),
    amount_uc: 120_000_000,
    state: 'paid',
    payout_id: id('pay', n),
    requested_at: iso(4 * DAY),
    decided_at: iso(3 * DAY),
    decision_note: null,
    withdrawn_at: null,
    ...overrides,
  };
}

/** Everything the mock knows. A test changes what it needs and the mock keeps it coherent. */
type World = {
  host: Json | null;
  tokens: Json[];
  machines: Json[];
  earnings: Json;
  requests: Json[];
  catalog: Json[];
  instances: Json[];
  balance: Json;
};

function world(overrides: Partial<World> = {}): World {
  return {
    host: hostProfile(),
    tokens: [hostToken(0), hostToken(1)],
    machines: [hostMachine()],
    earnings: {
      ...earningsSummary(),
      rentals: [
        rentalLine(0, { ended_at: null, matures_at: null, started_at: iso(60 * MINUTE), billed_seconds: 3_540, charged_uc: 550_000, host_share_uc: 412_500 }),
        rentalLine(1),
      ],
    },
    requests: [payoutRequest(0), payoutRequest(1, { state: 'rejected', payout_id: null, decision_note: `asked twice ${MARKUP}` })],
    catalog: [
      machineClass('rtx3090-24', 'rtx 3090', { available: true, rate_uc_per_hour: 315_000, rate_uc_per_second_display: '0.0000875' }),
      machineClass('rtx4090-24', 'rtx 4090', {
        community_available: true,
        community_available_count: 3,
        community_availability_observed_at: iso(20_000),
      }),
      machineClass('a100-80', 'a100', { memory_gb: 80, rate_uc_per_hour: 1_130_000, rate_uc_per_second_display: '0.0003138' }),
    ],
    instances: [],
    balance: {
      balance_uc: 4_900_000,
      held_uc: 0,
      available_uc: 4_900_000,
      refundable_uc: 4_900_000,
      granted_uc: 0,
      version: 3,
      updated_at: iso(MINUTE),
    },
    ...overrides,
  };
}

const errorBody = (code: string, message: string): Json => ({ error: { code, message, request_id: REQUEST_ID } });

/** The contract's own session-shaped `getMe` example, for this test's wallet. */
function me(): Json {
  const example = (operation('getMe').responses['200']?.example ?? {}) as Json;
  return { ...example, wallet: { ...(example['wallet'] as Json), address: ADDRESS } };
}

/* ----------------------------------------------------------------- the mock */

type Reply = { readonly status: number; readonly json?: unknown };

function answer(w: World, method: string, path: string, body: unknown): Reply {
  const sent = (body ?? {}) as Json;
  const list = (data: unknown[]): Reply => ({ status: 200, json: { data, page: { next_cursor: null, has_more: false } } });
  switch (`${method} ${path}`) {
    case 'GET /v1/health':
      return { status: 200, json: { status: 'ok', version: 'test', time: iso(0) } };
    case 'GET /v1/me':
      return { status: 200, json: me() };
    case 'GET /v1/balance':
      return { status: 200, json: w.balance };
    case 'GET /v1/token':
      return {
        status: 200,
        json: {
          enabled: true,
          token: { symbol: 'WATT', address: '0xe7f2fd9c17ec5488358d41b44e5526f748e0063a', chain_id: 4663 },
          balance_tokens: '0',
          tier: null,
          machine_limit: 1,
          read_at: iso(0),
          tiers: [
            { name: 'bronze', min_tokens: 100_000, machine_limit: 2 },
            { name: 'silver', min_tokens: 500_000, machine_limit: 3 },
            { name: 'gold', min_tokens: 2_000_000, machine_limit: 5 },
          ],
        },
      };
    case 'GET /v1/receipts':
      return list([]);
    case 'GET /v1/ssh-keys':
      return {
        status: 200,
        json: { data: [{ id: id('key', 0), label: 'made in the browser', algorithm: 'ssh-ed25519', fingerprint: 'SHA256:1nF9kQ0mZ2pL8xT4vB6cY7wR3sD5gH1jK9aE0oU2iQ4', created_at: iso(DAY) }] },
      };
    case 'GET /v1/instances':
      return list(w.instances);
    case 'GET /v1/machines':
      return { status: 200, json: { data: w.catalog } };
    case 'POST /v1/instances': {
      const instance = {
        id: id('ins', w.instances.length),
        machine_class: sent['machine_class'],
        display_name: 'rtx 4090',
        state: 'provisioning',
        rate_uc_per_hour: 560_000,
        requested_at: iso(0),
        answered_at: null,
        stopped_at: null,
        stop_reason: null,
        metered_seconds: 0,
        charged_uc: 0,
        attempt_count: 1,
        seconds_of_balance_remaining: null,
        notebook_url: null,
        hosting: sent['hosting'] === 'community' ? 'community' : 'supplier',
      };
      w.instances.unshift(instance);
      return { status: 201, json: instance };
    }
    case 'GET /v1/host':
      return w.host === null ? { status: 404, json: errorBody('not_found', 'This wallet is not a host.') } : { status: 200, json: w.host };
    case 'POST /v1/host':
      w.host = hostProfile({ machine_count: 0 });
      w.machines = [];
      w.tokens = [];
      return { status: 201, json: w.host };
    case 'GET /v1/host/tokens':
      return { status: 200, json: { data: w.tokens } };
    case 'POST /v1/host/tokens': {
      const token = hostToken(9, { label: sent['label'], token_prefix: SECRET.slice(0, 11), created_at: iso(0) });
      w.tokens.unshift(token);
      return { status: 201, json: { token, secret: SECRET } };
    }
    case 'GET /v1/host/machines':
      return { status: 200, json: { data: w.machines } };
    case 'GET /v1/host/earnings':
      return { status: 200, json: w.earnings };
    case 'GET /v1/host/payout-requests':
      return { status: 200, json: { data: w.requests } };
    case 'POST /v1/host/payout-requests': {
      const request = payoutRequest(9, { amount_uc: sent['amount_uc'], state: 'requested', payout_id: null, requested_at: iso(0), decided_at: null });
      w.requests.unshift(request);
      return { status: 201, json: request };
    }
  }
  const token = /^\/v1\/host\/tokens\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && token !== null) {
    const found = w.tokens.find((t) => t['id'] === token[1]);
    if (found === undefined) return { status: 404, json: errorBody('not_found', 'No such host token.') };
    found['revoked_at'] = iso(0);
    return { status: 204 };
  }
  const drain = /^\/v1\/host\/machines\/([^/]+)\/(drain|resume)$/.exec(path);
  if (method === 'POST' && drain !== null) {
    const found = w.machines.find((m) => m['id'] === drain[1]);
    if (found === undefined) return { status: 404, json: errorBody('not_found', 'No such machine.') };
    found['draining'] = drain[2] === 'drain';
    return { status: 200, json: { id: found['id'], state: found['state'], draining: found['draining'] } };
  }
  return { status: 404, json: errorBody('not_found', 'No such resource.') };
}

type Exchange = { readonly method: string; readonly path: string; readonly body: unknown; readonly status: number };

/** One browser tab on the dashboard, with what it sent and anything that went wrong. */
type Tab = {
  readonly page: Page;
  readonly world: World;
  /** Every request the page made of the API, in order. */
  readonly exchanges: Exchange[];
  /** Page errors, native dialogs, and every exchange the contract does not allow. */
  readonly problems: string[];
  readonly close: () => Promise<void>;
};

async function serve(tab: Omit<Tab, 'close'>, route: Route): Promise<void> {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  const method = request.method();
  const raw = request.postData();
  const body: unknown = raw === null || raw === '' ? undefined : JSON.parse(raw);
  const found = match(method, path);
  if (found === null) tab.problems.push(`${method} ${path}: not an operation spec/openapi.yaml declares`);
  else if (found.operation.requestBodySchema !== null && body !== undefined) {
    const violations = validate(body, found.operation.requestBodySchema, { root: contract() });
    if (violations.length > 0) tab.problems.push(`${method} ${path}: the page sent a body the contract refuses\n${explain(violations)}`);
  }
  const reply = answer(tab.world, method, path, body);
  if (found !== null) {
    const declared = found.operation.responses[String(reply.status)];
    if (declared === undefined) tab.problems.push(`${method} ${path}: the contract declares no ${String(reply.status)}`);
    else if (declared.schema !== null && reply.json !== undefined) {
      const violations = validate(reply.json, declared.schema, { root: contract() });
      if (violations.length > 0) tab.problems.push(`${method} ${path} ${String(reply.status)}: a fixture the contract refuses\n${explain(violations)}`);
    }
  }
  tab.exchanges.push({ method, path, body, status: reply.status });
  await route.fulfill({
    status: reply.status,
    contentType: 'application/json',
    body: reply.json === undefined ? '' : JSON.stringify(reply.json),
  });
}

let browser: Browser;
let server: WattServer;
let origin = '';

before(async () => {
  if (skip) return;
  server = createWattServer({ routes: [], pages: consoleAssets().pages, log: () => undefined });
  origin = `http://127.0.0.1:${String(await server.listen(0))}`;
  const { chromium } = await import('playwright');
  browser = await chromium.launch();
});

after(async () => {
  if (skip) return;
  await browser.close();
  await server.close();
});

/** Opens the dashboard at `hash`, signed in, against `w`. */
async function open(w: World, hash: string, viewport = { width: 1440, height: 900 }): Promise<Tab> {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(
    `sessionStorage.setItem('watt-session', JSON.stringify({ token: 'wst_test', address: '${ADDRESS}' }))`,
  );
  const page = await context.newPage();
  const tab = { page, world: w, exchanges: [] as Exchange[], problems: [] as string[] };
  page.on('pageerror', (error) => tab.problems.push(`page error: ${String(error)}`));
  page.on('dialog', (dialog) => {
    tab.problems.push(`a native dialog opened: ${dialog.message()}`);
    void dialog.dismiss();
  });
  // Nothing leaves the machine: the page's web fonts fail fast, as on a blocked network.
  await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) => route.abort());
  await page.route('**/v1/**', (route) => serve(tab, route));
  await page.goto(`${origin}/${hash}`);
  return { ...tab, close: () => context.close() };
}

/** No page error, no native dialog, no exchange outside the contract, no markup run. */
async function clean(tab: Tab): Promise<void> {
  assert.equal(await tab.page.evaluate('window.__ran === undefined'), true, 'markup from a fixture ran');
  assert.equal(await tab.page.locator('img[src="x"]').count(), 0, 'markup from a fixture became an element');
  assert.deepEqual(tab.problems, []);
}

const writes = (tab: Tab): Exchange[] => tab.exchanges.filter((x) => x.method !== 'GET');
/** An element's text as the DOM holds it: before CSS uppercases a GPU's name. */
const text = async (page: Page, selector: string): Promise<string> =>
  ((await page.locator(selector).first().textContent()) ?? '').replace(/\s+/g, ' ').trim();
const literal = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Anything sticking out of its card or of the viewport, unless a box that scrolls sideways
 * holds it. `body` hides horizontal overflow, so the page's scroll width cannot show an
 * element that overflows its card.
 * A string, not a function, so the project's `lib` stays free of `dom` (as in site.ts).
 */
const STICKING_OUT = `(() => {
  const scrolls = (el) => /(auto|scroll)/.test(getComputedStyle(el).overflowX);
  const out = [];
  for (const el of document.querySelectorAll('main *, dialog[open] *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    let p = el.parentElement, scroller = false, card = null;
    while (p && p !== document.body) {
      if (scrolls(p)) { scroller = true; break; }
      if (!card && (p.classList.contains('card') || p.tagName === 'DIALOG')) card = p;
      p = p.parentElement;
    }
    if (scroller) continue;
    const box = card ? card.getBoundingClientRect() : { left: 0, right: innerWidth };
    if (r.right > box.right + 0.5 || r.left < box.left - 0.5 || r.right > innerWidth + 0.5) {
      out.push((el.id ? '#' + el.id : el.tagName.toLowerCase() + '.' + String(el.className)) + ' from ' + r.left + ' to ' + r.right);
    }
  }
  return out.slice(0, 10);
})()`;

/* ----------------------------------------------------------------- the tests */

describe('the Host tab', { skip }, () => {
  test("shows a host its machines, GPUs, tokens and earnings as the API reads them, and a host's words as text", async () => {
    const tab = await open(world(), '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostMain', { state: 'visible' });
      await page.waitForSelector('#hostMachines .hm');
      assert.equal(await text(page, '#hsPay'), '$32.2500');
      assert.equal(await text(page, '#hsOwed'), '$41.2500');
      assert.equal(await text(page, '#hsPaid'), '$120.0000');
      assert.equal(await text(page, '#hsGpus'), '2 of 3');

      // The label the host typed, the driver version and the GPU id the agent sent: as text.
      assert.equal(await text(page, '#hostMachines .hm-name'), `basement rig ${MARKUP}`);
      assert.match(await text(page, '#hostMachines .facts'), new RegExp(`driver 550\\.120 ${literal(MARKUP)}`));
      const gpus = await page.locator('#hostMachines tbody tr').allTextContents();
      assert.equal(gpus.length, 3);
      assert.match(gpus[0] ?? '', /rtx 4090[\s\S]*Ready[\s\S]*Rented/);
      assert.match(gpus[1] ?? '', /Ready[\s\S]*Free/);
      assert.match(gpus[2] ?? '', /Unhealthy[\s\S]*xid 79/);
      assert.ok((gpus[2] ?? '').includes(`GPU-${MARKUP}`));
      assert.match(await text(page, '#hostMachines .hm-rec'), /12 rentals started · 11 completed · 1 dropped, across 1 customer/);

      const tokens = await page.locator('#hostTokens tr').allTextContents();
      assert.match(tokens[0] ?? '', /basement rig[\s\S]*wh_7K2M9QXA…[\s\S]*Live/);
      assert.ok((tokens[1] ?? '').includes(`spare ${MARKUP}`));
      assert.match(tokens[1] ?? '', /Not registered yet[\s\S]*Waiting for its agent/);

      const rentals = await page.locator('#hostRentals tr').allTextContents();
      assert.match(rentals[0] ?? '', /Running[\s\S]*\$0\.5500[\s\S]*\$0\.4125[\s\S]*75%[\s\S]*After it ends/);
      assert.match(rentals[1] ?? '', /\$1\.1200[\s\S]*\$0\.8400[\s\S]*From /);
      assert.match(await text(page, '#hostPayouts'), new RegExp(`Declined[\\s\\S]*asked twice ${literal(MARKUP)}`));

      assert.deepEqual(writes(tab), [], 'reading the Host tab changes nothing');
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('makes a wallet a host only once it has accepted the terms it was shown, by their version', async () => {
    const tab = await open(world({ host: null }), '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostJoin', { state: 'visible' });
      assert.equal(await page.isHidden('#hostMain'), true);
      assert.equal(await page.isDisabled('#joinGo'), true, 'the terms are unaccepted, so the button is off');
      assert.match(await text(page, '#joinAddr'), new RegExp(ADDRESS));
      // Nor does the button itself accept anything: switched on by mistake, it still sends
      // nothing until the box is ticked.
      await page.evaluate(`document.querySelector('#joinGo').disabled = false`);
      await page.click('#joinGo');
      await page.waitForTimeout(100);
      assert.deepEqual(writes(tab), [], 'nothing is accepted unread');

      await page.check('#joinAccept');
      await page.click('#joinGo');
      await page.waitForSelector('#hostMain', { state: 'visible' });
      assert.deepEqual(writes(tab).map((x) => [x.method, x.path, x.body]), [['POST', '/v1/host', { terms_version: HOST_TERMS_VERSION }]]);
      assert.equal(await page.isHidden('#hostJoin'), true);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('shows a new host token once, with a command that stores it readable by root alone', async () => {
    const tab = await open(world(), '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostMain', { state: 'visible' });
      await page.fill('#tokLabel', 'rig two');
      await page.click('#tokGo');
      await page.waitForSelector('#tokSecret code');
      assert.deepEqual(writes(tab).map((x) => [x.method, x.path, x.body]), [['POST', '/v1/host/tokens', { label: 'rig two' }]]);

      const [secret, store] = await page.locator('#tokSecret code').allTextContents();
      assert.equal(secret, SECRET);
      // Written where the agent reads it, mode 0600, from the terminal rather than an argument.
      assert.ok(store?.includes(`install -m 0600 /dev/null ${DEFAULT_TOKEN_PATH}`), store);
      assert.ok(store?.endsWith(`cat > ${DEFAULT_TOKEN_PATH}`), store);
      assert.ok(!(store ?? '').includes(SECRET), 'the command that stores the token does not carry it');
      // The list knows the token by its prefix and never by its secret.
      assert.ok(!(await text(page, '#hostTokens')).includes(SECRET));
      assert.match(await text(page, '#hostTokens'), /rig two[\s\S]*Waiting for its agent/);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('revokes a token only once the host has been told what it ends', async () => {
    const tab = await open(world(), '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostTokens [data-revoke]');
      const bound = `[data-revoke="${id('htk', 0)}"]`;

      await page.click(bound);
      await page.waitForSelector('#confirmDlg[open]');
      const said = await text(page, '#confirmBody');
      assert.ok(said.includes(`basement rig ${MARKUP}`), 'the machine is named, as text');
      assert.match(said, /goes offline at once, and its running rentals end now/);
      await page.click('#confirmDlg .dlg-f button[value="cancel"]');
      await page.waitForSelector('#confirmDlg', { state: 'hidden' });
      assert.deepEqual(writes(tab), [], 'a cancelled revoke sends nothing');

      await page.click(bound);
      await page.waitForSelector('#confirmDlg[open]');
      await page.click('#confirmGo');
      await page.waitForFunction(`document.querySelector('#hostTokens').textContent.includes('Revoked')`);
      assert.deepEqual(writes(tab).map((x) => [x.method, x.path]), [['DELETE', `/v1/host/tokens/${id('htk', 0)}`]]);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('takes a machine offline and back, as the host terms name it', async () => {
    const tab = await open(world(), '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostMachines [data-drain]');
      assert.equal(await text(page, '#hostMachines [data-drain]'), 'Take offline');
      await page.click('#hostMachines [data-drain]');
      await page.waitForSelector('#hostMachines [data-resume]');
      assert.match(await text(page, '#hostMachines .hm-t'), /Taking no new rentals/);
      await page.click('#hostMachines [data-resume]');
      await page.waitForSelector('#hostMachines [data-drain]');
      assert.deepEqual(writes(tab).map((x) => [x.method, x.path]), [
        ['POST', `/v1/host/machines/${id('hmc', 0)}/drain`],
        ['POST', `/v1/host/machines/${id('hmc', 0)}/resume`],
      ]);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('asks for a payout in micro-credits, then hands the host an email to the operator naming it', async () => {
    const tab = await open(world(), '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostMain', { state: 'visible' });
      assert.equal(await page.inputValue('#payAmt'), '32.2500', 'what is payable, offered');
      assert.equal(await page.isDisabled('#payGo'), false);

      await page.fill('#payAmt', '30.5');
      await page.click('#payGo');
      await page.waitForSelector('#payNote a[href^="mailto:"]');
      assert.deepEqual(writes(tab).map((x) => [x.method, x.path, x.body]), [
        ['POST', '/v1/host/payout-requests', { amount_uc: 30_500_000 }],
      ]);
      const mail = new URL((await page.getAttribute('#payNote a[href^="mailto:"]', 'href')) ?? '');
      assert.equal(mail.protocol, 'mailto:');
      assert.equal(mail.pathname, 'contact@watt.locker');
      assert.equal(mail.searchParams.get('subject'), `Payout request ${id('hpr', 9)}`);
      assert.match(mail.searchParams.get('body') ?? '', /\$30\.5000 in USDG/);

      // One request at a time: the button says why it is off, rather than refusing a click.
      await page.waitForFunction(`document.querySelector('#payGo').disabled`);
      assert.match(await text(page, '#payWhy'), new RegExp(`One request at a time: ${id('hpr', 9)} is waiting for the operator`));
      assert.match(await text(page, '#hostPayouts'), /Waiting for the operator[\s\S]*Email the operator/);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('says why a payout cannot be asked for while less than the minimum is payable', async () => {
    const w = world();
    w.earnings = { ...w.earnings, ...earningsSummary({ owed_uc: 14_000_000, maturing_uc: 9_000_000, payable_uc: 5_000_000 }) };
    const tab = await open(w, '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostMain', { state: 'visible' });
      assert.equal(await page.isDisabled('#payGo'), true);
      assert.match(await text(page, '#payWhy'), /Payouts start at \$20, and \$5\.0000 is payable now/);
      assert.match(await text(page, '#hsPaySub'), /Requests start at \$20/);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('writes an agent configuration the agent accepts, and leaves what the host has not filled in for it to refuse', async () => {
    const tab = await open(world(), '#host');
    try {
      const { page } = tab;
      await page.waitForSelector('#hostMain', { state: 'visible' });
      await page.fill('#tokLabel', 'máquina dos');
      await page.fill('#cfgIp', '45.10.20.31');
      await page.fill('#cfgUp', '800');
      const config = parseConfig((await page.locator('#cfgJson').textContent()) ?? '');
      assert.equal(config.apiUrl, origin, 'the agent talks to the API that served this page');
      assert.equal(config.publicIpv4, '45.10.20.31');
      assert.deepEqual([config.sshPortFirst, config.sshPortLast, config.uplinkMbps], [40_000, 40_099, 800]);
      assert.equal(config.label, 'mquina dos', 'printable ASCII, as the agent takes it');

      // A field left empty stays a placeholder, which the agent refuses by name.
      await page.fill('#cfgUp', '');
      const unfilled = (await page.locator('#cfgJson').textContent()) ?? '';
      assert.throws(
        () => parseConfig(unfilled),
        (error: unknown) => error instanceof ConfigError && /uplink_mbps/.test(error.message),
      );
      // And the install step puts the file where the agent reads it.
      assert.match(await text(page, '#installCmds'), new RegExp(`install -m 0644 agent\\.json ${literal(DEFAULT_CONFIG_PATH)}`));
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('fits a phone: the current tab in sight, and nothing sticking out of its card', async () => {
    const tab = await open(world(), '#host', { width: 390, height: 844 });
    try {
      const { page } = tab;
      await page.waitForSelector('#hostMachines .hm');
      assert.equal(
        await page.evaluate(`(() => {
          const nav = document.querySelector('.tabs').getBoundingClientRect();
          const tab = document.querySelector('.tabs [aria-current="page"]').getBoundingClientRect();
          return tab.left >= nav.left - 1 && tab.right <= nav.right + 1;
        })()`),
        true,
        'the Host tab is scrolled into the tab row',
      );
      assert.deepEqual(await page.evaluate(STICKING_OUT), []);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });
});

describe('community-hosted offers', { skip }, () => {
  test("are listed apart from the suppliers' and badged, for a type the community network offers", async () => {
    const tab = await open(world(), '#gpus');
    try {
      const { page } = tab;
      await page.waitForSelector('#communityCard', { state: 'visible' });
      const rows = await page.locator('#communityMachines li').allTextContents();
      assert.equal(rows.length, 1, 'only the type the community network has been seen offering');
      assert.match(rows[0] ?? '', /rtx 4090\s*Community hosted[\s\S]*3 free/);
      assert.match(await text(page, '#communityCard .comm-line'), /The host can see everything on it\./);
      assert.equal(await page.locator('#machines .badge.comm').count(), 0, "the suppliers' list carries no community badge");
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('are absent, with no choice in the rent dialog, while the community network has offered nothing', async () => {
    const w = world();
    w.catalog = w.catalog.map((m) => ({ ...m, community_available: false, community_available_count: 0, community_availability_observed_at: null }));
    const tab = await open(w, '#gpus');
    try {
      const { page } = tab;
      await page.waitForSelector('#machines [data-rent]');
      assert.equal(await page.isHidden('#communityCard'), true);
      await page.click('#machines [data-rent]');
      await page.waitForSelector('#rentDlg[open]');
      assert.equal(await page.isHidden('#rentWhere'), true);
      assert.equal(await page.isHidden('#communityNotice'), true);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('rent only with the notice acknowledged, and the request says community and the notice it showed', async () => {
    const tab = await open(world(), '#gpus');
    try {
      const { page } = tab;
      await page.click('#communityMachines [data-rent]');
      await page.waitForSelector('#rentDlg[open]');
      assert.match(await text(page, '#rentTitle'), /community hosted/);
      assert.equal(await page.isVisible('#communityNotice'), true);
      assert.equal(await page.isChecked('#rentCommunity'), true);
      assert.equal(await page.isHidden('#rentOpts'), true, 'no notebook on a community-hosted machine');
      assert.equal(await page.isDisabled('#rent'), true, 'not before the box is ticked');
      assert.match(await text(page, '#rentNote'), /tick the box/);
      // The notice makes the dialog taller than the screen; the rate above it must still
      // show, not shrink to its border as an overflow-hidden grid row does.
      const summary = await page.locator('#rentDlg .sum').boundingBox();
      assert.ok(summary !== null && summary.height > 30, `the rate and reserve collapsed to ${String(summary?.height)}px`);

      await page.check('#communityAck');
      assert.equal(await page.isDisabled('#rent'), false);
      await page.click('#rent');
      await page.waitForSelector('#rentDlg', { state: 'hidden' });
      assert.deepEqual(writes(tab).map((x) => [x.method, x.path, x.body]), [
        [
          'POST',
          '/v1/instances',
          {
            machine_class: 'rtx4090-24',
            ssh_key_ids: [id('key', 0)],
            notebook: false,
            hosting: 'community',
            community_notice_version: COMMUNITY_NOTICE_VERSION,
          },
        ],
      ]);
      await page.waitForSelector('#instances .badge.comm');
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test("leave a supplier rental's request exactly as it was: no hosting, no notice", async () => {
    const tab = await open(world(), '#gpus');
    try {
      const { page } = tab;
      await page.click('#machines [data-rent="rtx3090-24"]');
      await page.waitForSelector('#rentDlg[open]');
      assert.equal(await page.isHidden('#communityNotice'), true);
      await page.click('#rent');
      await page.waitForSelector('#rentDlg', { state: 'hidden' });
      const [sent] = writes(tab);
      assert.deepEqual(sent?.body, { machine_class: 'rtx3090-24', ssh_key_ids: [id('key', 0)], notebook: false });
      await clean(tab);
    } finally {
      await tab.close();
    }
  });

  test('are refused up front to a wallet holding promotional credit, which cannot pay for one', async () => {
    const w = world();
    w.balance = { ...w.balance, granted_uc: 1_000_000 };
    const tab = await open(w, '#gpus');
    try {
      const { page } = tab;
      await page.click('#communityMachines [data-rent]');
      await page.waitForSelector('#rentDlg[open]');
      await page.check('#communityAck');
      assert.equal(await page.isDisabled('#rent'), true);
      assert.match(await text(page, '#rentNote'), /\$1\.0000 of promotional credit, which cannot pay for a community-hosted machine/);
      assert.deepEqual(writes(tab), []);
      await clean(tab);
    } finally {
      await tab.close();
    }
  });
});
