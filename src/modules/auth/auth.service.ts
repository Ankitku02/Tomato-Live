import bcrypt from 'bcryptjs';
import { query, withTransaction } from '../../config/db';
import { AuthUser, signAccessToken, UserRole } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { LoginInput, RegisterInput } from './auth.schemas';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: UserRole;
  created_at: Date;
}

interface RiderRow {
  id: string;
  capacity: number;
  active_order_count: number;
  is_online: boolean;
}

interface RestaurantRow {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

export async function registerUser(input: RegisterInput) {
  const passwordHash = await bcrypt.hash(input.password, 10);

  try {
    return await withTransaction(async (client) => {
      const userResult = await client.query<UserRow>(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, password_hash, name, role, created_at`,
        [input.email, passwordHash, input.name, input.role],
      );
      const user = userResult.rows[0];

      let rider: RiderRow | undefined;
      let restaurant: RestaurantRow | undefined;

      if (input.role === 'rider') {
        const capacity = input.rider?.capacity ?? 2;
        const riderResult = await client.query<RiderRow>(
          `INSERT INTO riders (user_id, capacity)
           VALUES ($1, $2)
           RETURNING id, capacity, active_order_count, is_online`,
          [user.id, capacity],
        );
        rider = riderResult.rows[0];
      }

      if (input.role === 'restaurant' && input.restaurant) {
        const restaurantResult = await client.query<RestaurantRow>(
          `INSERT INTO restaurants (owner_user_id, name, lat, lng)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, lat, lng`,
          [user.id, input.restaurant.name, input.restaurant.lat, input.restaurant.lng],
        );
        restaurant = restaurantResult.rows[0];
      }

      const authUser: AuthUser = {
        id: user.id,
        email: user.email,
        role: user.role,
        ...(rider ? { riderId: rider.id } : {}),
        ...(restaurant ? { restaurantId: restaurant.id } : {}),
      };

      const token = signAccessToken(authUser);

      return {
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          created_at: user.created_at,
        },
        ...(rider ? { rider } : {}),
        ...(restaurant ? { restaurant } : {}),
      };
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(input: LoginInput) {
  const userResult = await query<UserRow>(
    `SELECT id, email, password_hash, name, role, created_at
     FROM users
     WHERE email = $1`,
    [input.email],
  );

  const user = userResult.rows[0];
  if (!user) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const validPassword = await bcrypt.compare(input.password, user.password_hash);
  if (!validPassword) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  let rider: RiderRow | undefined;
  let restaurant: RestaurantRow | undefined;

  if (user.role === 'rider') {
    const res = await query<RiderRow>(
      `SELECT id, capacity, active_order_count, is_online FROM riders WHERE user_id = $1`,
      [user.id],
    );
    rider = res.rows[0];
  } else if (user.role === 'restaurant') {
    const res = await query<RestaurantRow>(
      `SELECT id, name, lat, lng FROM restaurants WHERE owner_user_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [user.id],
    );
    restaurant = res.rows[0];
  }

  const authUser: AuthUser = {
    id: user.id,
    email: user.email,
    role: user.role,
    ...(rider ? { riderId: rider.id } : {}),
    ...(restaurant ? { restaurantId: restaurant.id } : {}),
  };

  return {
    token: signAccessToken(authUser),
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      created_at: user.created_at,
    },
    ...(rider ? { rider } : {}),
    ...(restaurant ? { restaurant } : {}),
  };
}

export async function getUserProfile(authUser: AuthUser) {
  const userResult = await query<Omit<UserRow, 'password_hash'>>(
    `SELECT id, email, name, role, created_at FROM users WHERE id = $1`,
    [authUser.id],
  );

  const user = userResult.rows[0];
  if (!user) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  }

  let rider: RiderRow | undefined;
  let restaurant: RestaurantRow | undefined;

  if (user.role === 'rider') {
    const res = await query<RiderRow>(
      `SELECT id, capacity, active_order_count, is_online FROM riders WHERE user_id = $1`,
      [user.id],
    );
    rider = res.rows[0];
  } else if (user.role === 'restaurant') {
    const res = await query<RestaurantRow>(
      `SELECT id, name, lat, lng FROM restaurants WHERE owner_user_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [user.id],
    );
    restaurant = res.rows[0];
  }

  return {
    user,
    ...(rider ? { rider } : {}),
    ...(restaurant ? { restaurant } : {}),
  };
}
