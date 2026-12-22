import { z } from 'zod';

const orderItemSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    item_id: z.string().trim().min(1).max(100).optional(),
    qty: z.number().int().positive().max(100).optional(),
    quantity: z.number().int().positive().max(100).optional(),
    price: z.number().min(0).max(100_000).optional(),
  })
  .passthrough();

const coordsSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(orderItemSchema).max(100).default([]),
  total: z.number().min(0).max(1_000_000).optional(),
  drop: coordsSchema.optional(),
  drop_lat: z.number().min(-90).max(90).optional(),
  drop_lng: z.number().min(-180).max(180).optional(),
});

export const orderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().trim().min(1).max(300).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
