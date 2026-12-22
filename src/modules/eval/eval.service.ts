import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { withTransaction } from '../../config/db';
import { signAccessToken } from '../../middleware/auth';
import { CreateEvalActorsInput } from './eval.schemas';

interface CreatedRider {
  id: string;
  token: string;
  capacity: number;
}

interface CreatedRestaurant {
  id: string;
  token: string;
}

interface CreatedCustomer {
  id: string;
  token: string;
}

function jitterCoord(base: number, maxDelta = 0.004): number {
  return Number((base + (Math.random() * 2 - 1) * maxDelta).toFixed(6));
}

export async function createEvalActors(input: CreateEvalActorsInput): Promise<{
  riders: CreatedRider[];
  restaurants: CreatedRestaurant[];
  customers: CreatedCustomer[];
}> {
  const batchId = crypto.randomBytes(6).toString('hex');
  // Single bcrypt hash reused for throwaway eval accounts so bulk creation stays fast.
  const sharedPasswordHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 4);

  return withTransaction(async (client) => {
    const riders: CreatedRider[] = [];
    const restaurants: CreatedRestaurant[] = [];
    const customers: CreatedCustomer[] = [];

    if (input.riders > 0) {
      const emails: string[] = [];
      const names: string[] = [];
      const lats: number[] = [];
      const lngs: number[] = [];

      for (let i = 0; i < input.riders; i += 1) {
        emails.push(`eval-rider-${batchId}-${i}@tomato.local`);
        names.push(`Eval Rider ${i + 1}`);
        lats.push(jitterCoord(input.near.lat));
        lngs.push(jitterCoord(input.near.lng));
      }

      const insertedUsers = await client.query<{ id: string; email: string }>(
        `INSERT INTO users (email, password_hash, name, role)
         SELECT email, $2, name, 'rider'
         FROM UNNEST($1::text[], $3::text[]) AS t(email, name)
         RETURNING id, email`,
        [emails, sharedPasswordHash, names],
      );

      const userIds = insertedUsers.rows.map((u) => u.id);
      const insertedRiders = await client.query<{ id: string; user_id: string; capacity: number }>(
        `INSERT INTO riders (user_id, capacity, last_lat, last_lng)
         SELECT user_id, $2, lat, lng
         FROM UNNEST($1::uuid[], $3::double precision[], $4::double precision[]) AS t(user_id, lat, lng)
         RETURNING id, user_id, capacity`,
        [userIds, input.rider_capacity, lats, lngs],
      );

      const emailByUserId = new Map(insertedUsers.rows.map((u) => [u.id, u.email]));
      for (const r of insertedRiders.rows) {
        const email = emailByUserId.get(r.user_id)!;
        const token = signAccessToken({
          id: r.user_id,
          email,
          role: 'rider',
          riderId: r.id,
        });
        riders.push({ id: r.id, token, capacity: r.capacity });
      }
    }

    if (input.restaurants > 0) {
      const emails: string[] = [];
      const names: string[] = [];
      const restNames: string[] = [];
      const lats: number[] = [];
      const lngs: number[] = [];

      for (let i = 0; i < input.restaurants; i += 1) {
        emails.push(`eval-restaurant-${batchId}-${i}@tomato.local`);
        names.push(`Eval Restaurant Owner ${i + 1}`);
        restNames.push(`Eval Restaurant ${batchId}-${i + 1}`);
        lats.push(jitterCoord(input.near.lat, 0.002));
        lngs.push(jitterCoord(input.near.lng, 0.002));
      }

      const insertedUsers = await client.query<{ id: string; email: string }>(
        `INSERT INTO users (email, password_hash, name, role)
         SELECT email, $2, name, 'restaurant'
         FROM UNNEST($1::text[], $3::text[]) AS t(email, name)
         RETURNING id, email`,
        [emails, sharedPasswordHash, names],
      );

      const userIds = insertedUsers.rows.map((u) => u.id);
      const insertedRestaurants = await client.query<{ id: string; owner_user_id: string }>(
        `INSERT INTO restaurants (owner_user_id, name, lat, lng)
         SELECT owner_user_id, name, lat, lng
         FROM UNNEST($1::uuid[], $2::text[], $3::double precision[], $4::double precision[])
           AS t(owner_user_id, name, lat, lng)
         RETURNING id, owner_user_id`,
        [userIds, restNames, lats, lngs],
      );

      const emailByUserId = new Map(insertedUsers.rows.map((u) => [u.id, u.email]));
      for (const rest of insertedRestaurants.rows) {
        const email = emailByUserId.get(rest.owner_user_id)!;
        const token = signAccessToken({
          id: rest.owner_user_id,
          email,
          role: 'restaurant',
          restaurantId: rest.id,
        });
        restaurants.push({ id: rest.id, token });
      }
    }

    if (input.customers > 0) {
      const emails: string[] = [];
      const names: string[] = [];

      for (let i = 0; i < input.customers; i += 1) {
        emails.push(`eval-customer-${batchId}-${i}@tomato.local`);
        names.push(`Eval Customer ${i + 1}`);
      }

      const insertedUsers = await client.query<{ id: string; email: string }>(
        `INSERT INTO users (email, password_hash, name, role)
         SELECT email, $2, name, 'customer'
         FROM UNNEST($1::text[], $3::text[]) AS t(email, name)
         RETURNING id, email`,
        [emails, sharedPasswordHash, names],
      );

      for (const u of insertedUsers.rows) {
        const token = signAccessToken({
          id: u.id,
          email: u.email,
          role: 'customer',
        });
        customers.push({ id: u.id, token });
      }
    }

    return { riders, restaurants, customers };
  });
}
