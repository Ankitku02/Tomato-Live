import { UserRole } from '../../middleware/auth';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';

interface TransitionRule {
  roles: UserRole[];
  requiresPaymentSucceeded?: boolean;
}

const TRANSITION_RULES: Record<OrderStatus, Partial<Record<OrderStatus, TransitionRule>>> = {
  PLACED: {
    ACCEPTED: { roles: ['restaurant', 'admin'], requiresPaymentSucceeded: true },
    CANCELLED: { roles: ['customer', 'restaurant', 'admin'] },
  },
  ACCEPTED: {
    READY: { roles: ['restaurant', 'admin'] },
    CANCELLED: { roles: ['customer', 'restaurant', 'admin'] },
  },
  READY: {
    PICKED_UP: { roles: ['rider', 'admin'] },
    CANCELLED: { roles: ['restaurant', 'admin'] },
  },
  PICKED_UP: {
    DELIVERED: { roles: ['rider', 'admin'] },
  },
  DELIVERED: {},
  CANCELLED: {},
};

export function getTransitionRule(from: OrderStatus, to: OrderStatus): TransitionRule | null {
  return TRANSITION_RULES[from]?.[to] ?? null;
}

export function getAllowedNextStatuses(from: OrderStatus): OrderStatus[] {
  return Object.keys(TRANSITION_RULES[from] ?? {}) as OrderStatus[];
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}
