// ============================================================================
// EMAIL VERIFICATION ENTITY - Entity for automatic email verification
// ============================================================================

import { Entity, ManyToOne, PrimaryKey, Property } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { hashToken } from '../token-hash.js';
import { User } from '../user/user.entity.js';

/**
 * Estados posibles de una verificación de email
 */
export enum EmailVerificationStatus {
  PENDING = 'pending',
  VERIFIED = 'verified',
  EXPIRED = 'expired',
}

/**
 * Entidad que representa una verificación automática de email
 * Este es el sistema clásico de "click en el link del email"
 * Es DIFERENTE de la verificación de usuario (manual por admin en userVerification)
 */
@Entity({ tableName: 'email_verifications' })
export class EmailVerification {

  @PrimaryKey()
  id!: number;

  @Property({ fieldName: 'token', hidden: true, index: true })
  tokenHash: string;

  @ManyToOne({ entity: () => User, nullable: true, hidden: true, deleteRule: 'cascade' })
  user?: User;

  @Property()
  email: string;

  @Property()
  status: EmailVerificationStatus = EmailVerificationStatus.PENDING;

  @Property()
  expiresAt: Date;

  @Property({ nullable: true })
  verifiedAt?: Date;

  @Property()
  createdAt: Date = new Date();

  constructor(user: User, token: string) {
    this.user = user;
    this.tokenHash = hashToken(token);
    this.email = user.email;
    this.expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  }

  static issue(user: User) {
    const token = randomUUID();
    return { record: new EmailVerification(user, token), token };
  }

  /**
   * Verifica si el token es válido y no ha expirado
   */
  isValid(): boolean {
    return this.status === EmailVerificationStatus.PENDING && this.expiresAt > new Date();
  }

  /**
   * Marca la verificación como completada
   */
  markAsVerified(): void {
    this.status = EmailVerificationStatus.VERIFIED;
    this.verifiedAt = new Date();
  }

  /**
   * Marca la verificación como expirada
   */
  markAsExpired(): void {
    this.status = EmailVerificationStatus.EXPIRED;
  }
}

