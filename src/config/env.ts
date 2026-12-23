import { config } from 'dotenv';
import { z } from 'zod';

// Load .env file only in development/test, not in production
// In production (Render, etc.), variables are already in process.env
const nodeEnv = process.env.NODE_ENV ?? 'development';
if (nodeEnv !== 'production') {
  config({ path: `.env.${nodeEnv}` });
}

// Detect if running in Docker container
const isDocker = process.env.DOCKER_CONTAINER === 'true';

// Let Zod reject typos instead of silently disabling security controls.
function parseBoolean(value: unknown, defaultValue: boolean): unknown {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'string') return value;
  switch (value.trim().toLowerCase()) {
    case 'true':
    case '1': return true;
    case 'false':
    case '0': return false;
    default: return value;
  }
}

function httpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.hostname.includes('*');
  } catch {
    return false;
  }
}

export const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),
  PORT: z.coerce.number().default(3000),

  // Database Configuration (PostgreSQL) - Docker-aware defaults
  DB_HOST: z.string().default(isDocker ? 'postgres' : 'localhost'),
  DB_PORT: z.coerce.number().default(5432), // PostgreSQL uses port 5432
  DB_USER: z.string().default('postgres'),
  DB_PASSWORD: z.string().default('postgres'),
  DB_NAME: z.string().default('tpdesarrollo'),

  // JWT Secret - Must be at least 32 characters
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('15m'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // Security Configuration
  ALLOWED_ORIGINS: z.string().default(isDocker ? 'http://localhost:3000,http://localhost:4200' : 'http://localhost:4200,http://localhost:3000'),
  TRUST_PROXY: z.preprocess((val) => parseBoolean(val, isDocker), z.boolean()),
  ENABLE_SECURITY_HEADERS: z.preprocess((val) => parseBoolean(val, true), z.boolean()),
  ENABLE_RATE_LIMITING: z.preprocess((val) => parseBoolean(val, true), z.boolean()),
  SECURITY_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('warn'),

  // Redis Configuration (Docker-aware)
  REDIS_HOST: z.string().default(isDocker ? 'redis' : 'localhost').optional(),
  REDIS_PORT: z.coerce.number().default(6379).optional(),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_DB: z.coerce.number().default(0).optional(),

  // Redis availability flag
  REDIS_ENABLED: z.preprocess((val) => parseBoolean(val, false), z.boolean()), // Disabled by default, enable explicitly

  // CORS Configuration
  CORS_MAX_AGE: z.coerce.number().default(86400), // 24 hours

  // Email Service (SMTP) Configuration - Development with Mailtrap
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_SECURE: z.preprocess((val) => val !== undefined ? parseBoolean(val, false) : undefined, z.boolean().optional()),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().email().optional(),

  // SendGrid Configuration - Production
  SENDGRID_API_KEY: z.string().optional(),
  SENDGRID_FROM: z.string().email().optional(),

  // Frontend URL (for email links)
  FRONTEND_URL: z.url().optional(),

  // Optional only in development and automated tests
  // Note: Using z.boolean() instead of z.coerce.boolean() because coerce converts 'false' string to true
  EMAIL_VERIFICATION_REQUIRED: z.preprocess(
    (val) => parseBoolean(val, true),
    z.boolean()
  ),
}).superRefine((config, ctx) => {
  if (config.NODE_ENV !== 'production') return;
  const requireSetting = (key: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [key], message });
  for (const key of ['ENABLE_SECURITY_HEADERS', 'ENABLE_RATE_LIMITING', 'EMAIL_VERIFICATION_REQUIRED'] as const) {
    if (!config[key]) requireSetting(key, 'Must be enabled in production');
  }
  const origins = config.ALLOWED_ORIGINS.split(',').map(origin => origin.trim());
  if (!origins.every(httpsOrigin)) {
    requireSetting('ALLOWED_ORIGINS', 'Use explicit HTTPS origins without paths or wildcards');
  }
  if (!config.FRONTEND_URL || !httpsOrigin(config.FRONTEND_URL) || !origins.includes(config.FRONTEND_URL)) {
    requireSetting('FRONTEND_URL', 'Use an HTTPS origin from ALLOWED_ORIGINS');
  }
});

export const env = envSchema.parse(process.env);
