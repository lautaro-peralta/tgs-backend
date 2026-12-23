// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response, NextFunction } from 'express';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { Role, User } from './user/user.entity.js';
import { orm } from '../../shared/db/orm.js';
import { env } from '../../config/env.js';
import { RefreshToken } from './refreshToken.entity.js';

declare global {
  namespace Express {
    interface Request {
      user?: { id: string; roles: Role[] };
    }
  }
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.access_token;
  if (!token) {
    return res.status(401).json({ message: 'Not authenticated' });
  }

  let payload: string | JwtPayload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }

  if (typeof payload !== 'object' || typeof payload.id !== 'string') {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }

  const user = await orm.em.findOne(User, { id: payload.id, isActive: true }, {
    fields: ['id', 'roles', 'emailVerified', 'sessionVersion'],
  });

  if (!user || (env.EMAIL_VERIFICATION_REQUIRED && !user.emailVerified) ||
      user.sessionVersion !== (payload.version ?? 0)) {
    return res.status(401).json({ message: 'Invalid session' });
  }

  if (typeof payload.familyId === 'string' && !await orm.em.findOne(RefreshToken, {
    familyId: payload.familyId,
    user: user.id,
    isRevoked: false,
    expiresAt: { $gt: new Date() },
  }, { fields: ['id'] })) {
    return res.status(401).json({ message: 'Invalid session' });
  }

  req.user = { id: user.id, roles: user.roles };
  return next();
}

// ============================================================================
// AUTHORIZATION MIDDLEWARE
// ============================================================================

/**
 * Middleware factory to check user roles against allowed roles
 *
 * Process:
 * 1. Verifies user is authenticated (from authMiddleware)
 * 2. Checks if user has at least one of the allowed roles
 * 3. Grants or denies access based on role match
 *
 * Must be used AFTER authMiddleware in the middleware chain
 *
 * @param allowedRoles - Array of roles permitted to access the resource
 * @returns Express middleware function
 *
 * @example
 * // Allow only ADMIN and MODERATOR roles
 * router.delete('/users/:id',
 *   authMiddleware,
 *   rolesMiddleware([Role.ADMIN, Role.MODERATOR]),
 *   deleteUser
 * );
 *
 * @example
 * // Allow only ADMIN role
 * router.post('/settings',
 *   authMiddleware,
 *   rolesMiddleware([Role.ADMIN]),
 *   updateSettings
 * );
 */
export function rolesMiddleware(allowedRoles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    // ──────────────────────────────────────────────────────────────────────
    // Extract user from request (set by authMiddleware)
    // ──────────────────────────────────────────────────────────────────────
    const user = (req as any).user;

    // ──────────────────────────────────────────────────────────────────────
    // Validate user authentication
    // ──────────────────────────────────────────────────────────────────────
    if (!user || !user.roles) {
      return res.status(401).json({ message: 'Not authenticated' });
    }

    // ──────────────────────────────────────────────────────────────────────
    // Check if user has at least one allowed role
    // ──────────────────────────────────────────────────────────────────────
    const hasRole = user.roles.some((role: Role) =>
      allowedRoles.includes(role)
    );

    // ──────────────────────────────────────────────────────────────────────
    // Grant or deny access based on role match
    // ──────────────────────────────────────────────────────────────────────
    if (!hasRole) {
      return res.status(403).json({
        message: 'You do not have permission to access this resource',
      });
    }

    next();
  };
}

// ============================================================================
// RE-EXPORTS - Profile Completeness Middlewares
// ============================================================================

/**
 * Re-export profile completeness middlewares for convenience
 * See profile-completeness.middleware.ts for full documentation
 */
export {
  requireProfileCompleteness,
  requireActionPermission,
  requireClientCanPurchase,
} from '../../shared/middleware/profile-completeness.middleware.js';
