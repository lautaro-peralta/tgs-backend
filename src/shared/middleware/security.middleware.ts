// ============================================================================
// SECURITY MIDDLEWARE - Advanced security middleware for protection against common threats
// ============================================================================

import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { Request, Response, NextFunction } from 'express';
import logger from '../utils/logger.js';
import { env } from '../../config/env.js';

/**
 * Helmet security configuration with production standards
 */
export const securityHeaders = helmet({
  // ──────────────────────────────────────────────────────────────────────
  // Content Security Policy (CSP) - XSS Protection
  // ──────────────────────────────────────────────────────────────────────
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'"],
      frameSrc: ["'none'"],
      objectSrc: ["'none'"],
    },
  },

  // ──────────────────────────────────────────────────────────────────────
  // HTTP Strict Transport Security (HSTS) - Forces HTTPS
  // ──────────────────────────────────────────────────────────────────────
  hsts: {
    maxAge: 31536000, // 1 year
    includeSubDomains: true,
    preload: true,
  },

  // ──────────────────────────────────────────────────────────────────────
  // Protection against XSS attacks
  // ──────────────────────────────────────────────────────────────────────
  noSniff: true, // X-Content-Type-Options: nosniff
  xssFilter: true, // X-XSS-Protection

  // ──────────────────────────────────────────────────────────────────────
  // Protection against clickjacking
  // ──────────────────────────────────────────────────────────────────────
  frameguard: {
    action: 'deny' // X-Frame-Options: DENY
  },

  // ──────────────────────────────────────────────────────────────────────
  // Protection against information exposure
  // ──────────────────────────────────────────────────────────────────────
  hidePoweredBy: true, // Hides X-Powered-By
  referrerPolicy: {
    policy: 'strict-origin-when-cross-origin'
  },
});

/**
 * General rate limiting for the API
 */
export const generalRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit of 100 requests per window
  message: {
    success: false,
    message: 'Too many requests from this IP, please try again later',
    code: 'RATE_LIMIT_EXCEEDED',
  },
  standardHeaders: true, // Returns rate limit info in `RateLimit-*` headers
  legacyHeaders: false, // Disables `X-RateLimit-*` headers
  skip: (req: Request) => {
    // Skip rate limiting for health checks
    return req.path === '/health' || req.path.startsWith('/health/');
  },
  handler: (req: Request, res: Response) => {
    logger.warn(
      {
        ip: req.ip,
        userAgent: req.get('User-Agent'),
        route: req.route?.path,
        method: req.method,
      },
      'Rate limit exceeded for general API'
    );

    res.status(429).json({
      success: false,
      message: 'Too many requests from this IP, please try again later',
      code: 'RATE_LIMIT_EXCEEDED',
      requestId: req.requestId,
    });
  },
});

/**
 * Strict rate limiting for authentication
 */
export const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // Only 5 login attempts per window
  message: {
    success: false,
    message: 'Too many authentication attempts, please try again later',
    code: 'AUTH_RATE_LIMIT_EXCEEDED',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  skip: (req: Request) => req.method !== 'POST',
  handler: (req: Request, res: Response) => {
    logger.warn(
      {
        ip: req.ip,
        userAgent: req.get('User-Agent'),
        route: req.route?.path,
      },
      'Authentication rate limit exceeded'
    );

    res.status(429).json({
      success: false,
      message: 'Too many authentication attempts, please try again later',
      code: 'AUTH_RATE_LIMIT_EXCEEDED',
      requestId: req.requestId,
    });
  },
});

export const verificationRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: req => req.method !== 'POST',
  message: {
    success: false,
    message: 'Too many requests, please try again later',
    code: 'AUTH_RATE_LIMIT_EXCEEDED',
  },
});

/**
 * Rate limiting for sensitive operations (admin, bulk creation)
 */
export const sensitiveRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10, // Only 10 sensitive operations per hour
  message: {
    success: false,
    message: 'Too many sensitive operations, please contact support if needed',
    code: 'SENSITIVE_RATE_LIMIT_EXCEEDED',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method),
  handler: (req: Request, res: Response) => {
    logger.warn(
      {
        ip: req.ip,
        userAgent: req.get('User-Agent'),
        route: req.route?.path,
        method: req.method,
      },
      'Sensitive operation rate limit exceeded'
    );

    res.status(429).json({
      success: false,
      message: 'Too many sensitive operations, please contact support if needed',
      code: 'SENSITIVE_RATE_LIMIT_EXCEEDED',
      requestId: req.requestId,
    });
  },
});

export const allowedOrigins = new Set(
  env.ALLOWED_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean),
);

const readOnlyMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export function validateWriteOrigin(req: Request, res: Response, next: NextFunction) {
  if (readOnlyMethods.has(req.method)) {
    return next();
  }

  const origin = req.get('Origin');
  const referer = req.get('Referer');
  let source = origin;
  if (!source && referer) {
    try {
      source = new URL(referer).origin;
    } catch {
      source = 'null';
    }
  }

  if (source ? !allowedOrigins.has(source) : req.get('Sec-Fetch-Site') === 'cross-site') {
    return res.status(403).json({
      success: false,
      message: 'Origin not allowed',
      code: 'ORIGIN_NOT_ALLOWED',
      requestId: req.requestId,
    });
  }

  return next();
}
