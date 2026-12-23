// ============================================================================
// USER VERIFICATION ENTITY - Entity for user verification requests
// ============================================================================

import { Entity, PrimaryKey, Property } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { hashToken } from '../token-hash.js';

/**
 * Estados posibles de una solicitud de verificación de usuario
 */
export enum UserVerificationStatus {
  PENDING = 'pending',
  VERIFIED = 'verified',
  EXPIRED = 'expired',
  CANCELLED = 'cancelled',
}

/**
 * Entidad que representa una solicitud de verificación de usuario
 * Este proceso es manual por admin y verifica TODA la información del usuario:
 * DNI, nombre, email, teléfono y dirección
 */
@Entity({ tableName: 'user_verifications' })
export class UserVerification {

  @PrimaryKey()
  id!: number;

  // Legacy non-null column. Manual review has no link or bearer credential.
  @Property({ hidden: true })
  token: string;

  @Property()
  email: string;

  @Property()
  status: UserVerificationStatus = UserVerificationStatus.PENDING;

  @Property()
  expiresAt: Date;

  @Property({ nullable: true })
  verifiedAt?: Date;

  @Property()
  attempts: number = 0;

  @Property()
  maxAttempts: number = 3;

  @Property()
  createdAt: Date = new Date();

  @Property({ onUpdate: () => new Date() })
  updatedAt: Date = new Date();

  /**
   * Crea una nueva solicitud de revisión de perfil
   */
  constructor(email: string, expiresInHours: number = 24) {
    this.token = hashToken(randomUUID());
    this.email = email.toLowerCase().trim();
    this.expiresAt = new Date(Date.now() + (expiresInHours * 60 * 60 * 1000));
  }

  /**
   * Verifica si la solicitud está pendiente y no ha expirado
   */
  isValid(): boolean {
    return this.status === UserVerificationStatus.PENDING && this.expiresAt > new Date();
  }

  /**
   * Marca la verificación como completada
   */
  markAsVerified(): void {
    this.status = UserVerificationStatus.VERIFIED;
    this.verifiedAt = new Date();
  }

  /**
   * Marca la verificación como expirada
   */
  markAsExpired(): void {
    this.status = UserVerificationStatus.EXPIRED;
  }

  /**
   * Cancela la solicitud de verificación
   */
  cancel(): void {
    this.status = UserVerificationStatus.CANCELLED;
  }

  /**
   * Incrementa el contador de intentos
   */
  incrementAttempts(): void {
    this.attempts++;

    // If maximum attempts exceeded, mark as expired
    if (this.attempts >= this.maxAttempts) {
      this.markAsExpired();
    }
  }

  /**
   * Verifica si se pueden hacer más intentos
   */
  canAttempt(): boolean {
    return this.attempts < this.maxAttempts && this.isValid();
  }

  /**
   * DTO para respuestas de API
   */
  toDTO(): UserVerificationDTO {
    return {
      id: this.id,
      email: this.email,
      status: this.status,
      expiresAt: this.expiresAt.toISOString(),
      attempts: this.attempts,
      maxAttempts: this.maxAttempts,
      createdAt: this.createdAt.toISOString(),
      updatedAt: this.updatedAt.toISOString(),
      verifiedAt: this.verifiedAt?.toISOString(),
    };
  }
}

/**
 * DTO para respuestas de API de verificación de usuario
 */
export interface UserVerificationDTO {
  id: number;
  email: string;
  status: UserVerificationStatus;
  expiresAt: string;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  verifiedAt?: string;
}
