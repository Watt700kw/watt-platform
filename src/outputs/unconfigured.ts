/**
 * The provider a deployment has when none is configured.
 *
 * `POST /v1/outputs` is in the frozen contract, so the route is always mounted. When no
 * real model provider is wired, the operation answers `dependency_unavailable`: 503 in
 * `spec/errors.md` §8, with ledger effect `none`. Nothing is charged because nothing is
 * attempted.
 *
 * Leaving the route unmounted instead would answer 404, which reads as "no such
 * endpoint" when the endpoint exists and only its dependency is missing. A 503 that
 * names the missing piece is something an integrator can act on.
 *
 * This file is removed when a real provider adapter is wired.
 */

import { ProviderUnreachable, type GenerationRequest, type GenerationResult, type ModelProvider } from './ports.ts';

export const UNCONFIGURED_PROVIDER_SLUG = 'unconfigured';

export function unconfiguredProvider(): ModelProvider {
  return {
    slug: UNCONFIGURED_PROVIDER_SLUG,
    generate: (_request: GenerationRequest, _signal: AbortSignal): Promise<GenerationResult> => {
      throw new ProviderUnreachable(
        UNCONFIGURED_PROVIDER_SLUG,
        'No model provider is configured for this deployment. Outputs cannot be generated ' +
          'until one is wired; nothing was charged.',
      );
    },
  };
}
