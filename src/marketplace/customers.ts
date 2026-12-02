/**
 * The checks a community-hosted rental passes before anything is held
 * (`docs/marketplace.md` D-10, D-15, D-21), handed to `createInstance` as its
 * `communityGate`.
 *
 *   - Invite-only (D-21). In phase 1 a customer must be on the allowlist.
 *   - No promotional credit (D-15). A wallet holding granted credit is refused, so free
 *     credit can never become a host's withdrawable earnings: otherwise a free wallet and
 *     a host under the same control would turn grants into cash. The meter enforces it
 *     again per charge.
 *   - The notice, acknowledged once (D-10). A wallet's first community rental names the
 *     version of the notice it acknowledged; it is recorded, and later rentals need not.
 */

import { errors } from '../api/errors.ts';
import { balanceOf } from '../ledger/read.ts';
import { str } from '../ledger/rows.ts';
import { COMMUNITY_NOTICE_VERSION } from './constants.ts';
import type { MarketplaceContext } from './context.ts';
import { isInvited } from './hosts.ts';

export type CommunityGate = (args: {
  readonly walletId: string;
  readonly noticeVersion: string | null;
  readonly nowIso: string;
}) => Promise<void>;

export function communityGate(ctx: MarketplaceContext): CommunityGate {
  return async ({ walletId, noticeVersion, nowIso }) => {
    if (ctx.admission.customers === 'allowlist') {
      const wallet = await ctx.pool.one('SELECT address FROM wallets WHERE id = $1', [walletId]);
      if (wallet === null || !(await isInvited(ctx.pool, 'customer', str(wallet, 'address')))) {
        throw errors.community_invite_required('Community-hosted machines are invite-only for now.', {
          details: { role: 'customer' },
        });
      }
    }

    const balance = await balanceOf(ctx.pool, walletId);
    if (balance.grantedUc > 0) {
      throw errors.promotional_credit_not_accepted(
        'Promotional credit cannot pay for a community-hosted machine. Nothing was charged.',
        { details: { granted_uc: balance.grantedUc } },
      );
    }

    const acknowledged = await ctx.pool.one('SELECT notice_version FROM community_acknowledgements WHERE wallet_id = $1', [
      walletId,
    ]);
    if (acknowledged === null) {
      if (noticeVersion !== COMMUNITY_NOTICE_VERSION) {
        throw errors.community_notice_required(
          'Read the community-hosted notice and acknowledge it before your first community-hosted rental.',
          { details: { notice_version: COMMUNITY_NOTICE_VERSION } },
        );
      }
      await ctx.pool.query(
        `INSERT INTO community_acknowledgements (wallet_id, notice_version, acknowledged_at)
         VALUES ($1, $2, $3) ON CONFLICT (wallet_id) DO NOTHING`,
        [walletId, noticeVersion, nowIso],
      );
    }
  };
}
