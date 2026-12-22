import express, { NextFunction, Request, Response, Router } from 'express';
import { AppError } from '../../middleware/errorHandler';
import {
  paymentWebhookSchema,
  processPaymentWebhook,
  verifyWebhookSignature,
} from './payments.service';

export const paymentsRouter = Router();

// Mounted BEFORE global express.json() so HMAC-SHA256 verifies exact raw bytes.
paymentsRouter.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!Buffer.isBuffer(req.body)) {
        throw new AppError(400, 'INVALID_BODY', 'Webhook expects raw application/json payload');
      }

      verifyWebhookSignature(req.body, req.header('X-Signature'));

      let json: unknown;
      try {
        json = JSON.parse(req.body.toString('utf8'));
      } catch {
        throw new AppError(400, 'INVALID_JSON', 'Malformed JSON body');
      }

      const parsed = paymentWebhookSchema.safeParse(json);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload', parsed.error.flatten());
      }

      const result = await processPaymentWebhook(parsed.data);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);
