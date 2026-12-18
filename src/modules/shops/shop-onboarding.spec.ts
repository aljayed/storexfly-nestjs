import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { DrizzleDB } from '../../database/drizzle.types';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ShopScopeGuard } from '../../common/guards/shop-scope.guard';
import { ShopsController } from './shops.controller';
import { ShopsService } from './shops.service';
import type { CreateShopDto } from './dto/create-shop.dto';

const contact = {
  id: 'owner-test',
  email: 'owner@example.com',
  phone: '+8801712345678',
  emailVerified: true,
  phoneVerified: true,
  faceVerifiedAt: new Date('2026-11-01T00:00:00Z'),
};
const payload: CreateShopDto = {
  name: 'Test Shop',
  handle: 'test-shop',
  cat: 'Other',
  brandId: 'amber',
  supportEmail: 'support@example.com',
  supportPhone: '+8801712345678',
};
function harness() {
  const returning = jest
    .fn()
    .mockResolvedValue([
      { id: 'shop-test', ...payload, createdAt: new Date() },
    ]);
  const values = jest.fn().mockReturnValue({ returning });
  const tx = { insert: jest.fn().mockReturnValue({ values }) };
  const db = {
    query: {
      users: {
        findFirst: jest
          .fn()
          // The contact check; later lookups are for
          // somebody else holding the handle.
          .mockResolvedValueOnce(contact)
          .mockResolvedValue(undefined),
      },
      shops: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(undefined),
      },
      shopDrafts: { findFirst: jest.fn().mockResolvedValue(undefined) },
    },
    transaction: jest.fn(async (fn: (executor: unknown) => unknown) => fn(tx)),
  };
  const billing = { openForNewShop: jest.fn().mockResolvedValue({}) };
  const service = new ShopsService(
    db as unknown as DrizzleDB,
    billing as never,
    { assertClean: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    { validate: jest.fn() } as never,
  );
  return { service, db, billing, tx, values };
}

/**
 * What the wizard's submit used to be in one call. Opening a shop is two
 * moments now - everything is checked when the seller submits, and the row is
 * written when the pack that pays for it is collected - so the test drives
 * both halves to assert on what happens between them.
 */
function createShop(service: ShopsService, ownerId: string, dto: CreateShopDto) {
  return service
    .prepareShop(ownerId, dto)
    .then((values) => service.createPreparedShop(ownerId, values));
}

describe('shop onboarding persistence', () => {
  it('saves support contacts and opens billing inside the same transaction', async () => {
    const h = harness();
    await createShop(h.service, contact.id, payload);
    expect(h.values).toHaveBeenCalledWith(expect.objectContaining(payload));
    expect(h.billing.openForNewShop).toHaveBeenCalledWith(
      contact.id,
      'shop-test',
      h.tx,
    );
    expect(h.db.transaction).toHaveBeenCalledTimes(1);
  });
  it('does not report success when billing creation fails', async () => {
    const h = harness();
    h.billing.openForNewShop.mockRejectedValue(
      new Error('Billing insert failed'),
    );
    await expect(createShop(h.service, contact.id, payload)).rejects.toThrow(
      'Billing insert failed',
    );
    expect(h.db.transaction).toHaveBeenCalledTimes(1);
  });
  // Both proven ways of reaching the seller are the floor: one alone - a
  // verified email with a number only saved from a checkout, say - is refused.
  it.each(['emailVerified', 'phoneVerified'])(
    'refuses an account that has proved %s alone',
    async (flag) => {
      const h = harness();
      h.db.query.users.findFirst.mockReset().mockResolvedValue({
        ...contact,
        emailVerified: flag === 'emailVerified',
        phoneVerified: flag === 'phoneVerified',
      });
      await expect(createShop(h.service, contact.id, payload)).rejects.toThrow(
        ForbiddenException,
      );
      expect(h.db.transaction).not.toHaveBeenCalled();
    },
  );

  it('refuses an account that has proved neither', async () => {
    const h = harness();
    h.db.query.users.findFirst
      .mockReset()
      .mockResolvedValue({ ...contact, emailVerified: false, phoneVerified: false });
    await expect(createShop(h.service, contact.id, payload)).rejects.toThrow(
      ForbiddenException,
    );
    expect(h.db.transaction).not.toHaveBeenCalled();
  });

  it('opens a shop with verified contacts without requiring face verification', async () => {
    const h = harness();
    h.db.query.users.findFirst
      .mockReset()
      .mockResolvedValue({ ...contact, faceVerifiedAt: null });
    const faceGate = jest.spyOn(h.service, 'assertFaceVerified');
    await expect(createShop(h.service, contact.id, payload)).resolves.toMatchObject({ id: 'shop-test' });
    expect(faceGate).not.toHaveBeenCalled();
    expect(h.db.transaction).toHaveBeenCalledTimes(1);
  });

  it('retains the face verification gate for future use', async () => {
    const h = harness();
    h.db.query.users.findFirst.mockReset().mockResolvedValue({ ...contact, faceVerifiedAt: null });
    await expect(h.service.assertFaceVerified(contact.id)).rejects.toThrow('Verify your face');
  });

  it('asks for one public contact on the shop itself', async () => {
    const h = harness();
    const { supportEmail, supportPhone, ...noContact } = payload;
    await expect(
      createShop(h.service, contact.id, noContact as CreateShopDto),
    ).rejects.toThrow('an email address or a phone number');
    expect(h.db.transaction).not.toHaveBeenCalled();
  });
  it('refuses incomplete KYC before inserting a shop', async () => {
    const h = harness();
    await expect(
      createShop(h.service, contact.id, {
        ...payload,
        kyc: { legalName: 'Incomplete' },
      }),
    ).rejects.toThrow();
    expect(h.db.transaction).not.toHaveBeenCalled();
  });
  it('never offers an existing shop handle, even to the same owner', async () => {
    const h = harness();
    h.db.query.shops.findFirst.mockResolvedValue({
      ownerId: contact.id,
    } as never);
    await expect(
      h.service.checkHandle(payload.handle, contact.id),
    ).resolves.toEqual({ available: false });
  });
  it('still offers the owner’s account username when no shop has it', async () => {
    const h = harness();
    await expect(
      h.service.checkHandle(payload.handle, contact.id),
    ).resolves.toEqual({ available: true });
  });
});

describe('private console KYC authorization', () => {
  const roles = new RolesGuard(new Reflector());
  const scope = new ShopScopeGuard();
  for (const action of ['consoleKyc', 'consoleSubmitKyc'] as const) {
    const handler = ShopsController.prototype[action];
    const context = (role: string, shopId = 'shop-test') =>
      ({
        getHandler: () => handler,
        getClass: () => ShopsController,
        switchToHttp: () => ({
          getRequest: () => ({
            user: { role, shopId: 'shop-test' },
            params: { shopId },
          }),
        }),
      }) as ExecutionContext;
    it(action + ' requires authentication, owner role and tenant scope', () => {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        AdminJwtAuthGuard,
        ShopScopeGuard,
        RolesGuard,
      ]);
      expect(roles.canActivate(context('owner'))).toBe(true);
      expect(scope.canActivate(context('owner'))).toBe(true);
      for (const role of ['manager', 'editor', 'staff']) {
        expect(() => roles.canActivate(context(role))).toThrow(
          ForbiddenException,
        );
      }
      expect(() => scope.canActivate(context('owner', 'another-shop'))).toThrow(
        ForbiddenException,
      );
    });
  }
});
