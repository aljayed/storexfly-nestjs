import type { SessionTransferClaims } from '../../modules/auth/interfaces/jwt-payload.interface';
import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const loginCodes = pgTable(
  'login_codes',
  {
    scope: text('scope').notNull(),
    email: text('email').notNull(),
    digest: text('digest'),
    linkDigest: text('link_digest'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    sends: integer('sends').notNull(),
    attempts: integer('attempts').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.email] }),
    index('login_codes_window_idx').on(table.windowStart),
  ],
);

export const loginSessions = pgTable('login_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind').$type<'seller' | 'admin' | 'platform'>().notNull(),
  subject: uuid('subject').notNull(),
});

export const loginTransfers = pgTable(
  'login_transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claims: jsonb('claims').$type<SessionTransferClaims>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('login_transfers_expiry_idx').on(table.expiresAt)],
);
