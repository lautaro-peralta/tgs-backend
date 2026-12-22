import { LockMode, UniqueConstraintViolationException } from '@mikro-orm/core';
// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response, NextFunction } from 'express';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';

// ============================================================================
// IMPORTS - Internal modules
// ============================================================================
import { User, Role } from './user/user.entity.js';
import { RefreshToken } from './refreshToken.entity.js';
import { orm } from '../../shared/db/orm.js';
import { registerSchema } from './auth.schema.js';
import { ResponseUtil } from '../../shared/utils/response.util.js';
import logger from '../../shared/utils/logger.js';
import { env } from '../../config/env.js';
import { clearSessionCookies, hashToken, issueSession, setSessionCookies } from './auth.session.js';
import { EmailVerification } from './emailVerification/emailVerification.entity.js';
import { deliverVerification } from './emailVerification/emailVerification.delivery.js';

// ============================================================================
// AUTHENTICATION CONTROLLER
// ============================================================================

/**
 * Handles authentication operations: register, login, and logout
 *
 * Features:
 * - User registration with validation
 * - Login with JWT token generation
 * - Secure cookie-based session management
 * - Password hashing with Argon2
 */
export class AuthController {
  // ──────────────────────────────────────────────────────────────────────────
  // REGISTRATION
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Registers a new user in the system
   *
   * Process:
   * 1. Validates request data with Zod schema
   * 2. Checks for existing username/email
   * 3. Hashes password with Argon2
   * 4. Creates user with default CLIENT role
   * 5. Persists to database
   *
   * @param req - Express request with user data in body
   * @param res - Express response
   * @param next - Express next function for error handling
   * @returns 201 with user data or 409 if username/email exists
   *
   * @example
   * POST /api/auth/register
   * Body: { username: 'john', email: 'john@example.com', password: 'secret123' }
   */
  async register(req: Request, res: Response, next: NextFunction) {
    const em = orm.em.fork();
    const { username, email, password } = registerSchema.parse(req.body);
    try {
      const existing = await em.findOne(User, { $or: [{ username }, { email }] });
      if (existing?.username === username) {
        return ResponseUtil.conflict(res, 'Username is already registered', 'username');
      }
      if (existing) return ResponseUtil.conflict(res, 'Email is already registered', 'email');

      const user = new User(username, email, await argon2.hash(password), [Role.USER]);
      user.registrationPending = env.EMAIL_VERIFICATION_REQUIRED;
      const verification = user.registrationPending ? EmailVerification.issue(user) : null;
      await em.transactional(async tx => {
        tx.persist(user);
        if (verification) tx.persist(verification.record);
      });

      const account = {
        id: user.id,
        username,
        email,
        roles: user.roles,
        emailVerified: false,
        verificationRequired: user.registrationPending,
      };
      if (!verification) {
        return ResponseUtil.created(res, 'User created successfully (demo mode - email verification optional)', {
          ...account,
          mode: 'demo',
          message: 'You can verify your email later if needed',
        });
      }

      const emailSent = await deliverVerification(verification, username).catch(() => {
        logger.warn('Cannot clear undelivered registration link');
        return false;
      });
      return ResponseUtil.created(res, emailSent
        ? 'User created successfully. Please check your email to verify your account.'
        : 'User created successfully. Please request a new verification email.', {
        ...account,
        verificationEmailSent: emailSent,
      });
    } catch (error) {
      // The unique constraints arbitrate concurrent registrations.
      if (error instanceof UniqueConstraintViolationException) {
        return ResponseUtil.conflict(res, 'Username or email is already registered');
      }
      next(error);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // LOGIN
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Authenticates user and creates session
   *
   * Process:
   * 1. Validates credentials (email + password)
   * 2. Verifies password with Argon2
   * 3. Generates JWT access token (1h expiry)
   * 4. Sets secure HTTP-only cookie
   * 5. Returns user data (DTO)
   *
   * @param req - Express request with email and password in body
   * @param res - Express response
   * @param next - Express next function for error handling
   * @returns 200 with user DTO and sets access_token cookie
   *
   * @example
   * POST /api/auth/login
   * Body: { email: 'john@example.com', password: 'secret123' }
   */
  async login(req: Request, res: Response, next: NextFunction) {
    const em = orm.em.fork();

    try {
      // ────────────────────────────────────────────────────────────────────
      // Extract credentials from request
      // ────────────────────────────────────────────────────────────────────
      const { email, password } = req.body;

      // ────────────────────────────────────────────────────────────────────
      // Find user by email OR username for flexible authentication
      // ────────────────────────────────────────────────────────────────────
      const user = await em.findOne(User, {
        $or: [
          { email },
          { username: email } // 'email' field can contain username
        ]
      }, { populate: ['person'] }); // toDTO() reports the personal data

      if (!user?.isActive || !(await argon2.verify(user.password, password))) {
        return ResponseUtil.unauthorized(res, 'Invalid credentials');
      }

      // ────────────────────────────────────────────────────────────────────
      // Verify that email is verified (if enabled)
      // ────────────────────────────────────────────────────────────────────
      if (env.EMAIL_VERIFICATION_REQUIRED && !user.emailVerified) {
        logger.warn('Email verification required for login');
        return res.status(403).json({
          message: 'Email verification required. Please check your email and verify your account before logging in.',
          errors: [
            {
              field: 'emailVerified',
              message: 'Email verification is required to access your account',
              code: 'EMAIL_VERIFICATION_REQUIRED'
            }
          ],
          // Include email so frontend can use it for resending verification
          email: user.email
        });
      }

      const session = await em.fork().transactional(async tx => {
        const current = await tx.findOne(User, { id: user.id, isActive: true }, {
          lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        if (!current || current.password !== user.password ||
            (env.EMAIL_VERIFICATION_REQUIRED && !current.emailVerified)) return null;

        current.registrationPending = false;
        current.lastLoginAt = new Date();
        await tx.populate(current, ['person']);
        return { ...issueSession(tx, req, current, randomUUID()), user: current.toDTO() };
      });
      if (!session) return ResponseUtil.unauthorized(res, 'Invalid credentials');

      setSessionCookies(res, session)
        .json({
          success: true,
          message: 'Login successful',
          data: session.user,
          meta: {
            timestamp: new Date().toISOString(),
            statusCode: 200,
          },
        });
    } catch (err) {
      next(err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // LOGOUT
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Logs out user by clearing authentication cookies and revoking refresh token
   *
   * Process:
   * 1. Revokes refresh token in database
   * 2. Clears access_token and refresh_token cookies
   * 3. Returns success confirmation
   *
   * @param req - Express request
   * @param res - Express response
   * @returns 200 with logout confirmation
   *
   * @example
   * POST /api/auth/logout
   */
  async logout(req: Request, res: Response, next: NextFunction) {
    try {
      const refreshToken = req.cookies.refresh_token;
      if (typeof refreshToken === 'string') {
        await orm.em.fork().transactional(async tx => {
          const token = await tx.findOne(RefreshToken, { token: hashToken(refreshToken) });
          if (!token) return;

          // Refresh and password reset take the same lock before changing sessions.
          await tx.findOne(User, token.user.id, { lockMode: LockMode.PESSIMISTIC_WRITE });
          await tx.nativeUpdate(RefreshToken, {
            user: token.user.id,
            isRevoked: false,
            $or: [{ familyId: token.familyId ?? token.id }, { id: token.id }],
          }, { isRevoked: true, revokedAt: new Date() });
        });
      }
      return clearSessionCookies(res).json({ success: true, message: 'Logout successful' });
    } catch (err) {
      next(err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // REFRESH TOKEN
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Refreshes access token using refresh token
   *
   * Process:
   * 1. Validates refresh token from cookie
   * 2. Checks if token exists and is active in database
   * 3. Generates new access token
   * 4. Optionally rotates refresh token for security
   * 5. Returns new tokens
   *
   * @param req - Express request with refresh_token cookie
   * @param res - Express response
   * @returns 200 with new access token
   *
   * @example
   * POST /api/auth/refresh
   */
  async refresh(req: Request, res: Response, next: NextFunction) {
    try {
      const refreshToken = req.cookies.refresh_token;
      if (typeof refreshToken !== 'string') {
        return ResponseUtil.unauthorized(res, 'Refresh token not found');
      }

      const hashedToken = hashToken(refreshToken);
      const session = await orm.em.fork().transactional(async tx => {
        const candidate = await tx.findOne(RefreshToken, { token: hashedToken });
        if (!candidate) return null;

        const user = await tx.findOne(User, { id: candidate.user.id, isActive: true }, {
          lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        if (!user || (env.EMAIL_VERIFICATION_REQUIRED && !user.emailVerified)) return null;

        const token = await tx.findOne(RefreshToken, { id: candidate.id }, { refresh: true });
        if (!token?.isActive()) return null;

        token.revoke();
        await tx.populate(user, ['person']);
        return { ...issueSession(tx, req, user, token.familyId ?? token.id), user: user.toDTO() };
      });
      if (!session) return ResponseUtil.unauthorized(res, 'Invalid or expired refresh token');

      return setSessionCookies(res, session).json({
        success: true,
        message: 'Token refreshed successfully',
        data: session.user,
        meta: { timestamp: new Date().toISOString(), statusCode: 200 },
      });
    } catch (err) {
      next(err);
    }
  }
}
