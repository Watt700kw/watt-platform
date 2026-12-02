/**
 * The public surface of the safety module.
 *
 * Callers import from here rather than reaching into subdirectories, so that moving a
 * file inside `src/safety` does not change any caller. See `README.md` for what each
 * caller uses and `GATES.md` for the merge gates.
 */

export type {
  CategoryId,
  Clock,
  Decision,
  Gate,
  IncidentKind,
  LimitDimension,
  Modality,
  Severity,
  Tier,
} from './types.ts';
export { CATEGORY_TIER, SCORE_MAX, isAddress, normaliseAddress, systemClock } from './types.ts';

export type { Incident, IncidentDraft, IncidentStore } from './incidents.ts';
export {
  InMemoryIncidentStore,
  NullIncidentStore,
  digestIp,
  incidentId,
} from './incidents.ts';

/* Screening. Called by the output path. */
export type {
  PromptSubject,
  ProviderVerdict,
  ResultSubject,
  ScreeningProvider,
  ScreeningSubject,
} from './screening/types.ts';
export type {
  CategoryHit,
  ScreenerConfig,
  Screener,
  ScreeningOutcome,
  SubjectContext,
} from './screening/pipeline.ts';
export { SCREENER_DEFAULTS, createScreener } from './screening/pipeline.ts';
export {
  ScriptedScreeningProvider,
  StubScreeningProvider,
  scoreText,
} from './screening/stub-provider.ts';
export type { ScriptStep } from './screening/stub-provider.ts';
export {
  DEFAULT_THRESHOLDS,
  MODALITY_OVERRIDES,
  THRESHOLD_VERSION,
  thresholdFor,
} from './screening/thresholds.ts';
export type { Threshold } from './screening/thresholds.ts';

/* Rate limiting. Called by the API middleware and the output path. */
export type { Limit, LimitTable, RouteClass } from './ratelimit/limits.ts';
export { DEFAULT_LIMITS } from './ratelimit/limits.ts';
export type {
  Gcra,
  LimitDecision,
  LimitStore,
  LimiterConfig,
  RateLimitedDetails,
  Subject,
} from './ratelimit/limiter.ts';
export {
  InMemoryLimitStore,
  LIMITER_DEFAULTS,
  Limiter,
  gcraFor,
} from './ratelimit/limiter.ts';

/* Sanctions. Called by payments. */
export type {
  SanctionsAction,
  SanctionsFinding,
  SanctionsOutcome,
  SanctionsProvider,
  SanctionsStatus,
} from './sanctions/types.ts';
export { decide } from './sanctions/types.ts';
export type { SettleRefusal, SettleSuccess } from './sanctions/screener.ts';
export type { WalletSanctionsStore } from './sanctions/screener.ts';
export {
  InMemoryWalletSanctionsStore,
  SANCTIONS_DEFAULTS,
  SanctionsScreener,
  screenThenSettle,
} from './sanctions/screener.ts';
export { DenylistProvider, ScriptedSanctionsProvider } from './sanctions/stub-provider.ts';

/* Rented-machine abuse. Compute implements the telemetry; the detector consumes it. */
export type {
  InstanceKiller,
  InstanceSample,
  TelemetrySource,
} from './abuse/telemetry.ts';
export { NoTelemetry, idleSample } from './abuse/telemetry.ts';
export type {
  AbuseAction,
  AbuseVerdict,
  Detector,
  DetectorConfig,
  Signal,
  SignalFamily,
  SignalId,
} from './abuse/detector.ts';
export { DETECTOR_DEFAULTS, SIGNAL_FAMILY, createDetector } from './abuse/detector.ts';

/* The open-endpoint probe. Run in CI against the output server and the agent layer. */
export type { OpenEndpointReport, PaidProbe, VerifyOptions } from './verify/open-endpoint.ts';
export {
  CREATE_OUTPUT_PROBE,
  formatReport,
  verifyPaidEndpointsAreGated,
} from './verify/open-endpoint.ts';
