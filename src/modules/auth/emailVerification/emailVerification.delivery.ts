import { orm } from '../../../shared/db/orm.js';
import { emailService } from '../../../shared/services/email.service.js';
import logger from '../../../shared/utils/logger.js';
import { EmailVerification, EmailVerificationStatus } from './emailVerification.entity.js';

// Send only after the verification record has committed. A failed delivery must
// not block a retry or invalidate a newer verification sent in the meantime.
export async function deliverVerification(
  { record, token }: ReturnType<typeof EmailVerification.issue>,
  name: string,
): Promise<boolean> {
  try {
    if (await emailService.sendVerificationEmail(record.email, token, name)) return true;
  } catch {
    logger.warn('Verification email delivery failed');
  }
  await orm.em.fork().nativeDelete(EmailVerification, {
    id: record.id,
    tokenHash: record.tokenHash,
    status: EmailVerificationStatus.PENDING,
  });
  return false;
}
