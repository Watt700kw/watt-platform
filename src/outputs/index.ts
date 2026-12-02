/**
 * Outputs: image, clip, voice.
 *
 * One line of text in, one output back. The price is known and shown before the work
 * starts, and a failed output is free. Both are enforced in the ledger, not in the
 * interface.
 *
 * | You want | Call |
 * |---|---|
 * | the five routes on the API server | `buildOutputRoutes(ctx)` |
 * | `POST /v1/outputs` on its own | `createOutputHandler(ctx)` |
 * | the 24-hour deletion sweep | `sweepExpiredOutputs(pool, store, { nowIso })` |
 * | the x402 seam | `X402Port`, and `settlementX402Port` to build one over the payments module |
 *
 * There is exactly one implementation of output creation. `GATES.md` G-22 asks for
 * that: "a second code path to the same capability is a second place to forget to
 * screen." The MCP layer is an HTTP client of `POST /v1/outputs`, so it reaches this
 * handler like any other caller.
 *
 * `testing/` is test support and is not exported from here.
 */

export { RETENTION_HOURS, GENERATION_TIMEOUT_MS, type OutputsContext } from './context.ts';
export { OUTPUT_RESOURCE, PAYMENT_HEADER, SCOPE_PARAM, createOutputHandler } from './create.ts';
export { buildOutputRoutes } from './routes.ts';
export { listModelsView, listOutputs, readOutput, readOutputFile } from './read.ts';
export { sweepExpiredOutputs, isHeld, type SweepReport } from './sweep.ts';
export { outputView, type OutputView } from './views.ts';
export {
  MemoryObjectStore,
  MemoryQuarantineStore,
  NullQuarantineStore,
  promptDigest,
  storageKeyFor,
} from './store.ts';
export {
  assertParams,
  validateParams,
  UnsupportedParamsKeyword,
  type ParamProblem,
} from './params.ts';
export {
  asWattError,
  throughX402,
  type OutputQuote,
  type X402Port,
  type X402Settlement,
} from './x402.ts';
export { settlementX402Port } from './x402-settlement.ts';
export {
  ProviderUnreachable,
  systemOutputsClock,
  type GeneratedArtefact,
  type GenerationRequest,
  type GenerationResult,
  type ModelProvider,
  type ObjectStore,
  type OutputKind,
  type OutputState,
  type OutputsClock,
  type QuarantineStore,
  type ScreeningState,
} from './ports.ts';
export {
  clampOutputLimit,
  listOutputsFor,
  outputFor,
  rowToOutput,
  type OutputRecord,
} from './db.ts';
