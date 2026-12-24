import { describe, expect, it } from 'vitest';
import { estimateEtaMinutes, haversineKm } from '../src/modules/tracking/eta';

describe('ETA and distance helpers', () => {
  it('returns 0 km and 0 min for identical coordinates', () => {
    const p = { lat: 12.9716, lng: 77.5946 };
    expect(haversineKm(p, p)).toBe(0);
    expect(estimateEtaMinutes(0)).toBe(0);
  });

  it('computes sensible city distance and ETA', () => {
    // ~2.8 km apart in central Bengaluru
    const a = { lat: 12.9716, lng: 77.5946 };
    const b = { lat: 12.9966, lng: 77.5946 };
    const dist = haversineKm(a, b);
    expect(dist).toBeGreaterThan(2.5);
    expect(dist).toBeLessThan(3.1);
    const eta = estimateEtaMinutes(dist, 24);
    expect(eta).toBeGreaterThanOrEqual(6);
    expect(eta).toBeLessThanOrEqual(9);
  });
});
