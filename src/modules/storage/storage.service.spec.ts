import {
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { StorageService } from './storage.service';

const CDN = 'https://cdn.example.com';

function setup(existing: string[] = []) {
  const puts: { Bucket?: string; Key?: string; ContentType?: string }[] = [];
  const send = jest.fn((cmd: unknown) => {
    if (cmd instanceof PutObjectCommand) {
      puts.push(cmd.input);
      return Promise.resolve({});
    }
    if (cmd instanceof HeadObjectCommand) {
      return existing.includes(cmd.input.Key ?? '')
        ? Promise.resolve({})
        : Promise.reject(Object.assign(new Error('nf'), { name: 'NotFound' }));
    }
    return Promise.reject(new Error('unexpected command'));
  });
  const config = {
    getOrThrow: () => ({
      endpoint: 'https://r2.example.com',
      accessKeyId: 'a',
      secretAccessKey: 'b',
      publicBucket: 'pub',
      privateBucket: 'priv',
      publicUrl: CDN,
      enabled: true,
    }),
  };
  const service = new StorageService(config as never);
  service.onModuleInit();
  (service as unknown as { client: Partial<S3Client> }).client = {
    send,
  } as never;
  return { service, puts, send };
}

async function pngDataUrl(): Promise<string> {
  const png = await sharp({
    create: { width: 1200, height: 800, channels: 3, background: '#c33' },
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

describe('StorageService (R2)', () => {
  it('stores the original plus three WebP thumbnails and returns the CDN URL', async () => {
    const { service, puts } = setup();
    const url = await service.absorb(await pngDataUrl(), 'products');
    expect(url).toMatch(
      /^https:\/\/cdn\.example\.com\/products\/[0-9a-f]{64}\.png$/,
    );
    const key = url!.slice(CDN.length + 1);
    const base = key.replace(/\.png$/, '');
    expect(puts.map((p) => p.Key).sort()).toEqual(
      [
        key,
        `${base}_w240.webp`,
        `${base}_w480.webp`,
        `${base}_w960.webp`,
      ].sort(),
    );
    expect(puts.every((p) => p.Bucket === 'pub')).toBe(true);
    // The original goes last: its presence marks the set complete.
    expect(puts[puts.length - 1].Key).toBe(key);
  });

  it('writes nothing when the same bytes were uploaded before', async () => {
    const dataUrl = await pngDataUrl();
    const first = setup();
    const url = await first.service.absorb(dataUrl, 'products');
    const again = setup([url!.slice(CDN.length + 1)]);
    expect(await again.service.absorb(dataUrl, 'products')).toBe(url);
    expect(again.puts).toHaveLength(0);
  });

  it('upgrades legacy proxy paths and leaves other values alone', async () => {
    const { service, send } = setup();
    expect(await service.absorb('/api/media/shops/abc.jpg', 'shops')).toBe(
      `${CDN}/shops/abc.jpg`,
    );
    expect(await service.absorb('https://youtu.be/x', 'products')).toBe(
      'https://youtu.be/x',
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('reads the key back from either URL form', () => {
    const { service } = setup();
    expect(service.keyFromUrl(`${CDN}/products/a.jpg`)).toBe('products/a.jpg');
    expect(service.keyFromUrl('/api/media/products/a.jpg?w=480')).toBe(
      'products/a.jpg',
    );
    expect(
      service.keyFromUrl('https://other.example/products/a.jpg'),
    ).toBeNull();
  });

  it('keeps chat attachments in the private bucket', async () => {
    const { service, puts } = setup();
    await service.putPrivate('chat/c1/abc.png', Buffer.from('x'), 'image/png');
    expect(puts).toEqual([
      expect.objectContaining({ Bucket: 'priv', Key: 'chat/c1/abc.png' }),
    ]);
  });
});
