/**
 * The two incidents this module opens: `host_anomaly` (a token used by two agents at once)
 * and `payment_anomaly` (a grant reaching a community rental, a transfer appearing after
 * its payout was withdrawn). Written in the caller's transaction, beside the change that
 * caused them, so neither can exist without the other.
 */

import type { Queryable } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';

export async function openIncident(
  tx: Queryable,
  incident: {
    readonly kind: 'host_anomaly' | 'payment_anomaly';
    readonly severity: 'low' | 'medium' | 'high' | 'critical';
    readonly walletId: string | null;
    readonly refType: string;
    readonly refId: string;
    readonly detail: Record<string, unknown>;
    readonly openedAt: string;
  },
): Promise<string> {
  const id = newId('incident');
  await tx.query(
    `INSERT INTO incidents (id, kind, wallet_id, ref_type, ref_id, severity, state, detail, opened_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8)`,
    [
      id,
      incident.kind,
      incident.walletId,
      incident.refType,
      incident.refId,
      incident.severity,
      JSON.stringify(incident.detail),
      incident.openedAt,
    ],
  );
  return id;
}
