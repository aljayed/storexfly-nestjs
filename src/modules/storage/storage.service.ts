import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import type { Readable } from 'stream';
import {
  IMMUTABLE_PRIVATE,
  IMMUTABLE_PUBLIC,
  LEGACY_MEDIA_PREFIX,
  PRIVATE_MEDIA_PREFIX,
  createR2Client,
  isNotFound,
} from './r2';
import {
  VARIANT_SOURCE_MIMES,
  renderVariants,
  variantKey,
} from './media-variants';

export { LEGACY_MEDIA_PREFIX, PRIVATE_MEDIA_PREFIX };

interface StorageCfg {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBucket: string;
  privateBucket: string;
  publicUrl: string;
  enabled: boolean;
}

/** Parsed `data:` URL. */
interface DataUrl {
  mime: string;
  buffer: Buffer;
}

const DATA_URL_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.+)$/is;

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'application/pdf': 'pdf',
};

const MIME_BY_EXT: Record<string, string> = Object.fromEntries(
  Object.entries(EXT_BY_MIME).map(([mime, ext]) => [ext, mime]),
);

/**
 * Cloudflare R2 storage for user-uploaded media (product photos, shop banners,
 * review images, brand logos) and private chat attachments.
 *
 * Public media: images arrive from the client as base64 `data:` URLs (already
 * re-encoded and size-capped in the browser). {@link absorb} stores each one
 * once under a content-hash key in the public bucket, along with pre-rendered
 * WebP thumbnails (see media-variants.ts), and returns its absolute URL on the
 * R2 custom domain (`MEDIA_PUBLIC_URL`). Browsers then fetch straight from
 * Cloudflare's edge: no bytes pass through this server, egress is free, and the
 * immutable Cache-Control means repeat reads never reach R2 at all.
 * Content-hash keys de-duplicate identical uploads, and a key is never
 * overwritten, so a cached copy can never be stale.
 *
 * Uploads still go through the API rather than presigned PUTs on purpose: the
 * files are small (the browser caps them), and passing through here is what
 * lets the server check them, hash them and render the thumbnails.
 *
 * Private media (chat attachments) goes to a second bucket with no public
 * access, read back only by routes that check who is asking.
 *
 * When R2 is not configured the service stays in passthrough mode: `absorb`
 * returns the original value unchanged, so the app still works with inline
 * data URLs (local development).
 */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private client: S3Client | null = null;
  private cfg!: StorageCfg;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    this.cfg = this.config.getOrThrow<StorageCfg>('storage');
    if (!this.cfg.enabled) {
      this.logger.warn(
        'R2 storage not configured - media stays as inline data URLs.',
      );
      return;
    }
    this.client = createR2Client(this.cfg);
    this.logger.log(
      `R2 storage ready (public ${this.cfg.publicBucket} at ${this.cfg.publicUrl}, private ${this.cfg.privateBucket}).`,
    );
  }

  get enabled(): boolean {
    return Boolean(this.client);
  }

  /** Base URL public media is served from, without a trailing slash. */
  get publicUrl(): string {
    return this.cfg?.publicUrl ?? '';
  }

  /**
   * The object key behind one of our media URLs - current CDN form or the
   * legacy `/api/media/...` path - or null for anything else.
   */
  keyFromUrl(url: string | null | undefined): string | null {
    if (!url) return null;
    const path = url.split(/[?#]/)[0];
    for (const base of [this.publicUrl, LEGACY_MEDIA_PREFIX]) {
      if (base && path.startsWith(`${base}/`)) {
        return path.slice(base.length + 1) || null;
      }
    }
    return null;
  }

  /**
   * If `value` is a base64 `data:` URL, upload it and return its public URL
   * to store in its place. A legacy `/api/media/...` path is upgraded to the
   * CDN form. Any other string (already a URL, a YouTube link, empty) is
   * returned unchanged, so this is safe to run over every write.
   */
  async absorb(
    value: string | null | undefined,
    folder: string,
  ): Promise<string | null | undefined> {
    if (!value) return value;
    if (!this.client) return value; // passthrough when storage is off
    if (value.startsWith(`${LEGACY_MEDIA_PREFIX}/`)) {
      return `${this.cfg.publicUrl}/${value.slice(LEGACY_MEDIA_PREFIX.length + 1)}`;
    }
    const parsed = parseDataUrl(value);
    if (!parsed) return value; // not a data URL - leave as-is
    return this.upload(parsed, folder);
  }

  /** {@link absorb} for an array of values (product/shop image lists). */
  async absorbMany(
    values: string[] | null | undefined,
    folder: string,
  ): Promise<string[] | null | undefined> {
    if (!values) return values;
    return Promise.all(values.map((v) => this.absorb(v, folder))) as Promise<
      string[]
    >;
  }

  /**
   * Fetch an object's bytes. Keys under {@link PRIVATE_MEDIA_PREFIX} are read
   * from the private bucket, everything else from the public one.
   */
  async getObject(
    key: string,
  ): Promise<{ body: Readable; contentType: string } | null> {
    if (!this.client) return null;
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucketFor(key), Key: key }),
      );
      const ext = key.split('.').pop() ?? '';
      return {
        body: out.Body as Readable,
        contentType:
          out.ContentType ?? MIME_BY_EXT[ext] ?? 'application/octet-stream',
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /**
   * Store bytes that must never be served publicly, under a key the caller
   * picks (it must sit under {@link PRIVATE_MEDIA_PREFIX}). Only a route that
   * checks who is asking hands these back, so no shared cache may keep them.
   */
  async putPrivate(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    if (!this.client) throw new Error('R2 storage is not configured');
    if (!key.startsWith(PRIVATE_MEDIA_PREFIX)) {
      throw new Error(`Private objects live under ${PRIVATE_MEDIA_PREFIX}`);
    }
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.privateBucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: IMMUTABLE_PRIVATE,
      }),
    );
  }

  private bucketFor(key: string): string {
    return key.startsWith(PRIVATE_MEDIA_PREFIX)
      ? this.cfg.privateBucket
      : this.cfg.publicBucket;
  }

  private async upload(data: DataUrl, folder: string): Promise<string> {
    const hash = createHash('sha256').update(data.buffer).digest('hex');
    const ext = EXT_BY_MIME[data.mime] ?? 'bin';
    const key = `${folder}/${hash}.${ext}`;
    const url = `${this.cfg.publicUrl}/${key}`;

    // Same bytes uploaded before: the object and its thumbnails are already
    // there. A HEAD is a Class B op (10M/month free) and saves four writes.
    if (await this.exists(key)) return url;

    // Thumbnails first: the original is what marks the set as complete, so a
    // failure part-way through is retried in full on the next save.
    if (VARIANT_SOURCE_MIMES.has(data.mime)) {
      const variants = await renderVariants(data.buffer);
      await Promise.all(
        variants.map((v) =>
          this.putPublic(variantKey(key, v.width), v.body, 'image/webp'),
        ),
      );
    }
    await this.putPublic(key, data.buffer, data.mime);
    return url;
  }

  private async putPublic(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.client!.send(
      new PutObjectCommand({
        Bucket: this.cfg.publicBucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        // Content-hash key, never overwritten: safe to cache for good.
        CacheControl: IMMUTABLE_PUBLIC,
      }),
    );
  }

  private async exists(key: string): Promise<boolean> {
    try {
      await this.client!.send(
        new HeadObjectCommand({ Bucket: this.cfg.publicBucket, Key: key }),
      );
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }
}

function parseDataUrl(value: string): DataUrl | null {
  const m = DATA_URL_RE.exec(value.trim());
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const buffer = Buffer.from(m[2], 'base64');
  if (buffer.length === 0) return null;
  return { mime, buffer };
}
