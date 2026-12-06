import { S3Client } from '@aws-sdk/client-s3';

/**
 * Pieces of the R2 setup shared by StorageService and the one-off migration
 * script (src/database/migrate-media-to-r2.ts). No Nest imports, so the script
 * can load it on its own.
 */

/**
 * Key prefix for objects only their own route may serve (chat attachments).
 * They live in the private bucket, which has no public domain; the media proxy
 * refuses the prefix as well.
 */
export const PRIVATE_MEDIA_PREFIX = 'chat/';

/** Where media URLs pointed before the move to R2. Still served by the proxy. */
export const LEGACY_MEDIA_PREFIX = '/api/media';

/** Content-hash keys are never overwritten, so a copy can be kept for good. */
export const IMMUTABLE_PUBLIC = 'public, max-age=31536000, immutable';
export const IMMUTABLE_PRIVATE = 'private, max-age=31536000, immutable';

export function createR2Client(cfg: {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
}): S3Client {
  return new S3Client({
    endpoint: cfg.endpoint,
    region: 'auto',
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
    // Recent SDKs add CRC checksums to every request by default; R2 does not
    // need them and they break some request shapes. Only send when required.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

/** True when a HEAD/GET failed only because the object is not there. */
export function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === 'NotFound' ||
    e.name === 'NoSuchKey' ||
    e.$metadata?.httpStatusCode === 404
  );
}
