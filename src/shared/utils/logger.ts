// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import pino from 'pino';

const production = process.env.NODE_ENV === 'production';
const allowedFields = new Set([
  'requestId', 'method', 'route', 'status', 'statusCode', 'duration', 'errorType',
  'code', 'count', 'taskCount', 'userId', 'roleRequestId', 'requestedRole',
  'unverifiedAccounts', 'emailVerifications', 'expiredSessions', 'expiredPasswordResets', 'totalCleaned',
]);

// Only emit operational metadata. Never serialize entire ORM objects or exceptions.
export function logFields(data: Record<string, unknown>) {
  const fields = Object.entries(data).filter(([key, value]) =>
    allowedFields.has(key) && ['number', 'string', 'boolean'].includes(typeof value));
  if (data.err instanceof Error) fields.push(['errorType', data.err.name]);
  return Object.fromEntries(fields);
}


// ============================================================================
// TYPE AUGMENTATION - Express
// ============================================================================

/**
 * Extends Express Request and Response interfaces to support
 * request tracking and performance monitoring
 */
declare global {
  namespace Express {
    interface Request {
      requestId?: string;
    }
    interface Response {
      responseTime?: number;
    }
  }
}

// ============================================================================
// LOGGER CONFIGURATION
// ============================================================================

/**
 * Pino logger instance with custom configuration
 *
 * Features:
 * - Configurable log levels via LOG_LEVEL env var
 * - Request/Response serialization with sensitive data redaction
 * - Pretty printing in development, structured stdout for the production log collector
 * - Automatic PID, hostname, and service name binding
 */
const logger = pino(
  {
    // ──────────────────────────────────────────────────────────────────────
    // Base configuration
    // ──────────────────────────────────────────────────────────────────────
    level: process.env.LOG_LEVEL ?? 'info',

    // ──────────────────────────────────────────────────────────────────────
    // Output formatters
    // ──────────────────────────────────────────────────────────────────────
    formatters: {
      log: logFields,
      // Format log level as uppercase
      level: (label: string) => ({ level: label.toUpperCase() }),

      // Add service metadata to all logs
      bindings: (bindings: pino.Bindings) => ({
        pid: bindings.pid,
        hostname: bindings.hostname,
        service: process.env.SERVICE_NAME ?? 'api',
      }),
    },
  },
  production ? process.stdout : pino.transport({
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'SYS:standard',
      ignore: 'pid,hostname',
      messageFormat: '{requestId} {levelname} - {msg}',
    },
  })
);

export default logger;
