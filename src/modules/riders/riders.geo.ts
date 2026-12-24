import { env } from '../../config/env';
import { redis } from '../../config/redis';
import { estimateEtaMinutes, haversineKm, LatLng } from '../tracking/eta';

export const RIDERS_GEO_KEY = 'riders:geo';

export function riderAliveKey(riderId: string): string {
  return `rider:alive:${riderId}`;
}

export function riderLocationKey(riderId: string): string {
  return `rider:loc:${riderId}`;
}

export function riderActiveOrdersKey(riderId: string): string {
  return `rider:active_orders:${riderId}`;
}

export interface RiderLocationSnapshot extends LatLng {
  updated_at: string;
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
}

async function ensureRedisConnected(): Promise<void> {
  if (redis.status === 'wait') {
    await redis.connect();
  }
}

export async function recordRiderLocationPing(
  riderId: string,
  lat: number,
  lng: number,
): Promise<{ activeOrderIds: string[]; updatedAt: string }> {
  await ensureRedisConnected();
  const updatedAt = new Date().toISOString();
  const offlineTtl = env.RIDER_OFFLINE_SECONDS;

  // Single Redis pipeline round-trip for high-frequency 5s GPS writes (no Postgres write per ping).
  const pipeline = redis.pipeline();
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.set(riderAliveKey(riderId), '1', 'EX', offlineTtl);
  pipeline.hset(riderLocationKey(riderId), {
    lat: String(lat),
    lng: String(lng),
    updated_at: updatedAt,
  });
  pipeline.expire(riderLocationKey(riderId), Math.max(offlineTtl * 2, 120));
  pipeline.smembers(riderActiveOrdersKey(riderId));

  const results = await pipeline.exec();
  const activeOrdersResult = results?.[4]?.[1];
  const activeOrderIds = Array.isArray(activeOrdersResult)
    ? activeOrdersResult.map((id) => String(id))
    : [];

  return { activeOrderIds, updatedAt };
}

export async function getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
  await ensureRedisConnected();
  const data = await redis.hgetall(riderLocationKey(riderId));
  if (!data || !data.lat || !data.lng) {
    return null;
  }
  const lat = Number(data.lat);
  const lng = Number(data.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  return {
    lat,
    lng,
    updated_at: data.updated_at || new Date().toISOString(),
  };
}

export async function isRiderOnline(riderId: string): Promise<boolean> {
  await ensureRedisConnected();
  const alive = await redis.exists(riderAliveKey(riderId));
  return alive === 1;
}

export async function getNearestOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  limit = 50,
): Promise<NearbyRider[]> {
  await ensureRedisConnected();

  const raw = (await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    limit,
    'WITHDIST',
  )) as [string, string][];

  if (!raw || raw.length === 0) {
    return [];
  }

  const candidateIds = raw.map(([member]) => String(member));
  const aliveFlags = await redis.mget(candidateIds.map((id) => riderAliveKey(id)));

  const online: NearbyRider[] = [];
  const staleIds: string[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const riderId = candidateIds[i];
    const distanceKm = Number(raw[i][1]);
    if (aliveFlags[i] !== null) {
      online.push({ riderId, distanceKm: Number.isFinite(distanceKm) ? distanceKm : 0 });
    } else {
      staleIds.push(riderId);
    }
  }

  // Opportunistically prune offline riders from GEO index so future searches stay lean.
  if (staleIds.length > 0) {
    void redis.zrem(RIDERS_GEO_KEY, ...staleIds).catch(() => undefined);
  }

  return online;
}

export async function trackActiveOrderForRider(riderId: string, orderId: string): Promise<void> {
  try {
    await ensureRedisConnected();
    await redis.sadd(riderActiveOrdersKey(riderId), orderId);
  } catch (err) {
    console.error(`Failed to track active order ${orderId} for rider ${riderId}:`, err);
  }
}

export async function untrackActiveOrderForRider(riderId: string, orderId: string): Promise<void> {
  try {
    await ensureRedisConnected();
    await redis.srem(riderActiveOrdersKey(riderId), orderId);
  } catch (err) {
    console.error(`Failed to untrack active order ${orderId} for rider ${riderId}:`, err);
  }
}

export interface ActiveOrderRoute {
  status: string;
  pickup: LatLng;
  drop: LatLng;
}

export async function publishLocationToActiveOrders(
  riderId: string,
  activeOrderIds: string[],
  location: LatLng,
  updatedAt: string,
  orderRoutes: Map<string, ActiveOrderRoute>,
): Promise<void> {
  if (activeOrderIds.length === 0) return;

  await ensureRedisConnected();
  const pipeline = redis.pipeline();

  for (const orderId of activeOrderIds) {
    const route = orderRoutes.get(orderId);
    let distanceKm: number | null = null;
    if (route) {
      distanceKm =
        route.status === 'PICKED_UP'
          ? haversineKm(location, route.drop)
          : Number((haversineKm(location, route.pickup) + haversineKm(route.pickup, route.drop)).toFixed(3));
    }
    const etaMinutes = distanceKm !== null ? estimateEtaMinutes(distanceKm) : null;

    pipeline.publish(
      `order:${orderId}:events`,
      JSON.stringify({
        type: 'location',
        order_id: orderId,
        rider_id: riderId,
        location,
        distance_km: distanceKm,
        eta_minutes: etaMinutes,
        timestamp: updatedAt,
      }),
    );
  }

  await pipeline.exec();
}
