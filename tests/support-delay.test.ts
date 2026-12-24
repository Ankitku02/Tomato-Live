import { describe, expect, it } from 'vitest';
import { classifyDelayFromEvidence } from '../src/modules/support/support.tools';

describe('Support delay classifier', () => {
  const baseNow = Date.now();

  it('classifies pending payment older than 2 min as PAYMENT_PENDING delayed', () => {
    const res = classifyDelayFromEvidence({
      order: {
        status: 'PLACED',
        payment_status: 'PENDING',
        rider_id: null,
        delay_reason: null,
        placed_at: new Date(baseNow - 4 * 60_000),
        accepted_at: null,
        ready_at: null,
        assigned_at: null,
        picked_up_at: null,
      },
      offerAttempts: 0,
      expiredOffers: 0,
      riderOnline: null,
      etaMinutes: null,
      nowMs: baseNow,
    });
    expect(res.category).toBe('PAYMENT_PENDING');
    expect(res.is_delayed).toBe(true);
  });

  it('classifies long kitchen prep as RESTAURANT_PREP_DELAY', () => {
    const res = classifyDelayFromEvidence({
      order: {
        status: 'ACCEPTED',
        payment_status: 'SUCCEEDED',
        rider_id: null,
        delay_reason: null,
        placed_at: new Date(baseNow - 22 * 60_000),
        accepted_at: new Date(baseNow - 19 * 60_000),
        ready_at: null,
        assigned_at: null,
        picked_up_at: null,
      },
      offerAttempts: 0,
      expiredOffers: 0,
      riderOnline: null,
      etaMinutes: null,
      nowMs: baseNow,
    });
    expect(res.category).toBe('RESTAURANT_PREP_DELAY');
    expect(res.is_delayed).toBe(true);
  });

  it('classifies unassigned READY order with expired offers as NO_RIDER_AVAILABLE', () => {
    const res = classifyDelayFromEvidence({
      order: {
        status: 'READY',
        payment_status: 'SUCCEEDED',
        rider_id: null,
        delay_reason: 'NO_RIDER_AVAILABLE',
        placed_at: new Date(baseNow - 15 * 60_000),
        accepted_at: new Date(baseNow - 12 * 60_000),
        ready_at: new Date(baseNow - 4 * 60_000),
        assigned_at: null,
        picked_up_at: null,
      },
      offerAttempts: 3,
      expiredOffers: 3,
      riderOnline: null,
      etaMinutes: null,
      nowMs: baseNow,
    });
    expect(res.category).toBe('NO_RIDER_AVAILABLE');
    expect(res.is_delayed).toBe(true);
  });

  it('classifies offline assigned rider as RIDER_EN_ROUTE_DELAY', () => {
    const res = classifyDelayFromEvidence({
      order: {
        status: 'PICKED_UP',
        payment_status: 'SUCCEEDED',
        rider_id: 'rider-1',
        delay_reason: null,
        placed_at: new Date(baseNow - 20 * 60_000),
        accepted_at: new Date(baseNow - 18 * 60_000),
        ready_at: new Date(baseNow - 10 * 60_000),
        assigned_at: new Date(baseNow - 9 * 60_000),
        picked_up_at: new Date(baseNow - 3 * 60_000),
      },
      offerAttempts: 1,
      expiredOffers: 0,
      riderOnline: false,
      etaMinutes: 6,
      nowMs: baseNow,
    });
    expect(res.category).toBe('RIDER_EN_ROUTE_DELAY');
    expect(res.is_delayed).toBe(true);
  });

  it('classifies active online rider under SLA as ON_TIME', () => {
    const res = classifyDelayFromEvidence({
      order: {
        status: 'PICKED_UP',
        payment_status: 'SUCCEEDED',
        rider_id: 'rider-1',
        delay_reason: null,
        placed_at: new Date(baseNow - 15 * 60_000),
        accepted_at: new Date(baseNow - 13 * 60_000),
        ready_at: new Date(baseNow - 7 * 60_000),
        assigned_at: new Date(baseNow - 6 * 60_000),
        picked_up_at: new Date(baseNow - 2 * 60_000),
      },
      offerAttempts: 1,
      expiredOffers: 0,
      riderOnline: true,
      etaMinutes: 5,
      nowMs: baseNow,
    });
    expect(res.category).toBe('ON_TIME');
    expect(res.is_delayed).toBe(false);
  });
});
