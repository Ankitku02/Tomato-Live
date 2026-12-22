import { NextFunction, Request, Response } from 'express';
import jwt, { SignOptions } from 'jsonwebtoken';
import { env } from '../config/env';
import { AppError } from './errorHandler';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  id: string;
  email: string;
  role: UserRole;
  riderId?: string;
  restaurantId?: string;
}

interface JwtPayloadShape {
  sub: string;
  email: string;
  role: UserRole;
  riderId?: string;
  restaurantId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signAccessToken(user: AuthUser): string {
  const payload: JwtPayloadShape = {
    sub: user.id,
    email: user.email,
    role: user.role,
    ...(user.riderId ? { riderId: user.riderId } : {}),
    ...(user.restaurantId ? { restaurantId: user.restaurantId } : {}),
  };

  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };

  return jwt.sign(payload, env.JWT_SECRET, options);
}

export function verifyAccessToken(token: string): AuthUser {
  const decoded = jwt.verify(token, env.JWT_SECRET) as JwtPayloadShape;
  if (!decoded?.sub || !decoded?.role || !decoded?.email) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid token payload');
  }
  return {
    id: decoded.sub,
    email: decoded.email,
    role: decoded.role,
    ...(decoded.riderId ? { riderId: decoded.riderId } : {}),
    ...(decoded.restaurantId ? { restaurantId: decoded.restaurantId } : {}),
  };
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header'));
    return;
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing access token'));
    return;
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired access token'));
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role '${req.user.role}' is not permitted to perform this action`,
        ),
      );
      return;
    }
    next();
  };
}
