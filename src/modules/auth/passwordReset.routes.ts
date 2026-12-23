import { randomBytes } from 'node:crypto';
import { LockMode } from '@mikro-orm/core';
import argon2 from 'argon2';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { orm } from '../../shared/db/orm.js';
import { validateWithSchema } from '../../shared/middleware/validation.middleware.js';
import { emailSchema, passwordSchema } from '../../shared/schemas/common.schema.js';
import { emailService } from '../../shared/services/email.service.js';
import logger from '../../shared/utils/logger.js';
import { clearSessionCookies, hashToken } from './auth.session.js';
import { RefreshToken } from './refreshToken.entity.js';
import { User } from './user/user.entity.js';

const RESET_MINUTES = 30;
const RESET_MS = RESET_MINUTES * 60 * 1000;
const RESEND_MS = 5 * 60 * 1000;
const tokenSchema = z.string().regex(/^[0-9a-f]{64}$/);
const requestSchema = z.object({ email: emailSchema });
const validateSchema = z.object({ token: tokenSchema });
const resetSchema = validateSchema.extend({ newPassword: passwordSchema });

export const passwordResetRouter = Router();

/**
 * @swagger
 * /api/password-reset/request:
 *   post:
 *     tags: [Auth]
 *     summary: Request a password reset email for a verified account
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, format: email }
 *     responses:
 *       202:
 *         description: Request accepted
 *       503:
 *         description: Email recovery is unavailable
 */
passwordResetRouter.post('/request', validateWithSchema({ body: requestSchema }), async (_req, res) => {
  const frontendUrl = env.FRONTEND_URL ?? (env.NODE_ENV === 'production' ? undefined : 'http://localhost:4200');
  if (!frontendUrl || !emailService.isAvailable()) {
    return res.status(503).json({ success: false, code: 'RESET_UNAVAILABLE' });
  }

  const { email } = res.locals.validated.body as z.infer<typeof requestSchema>;
  const token = randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const recipient = await orm.em.fork().transactional(async tx => {
    const user = await tx.findOne(User, { email, isActive: true, emailVerified: true }, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
    });
    if (!user) return null;

    const now = Date.now();
    if (user.passwordResetExpiresAt &&
        user.passwordResetExpiresAt.getTime() > now + RESET_MS - RESEND_MS) return null;

    user.passwordResetTokenHash = tokenHash;
    user.passwordResetExpiresAt = new Date(now + RESET_MS);
    return user.email;
  });

  if (recipient) {
    const link = new URL('/reset-password', frontendUrl);
    link.hash = new URLSearchParams({ token }).toString();
    void (async () => {
      try {
        if (await emailService.sendPasswordResetEmail(recipient, link.href, RESET_MINUTES)) return;
      } catch {
        logger.warn('Password recovery email task failed');
      }
      await orm.em.fork().nativeUpdate(User, { passwordResetTokenHash: tokenHash }, {
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null,
      });
    })().catch(() => logger.error('Failed to clear an undelivered password recovery link'));
  }

  return res.status(202).json({ success: true });
});

/**
 * @swagger
 * /api/password-reset/validate:
 *   post:
 *     tags: [Auth]
 *     summary: Check a password reset link
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token]
 *             properties:
 *               token: { type: string }
 *     responses:
 *       200:
 *         description: Token validity and status
 */
passwordResetRouter.post('/validate', validateWithSchema({ body: validateSchema }), async (_req, res) => {
  const { token } = res.locals.validated.body as z.infer<typeof validateSchema>;
  const user = await orm.em.findOne(User, {
    passwordResetTokenHash: hashToken(token), isActive: true, emailVerified: true,
  }, { fields: ['passwordResetExpiresAt'] });
  const status = !user?.passwordResetExpiresAt ? 'invalid'
    : user.passwordResetExpiresAt.getTime() <= Date.now() ? 'expired' : 'valid';
  return res.json({ success: true, data: { status, isValid: status === 'valid' } });
});

/**
 * @swagger
 * /api/password-reset/reset:
 *   post:
 *     tags: [Auth]
 *     summary: Set a new password and revoke existing sessions
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, newPassword]
 *             properties:
 *               token: { type: string }
 *               newPassword: { type: string, format: password }
 *     responses:
 *       200:
 *         description: Password updated
 *       400:
 *         description: Invalid token or password
 */
passwordResetRouter.post('/reset', validateWithSchema({ body: resetSchema }), async (_req, res) => {
  const { token, newPassword } = res.locals.validated.body as z.infer<typeof resetSchema>;
  const filter = {
    passwordResetTokenHash: hashToken(token),
    isActive: true,
    emailVerified: true,
  };
  const candidate = await orm.em.findOne(User, filter, { fields: ['passwordResetExpiresAt'] });
  if (!candidate?.passwordResetExpiresAt) {
    return res.status(400).json({ success: false, code: 'TOKEN_INVALID' });
  }
  if (candidate.passwordResetExpiresAt.getTime() <= Date.now()) {
    return res.status(400).json({ success: false, code: 'TOKEN_EXPIRED' });
  }

  const password = await argon2.hash(newPassword);
  const updated = await orm.em.fork().transactional(async tx => {
    const user = await tx.findOne(User, filter, { lockMode: LockMode.PESSIMISTIC_WRITE });
    if (!user?.passwordResetExpiresAt || user.passwordResetExpiresAt.getTime() <= Date.now()) return false;

    user.password = password;
    user.passwordResetTokenHash = undefined;
    user.passwordResetExpiresAt = undefined;
    user.sessionVersion++;
    await tx.nativeUpdate(RefreshToken, { user: user.id, isRevoked: false }, {
      isRevoked: true, revokedAt: new Date(),
    });
    return true;
  });
  if (!updated) return res.status(400).json({ success: false, code: 'TOKEN_INVALID' });
  return clearSessionCookies(res).json({ success: true });
});
