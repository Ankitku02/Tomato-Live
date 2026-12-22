import { z } from 'zod';

export const registerSchema = z
  .object({
    email: z.string().trim().email().toLowerCase(),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    name: z.string().trim().min(1).max(120),
    role: z.enum(['customer', 'restaurant', 'rider']),
    restaurant: z
      .object({
        name: z.string().trim().min(1).max(120),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .optional(),
    rider: z
      .object({
        capacity: z.number().int().min(1).max(10).default(2),
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role === 'restaurant' && !data.restaurant) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['restaurant'],
        message: 'Restaurant details (name, lat, lng) are required for restaurant role',
      });
    }
  });

export const loginSchema = z.object({
  email: z.string().trim().email().toLowerCase(),
  password: z.string().min(1).max(128),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
