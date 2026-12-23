import { env } from '../../config/env.js';
import { orm } from '../db/orm.js';
import { Role, User } from '../../modules/auth/user/user.entity.js';
import { EmailVerification } from '../../modules/auth/emailVerification/emailVerification.entity.js';
import { RefreshToken } from '../../modules/auth/refreshToken.entity.js';
import logger from '../utils/logger.js';

function pendingRegistrations(daysOld: number) {
  if (!Number.isFinite(daysOld) || daysOld < 1) throw new Error('Invalid account retention period');
  return {
    registrationPending: true,
    emailVerified: false,
    isVerified: false,
    lastLoginAt: null,
    person: null,
    roles: { $eq: [Role.USER] },
    createdAt: { $lt: new Date(Date.now() - daysOld * 86400000) },
  };
}

export class CleanupService {
  async cleanExpiredUnverifiedAccounts(daysOld = 7): Promise<number> {
    if (!env.EMAIL_VERIFICATION_REQUIRED) return 0;
    // The conditional DELETE rechecks the account state after a concurrent login
    // or verification releases its row lock. Links cascade by account ID.
    return orm.em.fork().nativeDelete(User, pendingRegistrations(daysOld));
  }

  async cleanExpiredEmailVerifications(): Promise<number> {
    return orm.em.fork().nativeDelete(EmailVerification, { expiresAt: { $lte: new Date() } });
  }

  async runAllCleanupTasks() {
    const unverifiedAccounts = await this.cleanExpiredUnverifiedAccounts();
    const emailVerifications = await this.cleanExpiredEmailVerifications();
    const em = orm.em.fork();
    const now = new Date();
    // Keep revoked tokens until their original expiry so logout after rotation
    // can still identify the browser's session family.
    const expiredSessions = await em.nativeDelete(RefreshToken, { expiresAt: { $lte: now } });
    const expiredPasswordResets = await em.nativeUpdate(User, {
      passwordResetExpiresAt: { $lte: now },
    }, {
      passwordResetTokenHash: null,
      passwordResetExpiresAt: null,
    });
    const summary = {
      unverifiedAccounts,
      emailVerifications,
      expiredSessions,
      expiredPasswordResets,
      totalCleaned: unverifiedAccounts + emailVerifications + expiredSessions + expiredPasswordResets,
    };
    logger.info(summary, 'Credential cleanup completed');
    return summary;
  }

  async getCleanupStats(daysOld = 7) {
    const em = orm.em.fork();
    const now = new Date();
    return {
      unverifiedAccountsCount: env.EMAIL_VERIFICATION_REQUIRED
        ? await em.count(User, pendingRegistrations(daysOld)) : 0,
      expiredVerificationsCount: await em.count(EmailVerification, { expiresAt: { $lte: now } }),
      expiredSessionsCount: await em.count(RefreshToken, { expiresAt: { $lte: now } }),
      expiredPasswordResetsCount: await em.count(User, { passwordResetExpiresAt: { $lte: now } }),
    };
  }
}

export const cleanupService = new CleanupService();
