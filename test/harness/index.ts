/**
 * The WATT test harness.
 *
 * Import from here. Nothing in it touches a network, a credential or real money, so
 * every module can be tested in isolation.
 *
 *   import { testClock, FakeComputeProvider, ChainStub, EventBus, catalog } from '#harness/index';
 *
 * What is here:
 *
 *   money.ts      the truncation rules from spec/ledger.md, as executable spec
 *   jsonschema.ts a JSON Schema validator scoped to what the contract uses
 *   contract.ts   spec/openapi.yaml loaded as data, with path matching
 *   mock.ts       a contract mock server, for building a client without the real API
 *   conformance.ts point it at a server; it reports where it and the contract disagree
 *   merkle.ts     the receipt leaf hash and hourly tree from spec/data-model.md §7
 *   receipt.ts    the receipt line's `what` string, which is inside that hash
 *   provider.ts   a fake compute provider and model provider, with scripted failures
 *   chain.ts      a local chain: EIP-3009, confirmations, reorgs, seal writes
 *   events.ts     the bus and envelope from spec/events.md, with a recorder
 *   catalog.ts    the seed catalog, carrying the figures published on the landing page
 *   clock.ts      a clock you control, because money code never reads the wall clock
 *   ids.ts        prefixed ULIDs, deterministic by default
 */

export * from './money.ts';
export * from './jsonschema.ts';
export * from './contract.ts';
export * from './mock.ts';
export * from './conformance.ts';
export * from './merkle.ts';
export * from './receipt.ts';
export * from './provider.ts';
export * from './chain.ts';
export * from './events.ts';
export * from './catalog.ts';
export * from './clock.ts';
export * from './ids.ts';
