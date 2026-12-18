import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import { shops, type UserRow } from '../../database/schema';
import type { SessionScope } from '../../common/types/principal';

/**
 * Decides how much a freshly-minted account session may do.
 *
 * Buyer and seller share one `users` row, so the boundary is drawn at proof of
 * identity. Legacy accounts with unverified contact details may have a
 * storefront session. A verified contact or shop ownership earns full scope.
 *
 * The scope is recomputed on every mint, so proving a contact detail and
 * refreshing the session (POST /auth/session/refresh) is all an upgrade takes.
 */
@Injectable()
export class SessionScopeService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async resolve(user: UserRow): Promise<SessionScope> {
    if (user.emailVerified || user.phoneVerified) {
      return 'account';
    }
    const owned = await this.db.query.shops.findFirst({
      where: eq(shops.ownerId, user.id),
      columns: { id: true },
    });
    return owned ? 'account' : 'storefront';
  }
}
