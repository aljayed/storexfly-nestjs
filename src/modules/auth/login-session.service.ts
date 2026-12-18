import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import { loginSessions } from '../../database/schema';

type SessionKind = typeof loginSessions.$inferSelect.kind;

@Injectable()
export class LoginSessionService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async create(kind: SessionKind, subject: string) {
    const [session] = await this.db
      .insert(loginSessions)
      .values({ kind, subject })
      .returning({ id: loginSessions.id });
    return session.id;
  }

  async assertActive(
    id: string | undefined,
    kind: SessionKind,
    subject: string,
  ) {
    if (!id) return; // Pre-rollout JWTs keep their original expiry.
    const [session] = await this.db
      .select({ id: loginSessions.id })
      .from(loginSessions)
      .where(
        and(
          eq(loginSessions.id, id),
          eq(loginSessions.kind, kind),
          eq(loginSessions.subject, subject),
        ),
      );
    if (!session) throw new UnauthorizedException('Session ended');
  }

  async revoke(id: string | undefined) {
    if (id) await this.db.delete(loginSessions).where(eq(loginSessions.id, id));
    return { ok: true };
  }
}
