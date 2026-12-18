import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  AccountCodeDto,
  EmailCodeDto,
  StartEmailLoginDto,
} from './dto/email-login.dto';
import { TokenService } from './token.service';

describe('email login input', () => {
  it('normalizes email and accepts a six-digit code with a leading zero', async () => {
    const dto = plainToInstance(AccountCodeDto, {
      email: '  Shopper@Example.com ',
      code: '012345',
    });
    expect(dto.email).toBe('shopper@example.com');
    expect(await validate(dto)).toEqual([]);
  });

  it('requires explicit consent when creating an account', async () => {
    const dto = plainToInstance(AccountCodeDto, {
      email: 'shopper@example.com',
      code: '012345',
      name: 'Shopper',
    });
    expect((await validate(dto)).map(({ property }) => property)).toEqual([
      'agreed',
    ]);
  });

  it('accepts a link only with its browser verifier', async () => {
    const proof = {
      email: 'shopper@example.com',
      link: { token: 'c'.repeat(64), verifier: 'a'.repeat(64) },
    };
    expect(await validate(plainToInstance(EmailCodeDto, proof))).toEqual([]);
    const missingVerifier = { ...proof, link: { token: proof.link.token } };
    expect(
      (await validate(plainToInstance(EmailCodeDto, missingVerifier)))[0]
        ?.children?.[0]?.property,
    ).toBe('verifier');
  });

  it('accepts an OTP request without browser storage', async () => {
    const dto = plainToInstance(StartEmailLoginDto, {
      email: 'shopper@example.com',
    });
    expect(await validate(dto)).toEqual([]);
  });
});

describe('email login tokens', () => {
  const jwt = new JwtService();
  const tokens = new TokenService(
    jwt,
    new ConfigService({
      jwt: { secret: 'seller-test-secret', expiresIn: '7d' },
      adminAuth: { jwtSecret: 'admin-test-secret', jwtExpiresIn: '12h' },
      platformAdmin: { jwtSecret: 'platform-test-secret' },
    }),
  );
  const seller = { sub: 'seller-id', name: 'Shopper', isAdmin: false };

  it('keeps database-backed sessions persistent after token reissuance', async () => {
    const token = await tokens.signSellerToken({
      ...seller,
      sid: 'session-id',
      exp: undefined,
    });
    expect(
      await jwt.verifyAsync(token, { secret: 'seller-test-secret' }),
    ).toMatchObject({ sid: 'session-id', scp: 'account' });
    expect(jwt.decode(token)).not.toHaveProperty('exp');

    const admin = await tokens.signAdminToken({
      sub: 'admin-id',
      email: 'a@example.com',
      name: 'Shop manager',
      role: 'owner',
      shopId: 'shop-id',
      twoFactorVerified: true,
      sid: 'session-id',
      accountId: seller.sub,
    });
    expect(jwt.decode(admin)).toMatchObject({
      sid: 'session-id',
      accountId: seller.sub,
    });
    expect(jwt.decode(admin)).not.toHaveProperty('exp');

    const platform = await tokens.signPlatformToken(
      {
        id: 'platform-id',
        email: 'operator@example.com',
        sessionVersion: 3,
      },
      'platform-session-id',
    );
    expect(jwt.decode(platform)).toMatchObject({
      sid: 'platform-session-id',
      sv: 3,
    });
    expect(jwt.decode(platform)).not.toHaveProperty('exp');
  });

  it('preserves a legacy token expiry when transferring it to another host', async () => {
    const token = await tokens.signSellerToken(seller, 'storefront');
    const original = jwt.decode<{ exp: number }>(token);
    const transfer = await tokens.signSellerToken(
      { ...seller, exp: original.exp },
      'storefront',
    );
    expect(jwt.decode(transfer)).toMatchObject({
      exp: original.exp,
      scp: 'storefront',
    });
  });
});
