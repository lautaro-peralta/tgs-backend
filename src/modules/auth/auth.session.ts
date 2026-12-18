import { createHash, randomBytes } from 'node:crypto';
import type { EntityManager } from '@mikro-orm/core';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { RefreshToken } from './refreshToken.entity.js';
import { User } from './user/user.entity.js';

const ACCESS_MS = 15 * 60 * 1000;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const cookieOptions = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
};

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function issueSession(tx: EntityManager, req: Request, user: User, familyId: string) {
  const accessToken = jwt.sign(
    { id: user.id, version: user.sessionVersion, familyId },
    env.JWT_SECRET,
    { expiresIn: ACCESS_MS / 1000 },
  );
  const refreshToken = randomBytes(64).toString('hex');
  tx.persist(tx.create(RefreshToken, {
    token: hashToken(refreshToken),
    familyId,
    user,
    expiresAt: new Date(Date.now() + REFRESH_MS),
    ipAddress: req.ip,
    userAgent: req.get('User-Agent'),
    createdAt: new Date(),
    isRevoked: false,
  }));
  return { accessToken, refreshToken };
}

export function setSessionCookies(res: Response, session: ReturnType<typeof issueSession>) {
  return res
    .cookie('access_token', session.accessToken, { ...cookieOptions, maxAge: ACCESS_MS })
    .cookie('refresh_token', session.refreshToken, { ...cookieOptions, maxAge: REFRESH_MS });
}

export function clearSessionCookies(res: Response) {
  return res.clearCookie('access_token', cookieOptions).clearCookie('refresh_token', cookieOptions);
}
