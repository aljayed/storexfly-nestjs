import { Logger, UnauthorizedException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import type { Request, Response } from 'express';
import { CourierWebhookController } from './courier-webhook.controller';

const legacyHeader = 'x-cb-webhook-integration-header';
const signatureHeader = 'x-carrybee-webhook-signature';
const body = { event: 'order.picked', consignment_id: 'CB-123' };

function harness(secret: string | null = 'test-secret') {
  const orders = { recordCourierEvent: jest.fn().mockResolvedValue(undefined) };
  const settings = {
    carrybeeWebhookSecret: jest.fn().mockResolvedValue(secret),
    carrybeeRegistrationOpen: jest.fn().mockResolvedValue(false),
    closeCarrybeeRegistration: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new CourierWebhookController(orders as never, settings as never);
  const res = { setHeader: jest.fn() };
  const receive = (headers: Record<string, string> = {}, payload = body) => controller.receive(
    headers[legacyHeader], headers[signatureHeader], payload,
    { headers } as Request, res as unknown as Response,
  );
  return { orders, settings, controller, res, receive };
}

describe('CarryBee webhook authentication', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([signatureHeader, legacyHeader])('accepts the saved secret in %s', async header => {
    const h = harness();
    await expect(h.receive({ [header]: 'test-secret' })).resolves.toMatchObject({ error: false, message: 'Accepted' });
    expect(h.orders.recordCourierEvent).toHaveBeenCalledWith(body);
    expect(h.res.setHeader).toHaveBeenCalledWith(header, 'test-secret');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, h.controller.receive)).toBe(202);
  });

  it('accepts matching headers together', async () => {
    const h = harness();
    await h.receive({ [signatureHeader]: 'test-secret', [legacyHeader]: 'test-secret' });
    expect(h.orders.recordCourierEvent).toHaveBeenCalledTimes(1);
  });

  it.each<Record<string, string>>([
    {},
    { [signatureHeader]: 'wrong' },
    { [legacyHeader]: 'wrong' },
    { [signatureHeader]: 'wrong', [legacyHeader]: 'test-secret' },
    { [signatureHeader]: 'test-secret', [legacyHeader]: 'wrong' },
  ])('rejects missing, invalid or conflicting secrets (%j)', async headers => {
    const h = harness();
    h.settings.carrybeeRegistrationOpen.mockResolvedValue(true);
    await expect(h.receive(headers)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.orders.recordCourierEvent).not.toHaveBeenCalled();
    expect(h.res.setHeader).not.toHaveBeenCalled();
  });

  it('rejects callbacks if no secret is configured', async () => {
    const h = harness(null);
    await expect(h.receive({ [signatureHeader]: 'test-secret' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.orders.recordCourierEvent).not.toHaveBeenCalled();
  });

  it('preserves the one-time unsigned registration handshake', async () => {
    const h = harness();
    h.settings.carrybeeRegistrationOpen.mockResolvedValue(true);
    await expect(h.receive({}, { event: 'webhook.integration', consignment_id: '' })).resolves.toMatchObject({ message: 'Webhook verified' });
    expect(h.settings.closeCarrybeeRegistration).toHaveBeenCalledTimes(1);
    expect(h.res.setHeader).toHaveBeenCalledWith(legacyHeader, 'test-secret');
    expect(h.res.setHeader).toHaveBeenCalledWith(signatureHeader, 'test-secret');
    expect(h.orders.recordCourierEvent).not.toHaveBeenCalled();
  });

  it('rejects a signed handshake with a wrong secret even while registration is open', async () => {
    const h = harness();
    h.settings.carrybeeRegistrationOpen.mockResolvedValue(true);
    await expect(h.receive({ [signatureHeader]: 'wrong' }, { event: 'webhook.integration', consignment_id: '' }))
      .rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.res.setHeader).not.toHaveBeenCalled();
  });
});
