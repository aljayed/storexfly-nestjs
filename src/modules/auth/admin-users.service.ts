import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.constants';
import type { DbExecutor, DrizzleDB } from '../../database/drizzle.types';
import {
  adminUsers,
  type AdminUserRow,
  type NewAdminUserRow,
} from '../../database/schema';

/** Data-access for admin-console staff accounts (`admin_users`). */
@Injectable()
export class AdminUsersService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async findById(id: string): Promise<AdminUserRow | undefined> {
    return this.db.query.adminUsers.findFirst({
      where: eq(adminUsers.id, id),
    });
  }

  async findByEmail(
    email: string,
    db: DbExecutor = this.db,
  ): Promise<AdminUserRow | undefined> {
    return db.query.adminUsers.findFirst({
      where: eq(adminUsers.email, email.toLowerCase()),
    });
  }

  async createIfAbsent(
    data: NewAdminUserRow,
    db: DbExecutor = this.db,
  ): Promise<AdminUserRow | undefined> {
    const [row] = await db
      .insert(adminUsers)
      .values({ ...data, email: data.email.toLowerCase() })
      .onConflictDoNothing({ target: adminUsers.email })
      .returning();
    return row;
  }

  async ensureOwner(
    data: Pick<NewAdminUserRow, 'name' | 'email' | 'shopId'>,
  ): Promise<AdminUserRow> {
    const email = data.email.trim().toLowerCase();
    const existing = await this.findByEmail(email);
    if (existing) return existing;
    const row = await this.createIfAbsent({ ...data, email, role: 'owner' });
    return row ?? (await this.findByEmail(email))!;
  }

  async markLogin(id: string): Promise<void> {
    await this.db
      .update(adminUsers)
      .set({ lastLoginAt: new Date() })
      .where(eq(adminUsers.id, id));
  }
}
