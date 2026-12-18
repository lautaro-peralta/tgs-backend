import { LockMode } from '@mikro-orm/core';
// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response, NextFunction } from 'express';
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';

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
import crypto from 'crypto';
import { EmailVerification } from './emailVerification/emailVerification.entity.js';
import { emailService } from '../../shared/services/email.service.js';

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

    try {
      // ────────────────────────────────────────────────────────────────────
      // Validate request data
      // ────────────────────────────────────────────────────────────────────
      const validatedData = registerSchema.parse(req.body);
      const { username, email, password } = validatedData;

      // We will capture data from the transaction block
      const { emailVerificationData, newUserId } = await em.transactional(async (txEm) => {
        // ────────────────────────────────────────────────────────────────────
        // Check for duplicate username
        // ────────────────────────────────────────────────────────────────────
        const existingUsername = await txEm.findOne(User, { username });
        if (existingUsername) {
          throw new Error('USERNAME_ALREADY_REGISTERED');
        }

        // ────────────────────────────────────────────────────────────────────
        // Check for duplicate email with smart reclaim logic
        // ────────────────────────────────────────────────────────────────────
        const existingEmail = await txEm.findOne(User, { email });
        if (existingEmail) {
          // If email is already verified, it's truly taken
          if (existingEmail.emailVerified) {
            throw new Error('EMAIL_ALREADY_REGISTERED');
          }

          // Email exists but is not verified - silently reclaim it by deleting old account
          const accountAge = Date.now() - existingEmail.createdAt.getTime();

          logger.warn({
            email,
            oldUserId: existingEmail.id,
            accountAge: Math.floor(accountAge / 1000 / 60 / 60) + ' hours',
            oldUsername: existingEmail.username
          }, 'Reclaiming email from unverified account');

          try {
            // Delete old email verifications first
            await txEm.nativeDelete(EmailVerification, { email });

            // Delete old user account (and related BasePersonEntity if exists)
            txEm.remove(existingEmail);

            logger.info({
              email,
              oldUserId: existingEmail.id
            }, 'Successfully reclaimed email from unverified account');
          } catch (error: any) {
            logger.error({
              err: error,
              email,
              oldUserId: existingEmail.id
            }, 'Failed to delete old unverified account');
            throw new Error('FAILED_TO_RECLAIM_EMAIL');
          }
        }

        // ────────────────────────────────────────────────────────────────────
        // Hash password securely with Argon2
        // ────────────────────────────────────────────────────────────────────
        const hashedPassword = await argon2.hash(password);

        // ────────────────────────────────────────────────────────────────────
        // Create user entity with default CLIENT role
        // ────────────────────────────────────────────────────────────────────
        const newUser = new User(
          username,
          email,
          hashedPassword,
          [Role.USER]
        );

        txEm.persist(newUser);

        // ────────────────────────────────────────────────────────────────────
        // Email verification preparation
        // ────────────────────────────────────────────────────────────────────
        let txEmailVerificationData: { token: string } | null = null;
        let txNewUserId: string = '';

        if (env.EMAIL_VERIFICATION_REQUIRED) {
          try {
            const emailVerification = new EmailVerification(email);
            txEm.persist(emailVerification);
            
            await txEm.flush();
            
            txEmailVerificationData = { token: emailVerification.token };
            txNewUserId = newUser.id;
          } catch (verificationError) {
             throw new Error('EMAIL_VERIFICATION_CREATION_FAILED');
          }
        } else {
           await txEm.flush();
           txNewUserId = newUser.id;
        }

        return { emailVerificationData: txEmailVerificationData, newUserId: txNewUserId };
      }); // End of transactional block

      // ────────────────────────────────────────────────────────────────────
      // Dispatch emails (post-commit)
      // ────────────────────────────────────────────────────────────────────
      if (env.EMAIL_VERIFICATION_REQUIRED && emailVerificationData) {
        try {
          // Send verification email
          const emailSent = await emailService.sendVerificationEmail(
            email,
            emailVerificationData.token,
            username // Use username as temporary name
          );

          if (emailSent) {
            logger.info({ userId: newUserId!, email }, 'Email verification sent automatically after registration');
          } else {
            logger.warn({ userId: newUserId!, email }, 'Failed to send verification email after registration');
          }

          return ResponseUtil.created(res, 'User created successfully. Please check your email to verify your account.', {
            id: newUserId!,
            username,
            email,
            roles: [Role.USER],
            emailVerified: false,
            verificationRequired: true,
            verificationEmailSent: emailSent,
            // (Note: expiresAt is no longer readily available since we didn't fetch it back, but it's fine to omit or compute)
          });
        } catch (emailErr) {
          logger.error({ err: emailErr, userId: newUserId!, email }, 'Failed to dispatch email after transaction commit');
          return ResponseUtil.created(res, 'User created successfully. Please request email verification manually.', {
            id: newUserId!,
            username,
            email,
            roles: [Role.USER],
            emailVerified: false,
            verificationRequired: true,
            verificationEmailSent: false,
            message: 'Please request email verification manually from your profile',
          });
        }
      } else {
        // DEMO MODE
        logger.info({ userId: newUserId!, email, mode: 'demo' }, 'User created in demo mode - email verification is optional');
        return ResponseUtil.created(res, 'User created successfully (demo mode - email verification optional)', {
          id: newUserId!,
          username,
          email,
          roles: [Role.USER],
          emailVerified: false,
          verificationRequired: false,
          mode: 'demo',
          message: 'You can verify your email later if needed',
        });
      }

    } catch (error: any) {
      if (error.message === 'USERNAME_ALREADY_REGISTERED') {
         return ResponseUtil.conflict(res, 'Username is already registered', 'username');
      }
      if (error.message === 'EMAIL_ALREADY_REGISTERED') {
         return ResponseUtil.conflict(res, 'Email is already registered', 'email');
      }
      if (error.message === 'FAILED_TO_RECLAIM_EMAIL') {
         return ResponseUtil.internalError(res, 'Failed to process registration. Please contact support.');
      }
      if (error.message === 'EMAIL_VERIFICATION_CREATION_FAILED') {
         logger.error({ err: error }, 'Failed to create email verification after registration');
         // We must inform the client that we didn't complete even the user creation properly if this threw inside tx
         return ResponseUtil.internalError(res, 'Failed to process registration.');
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
        logger.warn({
          userId: user.id,
          email: user.email
        }, 'User attempted login without email verification');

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

      // ────────────────────────────────────────────────────────────────────
      // Update last login timestamp
      // ────────────────────────────────────────────────────────────────────
      user.lastLoginAt = new Date();
      await em.flush();

      // ────────────────────────────────────────────────────────────────────
      // Generate JWT access token (short-lived)
      // ────────────────────────────────────────────────────────────────────
      const accessToken = jwt.sign(
        { id: user.id },
        env.JWT_SECRET,
        { expiresIn: '15m' } // 15 minutes
      );

      // ────────────────────────────────────────────────────────────────────
      // Generate refresh token (long-lived)
      // ────────────────────────────────────────────────────────────────────
      const refreshTokenString = crypto.randomBytes(64).toString('hex');
      const hashedRefreshToken = crypto.createHash('sha256').update(refreshTokenString).digest('hex');

      // Store refresh token in database
      const refreshToken = em.create(RefreshToken, {
        token: hashedRefreshToken,
        user: user as any,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
        createdAt: new Date(),
        isRevoked: false,
      });

      await em.persistAndFlush(refreshToken);

      // ────────────────────────────────────────────────────────────────────
      // Set secure HTTP-only cookies and return user data
      // ────────────────────────────────────────────────────────────────────
      res
        .cookie('access_token', accessToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          maxAge: 1000 * 60 * 15, // 15 minutes
        })
        .cookie('refresh_token', refreshTokenString, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
        })
        .json({
          success: true,
          message: 'Login successful',
          data: user.toDTO(),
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
  async logout(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      const refreshTokenString = req.cookies.refresh_token;

      if (refreshTokenString) {
        // Find and revoke the exact matching token (O(1) lookup instead of O(N) Argon2)
        const hashedToken = crypto.createHash('sha256').update(refreshTokenString).digest('hex');
        const token = await em.findOne(RefreshToken, { token: hashedToken });
        
        if (token) {
          token.revoke();
          await em.flush();
        }
      }

      res
        .clearCookie('access_token')
        .clearCookie('refresh_token')
        .json({
          success: true,
          message: 'Logout successful',
          meta: {
            timestamp: new Date().toISOString(),
            statusCode: 200,
          },
        });
    } catch (err) {
      res.clearCookie('access_token').clearCookie('refresh_token').json({
        success: true,
        message: 'Logout successful',
        meta: {
          timestamp: new Date().toISOString(),
          statusCode: 200,
        },
      });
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
  async refresh(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      const refreshTokenString = req.cookies.refresh_token;

      if (!refreshTokenString) {
        return ResponseUtil.unauthorized(res, 'Refresh token not found');
      }

      // ────────────────────────────────────────────────────────────────────
      // Find matching refresh token in database (O(1) SHA-256 lookup)
      // ────────────────────────────────────────────────────────────────────
      const hashedToken = crypto.createHash('sha256').update(refreshTokenString).digest('hex');
      
      const session = await em.transactional(async tx => {
        const validToken = await tx.findOne(RefreshToken, { token: hashedToken }, {
          lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        if (!validToken?.isActive()) return null;

        const user = await tx.findOne(User, { id: validToken.user.id, isActive: true }, {
          populate: ['person'],
        });
        if (!user || (env.EMAIL_VERIFICATION_REQUIRED && !user.emailVerified)) return null;

        const accessToken = jwt.sign({ id: user.id }, env.JWT_SECRET, { expiresIn: '15m' });
        const refreshToken = crypto.randomBytes(64).toString('hex');

        validToken.revoke();
        tx.persist(tx.create(RefreshToken, {
          token: crypto.createHash('sha256').update(refreshToken).digest('hex'),
          user,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          ipAddress: req.ip,
          userAgent: req.get('User-Agent'),
          createdAt: new Date(),
          isRevoked: false,
        }));

        return { user: user.toDTO(), accessToken, refreshToken };
      });

      if (!session) {
        return ResponseUtil.unauthorized(res, 'Invalid or expired refresh token');
      }

      // Set new cookies
      res
        .cookie('access_token', session.accessToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          maxAge: 1000 * 60 * 15, // 15 minutes
        })
        .cookie('refresh_token', session.refreshToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
        })
        .json({
          success: true,
          message: 'Token refreshed successfully',
          data: session.user,
          meta: {
            timestamp: new Date().toISOString(),
            statusCode: 200,
          },
        });
    } catch (err) {
      logger.error({ err }, 'Error refreshing token');
      return ResponseUtil.internalError(res, 'Failed to refresh token', err);
    }
  }
}