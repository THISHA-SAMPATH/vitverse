import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { createHash } from 'crypto';

type RequestLike = Record<string, any>;

// Limit by address + account, so guessing one password or code is slowed down
// without blocking everyone else on the same campus Wi-Fi.
export const trackByAccount = (req: RequestLike) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  return `${req.ip}|${email}`;
};

// Limit by account only, so one inbox cannot be flooded from many addresses.
export const trackByEmail = (req: RequestLike) =>
  typeof req.body?.email === 'string' ? `email|${req.body.email.trim().toLowerCase()}` : `ip|${req.ip}`;

// For routes that need login: limit each signed-in session.
export const trackBySession = (req: RequestLike) => {
  const auth = req.headers?.authorization;
  return auth ? createHash('sha256').update(String(auth)).digest('hex') : `ip|${req.ip}`;
};

/** Turns on the request limits for all HTTP routes. */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    return context.getType() !== 'http';
  }
}
