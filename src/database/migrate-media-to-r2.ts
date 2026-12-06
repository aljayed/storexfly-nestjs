import 'dotenv/config';
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import postgres from 'postgres';
import {
  VARIANT_SOURCE_MIMES,
  renderVariants,
  variantKey,
} from '../modules/storage/media-variants';
import {
  IMMUTABLE_PRIVATE,
  IMMUTABLE_PUBLIC,
  PRIVATE_MEDIA_PREFIX,
  createR2Client,
  isNotFound,
} from '../modules/storage/r2';

/**
 * One-off move of uploaded media from the old Contabo bucket to Cloudflare R2.
 *
 *   node dist/src/database/migrate-media-to-r2.js copy
 *       Copy every object from Contabo (S3_* env) into R2 (R2_* env): chat
 *       attachments into the private bucket, everything else into the public
 *       one with its thumbnails rendered. Skips what is already there, so it
 *       is safe to run again and again: run it once ahead of time, then once
 *       more right after deploying to pick up the last uploads.
 *
 *   node dist/src/database/migrate-media-to-r2.js verify
 *       Find every media reference in the database and check the object (and
 *       its thumbnail) exists in R2. Exits non-zero if anything is missing.
 *
 *   node dist/src/database/migrate-media-to-r2.js rewrite [--apply]
 *       Point stored URLs at the CDN: `/api/media/<key>` (and absolute
 *       `<PUBLIC_WEB_URL>/api/media/<key>`) become `<MEDIA_PUBLIC_URL>/<key>`
 *       in every text, json and text[] column. Dry run unless --apply.
 *
 *   node dist/src/database/migrate-media-to-r2.js rewrite --revert [--apply]
 *       The reverse, for rolling back to the proxy URLs.
 *
 * Old /api/media/... links keep working after the rewrite either way: the API
 * proxy now reads the same keys from R2.
 */

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} is not set - aborting.`);
    process.exit(1);
  }
  return v;
};

const r2Endpoint =
  process.env.R2_ENDPOINT ||
  `https://${env('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`;

const CONCURRENCY = 8;

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  mp4: 'video/mp4',
  pdf: 'application/pdf',
};

function r2(): S3Client {
  return createR2Client({
    endpoint: r2Endpoint,
    accessKeyId: env('R2_ACCESS_KEY_ID'),
    secretAccessKey: env('R2_SECRET_ACCESS_KEY'),
  });
}

const bucketFor = (key: string): string =>
  key.startsWith(PRIVATE_MEDIA_PREFIX)
    ? env('R2_PRIVATE_BUCKET')
    : env('R2_PUBLIC_BUCKET');

const mimeOf = (key: string, given?: string): string => {
  if (
    given &&
    given !== 'application/octet-stream' &&
    given !== 'binary/octet-stream'
  ) {
    return given;
  }
  return (
    EXT_MIME[key.split('.').pop()?.toLowerCase() ?? ''] ??
    'application/octet-stream'
  );
};

async function exists(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

/** Run `fn` over `items`, `CONCURRENCY` at a time. */
async function pool<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

// ── copy ────────────────────────────────────────────────────────────────

async function copy(): Promise<void> {
  const source = new S3Client({
    endpoint: env('S3_ENDPOINT'),
    region: process.env.S3_REGION ?? 'eu2',
    credentials: {
      accessKeyId: env('S3_ACCESS_KEY'),
      secretAccessKey: env('S3_SECRET_KEY'),
    },
    forcePathStyle: true, // Contabo/Ceph uses path-style addressing.
  });
  const sourceBucket = env('S3_BUCKET');
  const dest = r2();

  let copied = 0;
  let skipped = 0;
  let failed = 0;
  let bytes = 0;
  let token: string | undefined;
  do {
    // Listing is fine here: this is a one-off tool, not request-path code.
    const page = await source.send(
      new ListObjectsV2Command({
        Bucket: sourceBucket,
        ContinuationToken: token,
      }),
    );
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
    const keys = (page.Contents ?? [])
      .map((o) => o.Key!)
      .filter((k) => k && !k.endsWith('/'));

    await pool(keys, async (key) => {
      const bucket = bucketFor(key);
      try {
        // Variants are written before the original, so an original that is
        // already in R2 means its thumbnails are too.
        if (await exists(dest, bucket, key)) {
          skipped++;
          return;
        }
        const obj = await source.send(
          new GetObjectCommand({ Bucket: sourceBucket, Key: key }),
        );
        const body = Buffer.from(await obj.Body!.transformToByteArray());
        const mime = mimeOf(key, obj.ContentType);
        const isPrivate = key.startsWith(PRIVATE_MEDIA_PREFIX);

        if (!isPrivate && VARIANT_SOURCE_MIMES.has(mime)) {
          try {
            for (const v of await renderVariants(body)) {
              await dest.send(
                new PutObjectCommand({
                  Bucket: bucket,
                  Key: variantKey(key, v.width),
                  Body: v.body,
                  ContentType: 'image/webp',
                  CacheControl: IMMUTABLE_PUBLIC,
                }),
              );
            }
          } catch (err) {
            // A file sharp cannot read is still copied, but its thumbnails
            // will 404 in the UI - `verify` lists these.
            console.warn(`  no thumbnails for ${key}: ${String(err)}`);
          }
        }
        await dest.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: mime,
            CacheControl: isPrivate ? IMMUTABLE_PRIVATE : IMMUTABLE_PUBLIC,
          }),
        );
        copied++;
        bytes += body.length;
      } catch (err) {
        failed++;
        console.error(`  FAILED ${key}: ${String(err)}`);
      }
    });
    console.log(
      `… copied ${copied}, already there ${skipped}, failed ${failed} (${(bytes / 1048576).toFixed(1)} MiB)`,
    );
  } while (token);

  console.log(
    `Copy done. Copied ${copied}, already there ${skipped}, failed ${failed}.`,
  );
  if (failed) {
    console.error('Some objects failed - run `copy` again; it resumes.');
    process.exit(1);
  }
}

// ── database helpers ────────────────────────────────────────────────────

type Column = { schema: string; table: string; column: string; type: string };

/** Every text-ish column in the app's tables (not Postgres' or drizzle's own). */
async function stringColumns(
  sql: postgres.Sql | postgres.TransactionSql,
): Promise<Column[]> {
  return sql<Column[]>`
    SELECT n.nspname AS schema, c.relname AS table, a.attname AS column,
           format_type(a.atttypid, a.atttypmod) AS type
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND a.attnum > 0 AND NOT a.attisdropped
      AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'drizzle')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND a.atttypid IN ('text'::regtype, 'varchar'::regtype, 'json'::regtype,
                         'jsonb'::regtype, 'text[]'::regtype, 'varchar[]'::regtype)
    ORDER BY 1, 2, 3`;
}

/** Escape a literal for a Postgres regular expression. */
const reEscape = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function publicUrl(): string {
  return env('MEDIA_PUBLIC_URL').replace(/\/+$/, '');
}

/**
 * Patterns matching a stored link to one of our media objects through the old
 * proxy: absolute on our own web origin, or the bare relative path. The bare
 * form must not follow a host name, so another site's /api/media/ is left
 * alone.
 */
function legacyPatterns(): string[] {
  const out: string[] = [];
  const web = process.env.PUBLIC_WEB_URL;
  if (web) {
    const host = new URL(web).host.replace(/^www\./, '');
    out.push(`https?://(?:www\\.)?${reEscape(host)}/api/media/`);
  }
  out.push(`(?<![A-Za-z0-9._~:/-])/api/media/`);
  return out;
}

// ── verify ──────────────────────────────────────────────────────────────

async function verify(): Promise<void> {
  const sql = postgres(env('DATABASE_URL'), { max: 1 });
  const s3 = r2();
  const base = publicUrl();
  const keyChars = '[A-Za-z0-9_./-]+';
  const patterns = [
    `(?:${legacyPatterns().join('|')})(${keyChars})`,
    `${reEscape(base)}/(${keyChars})`,
    `"key": *"(${reEscape(PRIVATE_MEDIA_PREFIX)}[^"]+)"`,
  ];

  const keys = new Set<string>();
  for (const col of await stringColumns(sql)) {
    for (const pattern of patterns) {
      const rows = await sql<{ key: string }[]>`
        SELECT DISTINCT (regexp_matches(${sql(col.column)}::text, ${pattern}, 'g'))[1] AS key
        FROM ${sql(col.schema)}.${sql(col.table)}
        WHERE ${sql(col.column)}::text ~ ${pattern}`;
      for (const r of rows) if (r.key && !r.key.includes('..')) keys.add(r.key);
    }
  }
  console.log(
    `Found ${keys.size} distinct media key(s) referenced in the database.`,
  );

  const missing: string[] = [];
  const noThumbs: string[] = [];
  await pool([...keys], async (key) => {
    const bucket = bucketFor(key);
    if (!(await exists(s3, bucket, key))) {
      missing.push(key);
      return;
    }
    const ext = key.split('.').pop()?.toLowerCase() ?? '';
    const raster = VARIANT_SOURCE_MIMES.has(EXT_MIME[ext] ?? '');
    if (
      bucket === env('R2_PUBLIC_BUCKET') &&
      raster &&
      !(await exists(s3, bucket, variantKey(key, 240)))
    ) {
      noThumbs.push(key);
    }
  });
  await sql.end({ timeout: 5 });

  for (const k of missing) console.error(`  MISSING      ${k}`);
  for (const k of noThumbs) console.error(`  NO THUMBNAIL ${k}`);
  console.log(
    `Verify done. ${keys.size - missing.length}/${keys.size} present, ${noThumbs.length} without thumbnails.`,
  );
  if (missing.length || noThumbs.length) process.exit(1);
}

// ── rewrite ─────────────────────────────────────────────────────────────

async function rewrite(apply: boolean, revert: boolean): Promise<void> {
  const sql = postgres(env('DATABASE_URL'), { max: 1 });
  const base = publicUrl();
  // Forward: every legacy form -> CDN. Revert: CDN -> the relative proxy path.
  const passes: [string, string][] = revert
    ? [[`${reEscape(base)}/`, '/api/media/']]
    : legacyPatterns().map((p) => [p, `${base}/`]);

  console.log(
    apply ? 'Rewriting media URLs…' : 'DRY RUN (add --apply to write):',
  );
  let total = 0;
  await sql.begin(async (tx) => {
    for (const col of await stringColumns(tx)) {
      for (const [pattern, replacement] of passes) {
        const where = tx`${tx(col.column)}::text ~ ${pattern}`;
        const [{ n }] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM ${tx(col.schema)}.${tx(col.table)} WHERE ${where}`;
        if (!n) continue;
        total += n;
        console.log(`  ${col.table}.${col.column} (${col.type}): ${n} row(s)`);
        if (apply) {
          // Rewrite as text, then cast back, so jsonb and text[] keep their type.
          await tx`
            UPDATE ${tx(col.schema)}.${tx(col.table)}
            SET ${tx(col.column)} = regexp_replace(${tx(col.column)}::text, ${pattern}, ${replacement}, 'g')::${tx.unsafe(col.type)}
            WHERE ${where}`;
        }
      }
    }
  });
  await sql.end({ timeout: 5 });
  console.log(`${apply ? 'Rewrote' : 'Would rewrite'} ${total} row(s).`);
}

// ── main ────────────────────────────────────────────────────────────────

const [command, ...flags] = process.argv.slice(2);
const run =
  command === 'copy'
    ? copy()
    : command === 'verify'
      ? verify()
      : command === 'rewrite'
        ? rewrite(flags.includes('--apply'), flags.includes('--revert'))
        : Promise.reject(
            new Error(
              'usage: migrate-media-to-r2 <copy | verify | rewrite [--revert] [--apply]>',
            ),
          );

run.catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
