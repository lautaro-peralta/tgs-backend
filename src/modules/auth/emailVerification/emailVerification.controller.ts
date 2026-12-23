import { Request, Response } from 'express';
import { LockMode, Reference } from '@mikro-orm/core';
import { orm } from '../../../shared/db/orm.js';
import { ResponseUtil } from '../../../shared/utils/response.util.js';
import logger from '../../../shared/utils/logger.js';
import { EmailVerification, EmailVerificationStatus } from './emailVerification.entity.js';
import { deliverVerification } from './emailVerification.delivery.js';
import { emailService } from '../../../shared/services/email.service.js';
import { cacheService } from '../../../shared/services/cache.service.js';
import { User, Role } from '../user/user.entity.js';
import { hashToken } from '../auth.session.js';

const RESEND_MS = 2 * 60 * 1000;

// All issuers and consumers take the same account lock before touching links.
// The database cooldown also works across API processes and without Redis.
type VerificationTarget =
  | { accountId: string; identifier?: string }
  | { accountId?: never; identifier: string };

async function issueLink({ accountId, identifier }: VerificationTarget) {
  return orm.em.fork().transactional(async tx => {
    const account = accountId !== undefined
      ? { id: accountId }
      : { $or: [{ email: identifier.toLowerCase() }, { username: identifier }] };
    const user = await tx.findOne(User, { ...account, isActive: true }, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
    });
    if (!user) return { state: 'missing' } as const;
    if (accountId && identifier && user.email !== identifier.toLowerCase() && user.username !== identifier) {
      return { state: 'forbidden' } as const;
    }
    if (user.emailVerified) return { state: 'verified' } as const;
    if (user.roles.some(role => role !== Role.USER)) {
      return { state: 'elevated' } as const;
    }

    const pending = { user: user.id, status: EmailVerificationStatus.PENDING };
    const previous = await tx.findOne(EmailVerification, pending, { orderBy: { createdAt: 'DESC' } });
    if (previous?.isValid() && previous.createdAt.getTime() + RESEND_MS > Date.now()) {
      return { state: 'cooldown' } as const;
    }
    await tx.nativeUpdate(EmailVerification, pending, { status: EmailVerificationStatus.EXPIRED });
    const issued = EmailVerification.issue(user);
    tx.persist(issued.record);
    return { state: 'issued', issued, name: user.username } as const;
  });
}

async function sendOwnLink(req: Request, res: Response, resend: boolean) {
  const outcome = await issueLink({ identifier: res.locals.validated.body.email, accountId: req.user!.id });
  switch (outcome.state) {
    case 'missing':
      return ResponseUtil.notFound(res, 'User');
    case 'forbidden':
      return ResponseUtil.error(res, 'You can only verify your own email address', 403, [
        { field: 'email', message: 'Email does not match your account', code: 'EMAIL_OWNERSHIP_VIOLATION' },
      ]);
    case 'verified':
      return ResponseUtil.error(res, 'Your email is already verified', 409, [
        { field: 'email', message: 'Email already verified', code: 'EMAIL_ALREADY_VERIFIED' },
      ]);
    case 'elevated':
      return ResponseUtil.error(res, 'An administrator must verify this account', 409, [
        { field: 'roles', message: 'Administrative verification required', code: 'ALREADY_VERIFIED_USER' },
      ]);
    case 'cooldown':
      return ResponseUtil.error(res, 'Please wait 2 minutes before requesting another link', resend ? 429 : 409, [
        { field: 'cooldown', message: 'Please wait before retrying', code: 'VERIFICATION_COOLDOWN_ACTIVE' },
      ]);
  }
  const emailSent = await deliverVerification(outcome.issued, outcome.name);
  if (resend) {
    return emailSent
      ? ResponseUtil.success(res, 'Verification request resent successfully')
      : ResponseUtil.internalError(res, 'Failed to send verification notification');
  }
  const { record } = outcome.issued;
  return ResponseUtil.created(res, 'User verification request submitted successfully', {
    id: record.id,
    email: record.email,
    expiresAt: record.expiresAt.toISOString(),
    emailSent,
  });
}

export class EmailVerificationController {
  async requestVerification(req: Request, res: Response) {
    return sendOwnLink(req, res, false);
  }

  async resendVerification(req: Request, res: Response) {
    return sendOwnLink(req, res, true);
  }

  async resendVerificationForUnverified(_req: Request, res: Response) {
    const outcome = await issueLink({ identifier: res.locals.validated.body.email });
    if (outcome.state === 'issued') {
      void deliverVerification(outcome.issued, outcome.name)
        .catch(() => logger.warn('Cannot clear undelivered verification link'));
    }
    return ResponseUtil.success(res, 'If the account needs verification, an email will be sent');
  }

  async verifyEmail(_req: Request, res: Response) {
    const tokenHash = hashToken(res.locals.validated.params.token);
    const candidate = await orm.em.fork().findOne(EmailVerification, { tokenHash });
    const userId = candidate?.user?.id;
    if (!userId) return ResponseUtil.notFound(res, 'Verification request');

    const outcome = await orm.em.fork().transactional(async tx => {
      const user = await tx.findOne(User, { id: userId, isActive: true }, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
      });
      if (!user) return { state: 'missing' } as const;

      const link = await tx.findOne(EmailVerification, { tokenHash, user: user.id, email: user.email }, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
      });
      if (!link) return { state: 'missing' } as const;
      if (link.status === EmailVerificationStatus.VERIFIED || user.emailVerified) {
        return { state: 'verified' } as const;
      }
      if (!link.isValid()) {
        link.markAsExpired();
        return { state: 'expired' } as const;
      }

      link.markAsVerified();
      await tx.nativeUpdate(EmailVerification, {
        user: user.id, id: { $ne: link.id }, status: EmailVerificationStatus.PENDING,
      }, { status: EmailVerificationStatus.EXPIRED });
      await tx.populate(user, ['person']);
      user.emailVerified = true;
      user.registrationPending = false;
      user.updateProfileCompleteness();
      return {
        state: 'success',
        email: user.email,
        verifiedAt: link.verifiedAt!.toISOString(),
        name: user.person ? Reference.unwrapReference(user.person).name : undefined,
      } as const;
    });

    if (outcome.state === 'missing') return ResponseUtil.notFound(res, 'Verification request');
    if (outcome.state === 'expired') {
      return ResponseUtil.error(res, 'This verification link has expired. Please request another email.', 400, [
        { field: 'token', message: 'Verification token has expired', code: 'TOKEN_EXPIRED' },
      ]);
    }
    if (outcome.state === 'verified') {
      return ResponseUtil.error(res, 'This email has already been verified', 400, [
        { field: 'email', message: 'Email already verified', code: 'EMAIL_ALREADY_VERIFIED' },
      ]);
    }

    if (outcome.name) {
      await Promise.allSettled([
        emailService.sendWelcomeEmail(outcome.email, outcome.name),
        cacheService.invalidateUserCache(userId),
      ]);
    }
    return ResponseUtil.success(res, 'User verified successfully', {
      email: outcome.email, verifiedAt: outcome.verifiedAt,
    });
  }

  async getVerificationStatus(req: Request, res: Response) {
    const email = res.locals.validated.params.email;
    const user = await orm.em.findOne(User, { id: req.user!.id, email });
    if (!user) return ResponseUtil.forbidden(res, 'You can only look up your own verification status');

    const latest = await orm.em.findOne(EmailVerification, { user: user.id, email }, {
      orderBy: { createdAt: 'DESC' },
    });
    if (!latest && !user.emailVerified) return ResponseUtil.notFound(res, 'Verification request');
    const status = user.emailVerified ? EmailVerificationStatus.VERIFIED
      : latest?.isValid() ? EmailVerificationStatus.PENDING : EmailVerificationStatus.EXPIRED;
    return ResponseUtil.success(res, 'User verification status retrieved', {
      email,
      status,
      verifiedAt: latest?.verifiedAt?.toISOString(),
      expiresAt: latest?.expiresAt.toISOString(),
      createdAt: latest?.createdAt.toISOString(),
    });
  }
}
