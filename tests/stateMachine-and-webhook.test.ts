import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import {
  getAllowedNextStatuses,
  getTransitionRule,
  isTerminalStatus,
} from '../src/modules/orders/stateMachine';
import { verifyWebhookSignature } from '../src/modules/payments/payments.service';

describe('Order state machine', () => {
  it('allows legal lifecycle transitions with correct roles', () => {
    expect(getTransitionRule('PLACED', 'ACCEPTED')).toEqual({
      roles: ['restaurant', 'admin'],
      requiresPaymentSucceeded: true,
    });
    expect(getTransitionRule('ACCEPTED', 'READY')?.roles).toContain('restaurant');
    expect(getTransitionRule('READY', 'PICKED_UP')?.roles).toContain('rider');
    expect(getTransitionRule('PICKED_UP', 'DELIVERED')?.roles).toContain('rider');
  });

  it('rejects illegal jumps and terminal exits', () => {
    expect(getTransitionRule('PLACED', 'READY')).toBeNull();
    expect(getTransitionRule('PLACED', 'DELIVERED')).toBeNull();
    expect(getTransitionRule('ACCEPTED', 'PICKED_UP')).toBeNull();
    expect(getTransitionRule('PICKED_UP', 'CANCELLED')).toBeNull();
    expect(getAllowedNextStatuses('DELIVERED')).toEqual([]);
    expect(getAllowedNextStatuses('CANCELLED')).toEqual([]);
    expect(isTerminalStatus('DELIVERED')).toBe(true);
    expect(isTerminalStatus('READY')).toBe(false);
  });
});

describe('Payment webhook HMAC verification', () => {
  function sign(body: string, timestamp: number, secret = env.PAYMENT_WEBHOOK_SECRET): string {
    const v1 = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${body}`, 'utf8')
      .digest('hex');
    return `t=${timestamp},v1=${v1}`;
  }

  it('accepts valid signed webhook within tolerance window', () => {
    const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'x', amount: 100 } });
    const now = Math.floor(Date.now() / 1000);
    expect(() => verifyWebhookSignature(Buffer.from(raw), sign(raw, now))).not.toThrow();
  });

  it('rejects forged signature', () => {
    const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'x', amount: 100 } });
    const now = Math.floor(Date.now() / 1000);
    expect(() => verifyWebhookSignature(Buffer.from(raw), sign(raw, now, 'wrong_secret'))).toThrow();
  });

  it('rejects replayed timestamp outside tolerance window', () => {
    const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'x', amount: 100 } });
    const stale = Math.floor(Date.now() / 1000) - env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS - 60;
    expect(() => verifyWebhookSignature(Buffer.from(raw), sign(raw, stale))).toThrow();
  });

  it('rejects missing or malformed signature header', () => {
    const raw = Buffer.from('{}');
    expect(() => verifyWebhookSignature(raw, undefined)).toThrow();
    expect(() => verifyWebhookSignature(raw, 't=abc,v1=not-hex')).toThrow();
  });
});
