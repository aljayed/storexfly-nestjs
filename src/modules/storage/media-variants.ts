import sharp from 'sharp';

/**
 * Pre-rendered resized copies of every uploaded raster image.
 *
 * Media is served straight from the R2 custom domain (Cloudflare's edge), so
 * nothing sits between the browser and the bytes that could resize on demand.
 * Instead each upload is rendered once at the widths the UI asks for and stored
 * next to the original:
 *
 *   products/<sha256>.jpg          original, as uploaded
 *   products/<sha256>_w240.webp    240px wide
 *   products/<sha256>_w480.webp    480px wide
 *   products/<sha256>_w960.webp    960px wide
 *
 * Three extra writes per upload, against a Class A allowance of 1M a month,
 * and in exchange every thumbnail is a cacheable static object - no per-request
 * transformation fee, no origin round trip.
 *
 * The frontend derives these names from the original URL (`mediaThumb` in
 * storexfly-vuejs/src/composables/utils.ts). Keep the two in step.
 */
export const VARIANT_WIDTHS = [240, 480, 960] as const;
export type VariantWidth = (typeof VARIANT_WIDTHS)[number];

/* gif (animation) and svg (vector) are served as-is: resizing would flatten
   the one and blur the other. */
export const VARIANT_SOURCE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
]);

/* Measured on a real product photo: 1140x805 JPEG, 89.2 KB -> 54.3 KB at full
   size, 21.6 KB -> 14.6 KB at 480. Above ~85 the saving thins out; below ~70
   gradients start to band. */
const WEBP_QUALITY = 80;

export function variantKey(key: string, width: VariantWidth): string {
  return `${key.replace(/\.[a-z0-9]+$/i, '')}_w${width}.webp`;
}

export async function renderVariants(
  source: Buffer,
): Promise<{ width: VariantWidth; body: Buffer }[]> {
  return Promise.all(
    VARIANT_WIDTHS.map(async (width) => ({
      width,
      body: await sharp(source)
        .rotate() // apply EXIF orientation before metadata is dropped
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: WEBP_QUALITY })
        .toBuffer(),
    })),
  );
}
