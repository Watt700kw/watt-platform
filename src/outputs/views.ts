/**
 * The wire shapes, from `openapi.yaml`'s `Output` and `OutputList`.
 *
 * Built field by field rather than spread from the row. The `outputs` row carries
 * `prompt`, `prompt_digest`, `screening_detail`, `storage_key` and `x402_payment_id`,
 * none of which belongs to a caller, and a spread with deletes would expose any column
 * added later.
 *
 * `file_url` is present only when the state is `ready`. `spec/errors.md` §8 gives
 * `output_expired` the receipt id so that an expired output can still be explained
 * without a link that no longer resolves.
 */

import { OUTPUT_RESOURCE } from './create.ts';
import type { OutputRecord } from './db.ts';
import type { ModelRecord } from '../models/index.ts';

export type OutputView = {
  id: string;
  model: string;
  kind: string;
  state: string;
  unit_count: number;
  quoted_uc: number;
  charged_uc: number;
  refunded_uc: number;
  failure_code: string | null;
  file_url: string | null;
  content_type: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  receipt_id: string | null;
  created_at: string;
  completed_at: string | null;
  expires_at: string;
};

/**
 * One output.
 *
 * `model` is the **slug**, which is why this takes the model record: the row holds
 * `model_id`, and `openapi.yaml`'s `Output.model` is the slug a client passed in.
 * Serving the id would hand a caller an identifier they cannot use for anything.
 */
export function outputView(output: OutputRecord, model: Pick<ModelRecord, 'slug'>): OutputView {
  return {
    id: output.id,
    model: model.slug,
    kind: output.kind,
    state: output.state,
    unit_count: output.unitCount,
    quoted_uc: output.quotedUc,
    /* `charged_uc` is gross.
     *
     * `openapi.yaml`'s `Output`: "If the work fails or is screened out, `refunded_uc`
     * equals `charged_uc`". The conformance suite checks that equality as the promise
     * that a failed output leaves the user whole, so a net figure here (`charged 0,
     * refunded 3000`) would fail it.
     *
     * The same field name in the `output_blocked` details of `spec/errors.md` §8 is
     * net: it prints `"charged_uc": 0, "refunded_uc": 3000` for the event this object
     * describes as `3000` and `3000`. Both are implemented as written. */
    charged_uc: output.chargedUc,
    refunded_uc: output.refundedUc,
    failure_code: output.failureCode,
    file_url: output.state === 'ready' ? `${OUTPUT_RESOURCE}/${output.id}/file` : null,
    content_type: output.state === 'ready' ? output.contentType : null,
    bytes: output.bytes,
    width: output.width,
    height: output.height,
    duration_ms: output.durationMs,
    receipt_id: output.receiptId,
    created_at: output.createdAt,
    completed_at: output.completedAt,
    expires_at: output.expiresAt,
  };
}
