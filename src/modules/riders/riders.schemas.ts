import { z } from 'zod';

export const riderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const acceptOfferParamSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export const riderLocationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
