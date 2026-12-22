// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import {
  Entity,
  Reference,
  Property,
  OneToMany,
  ManyToOne,
  Collection,
  Cascade,
  Ref,
  Loaded,
} from '@mikro-orm/core';

// ============================================================================
// IMPORTS - Internal modules
// ============================================================================
import { BaseObjectEntity } from '../../shared/base.object.entity.js';
import { Client } from '../client/client.entity.js';
import { Detail } from './detail.entity.js';
import { Authority } from '../../modules/authority/authority.entity.js';
import { Distributor } from '../distributor/distributor.entity.js';

// ============================================================================
// ENTITY - Sale
// ============================================================================
/**
 * Represents a Sale entity in the system.
 * This entity is mapped to the 'sales' table in the database.
 *
 * @class Sale
 * @extends {BaseObjectEntity}
 */
@Entity({ tableName: 'sales' })
export class Sale extends BaseObjectEntity {
  // ──────────────────────────────────────────────────────────────────────────
  // Properties
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * The description of the sale.
   *
   * @type {string | undefined}
   */
  @Property({ nullable: true })
  description?: string;

  /**
   * The date of the sale.
   *
   * @type {Date}
   */
  @Property({ type: Date })
  saleDate!: Date;

  /**
   * The total amount of the sale.
   *
   * @type {number}
   */
  @Property({ type: 'decimal', precision: 12, scale: 2 })
  saleAmount!: number;

  // ──────────────────────────────────────────────────────────────────────────
  // Relationships
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * The distributor associated with the sale (required).
   *
   * @type {(Ref<Distributor> | Loaded<Distributor>)}
   */
  @ManyToOne({ entity: () => Distributor, nullable: false })
  distributor!: Ref<Distributor> | Loaded<Distributor>;

  /**
   * The client who made the purchase.
   *
   * @type {(Ref<Client> | Loaded<Client> | undefined)}
   */
  @ManyToOne({ entity: () => Client, nullable: true })
  client?: Ref<Client> | Loaded<Client>;

  /**
   * The details of the sale.
   *
   * @type {Collection<Detail>}
   */
  @OneToMany({
    entity: () => Detail,
    mappedBy: 'sale',
    cascade: [Cascade.ALL],
    orphanRemoval: true,
  })
  details = new Collection<Detail>(this);

  /**
   * The authority associated with the sale.
   *
   * @type {(Ref<Authority> | Loaded<Authority> | undefined)}
   */
  @ManyToOne({ entity: () => Authority, nullable: true })
  authority?: Ref<Authority> | Loaded<Authority>;

  // ──────────────────────────────────────────────────────────────────────────
  // DTO (Data Transfer Object) Methods
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Converts the Sale entity to a Data Transfer Object (DTO).
   *
   * @returns {object} The sale DTO.
   */
  toDTO(audience: 'staff' | 'buyer' = 'staff') {
    const distributor = Reference.unwrapReference(this.distributor);
    const client = this.client && Reference.unwrapReference(this.client);
    const authority = this.authority && Reference.unwrapReference(this.authority);
    const staff = audience === 'staff';
    return {
      id: this.id,
      description: this.description || null,
      date: this.saleDate.toISOString(),
      amount: this.saleAmount,
      details: this.details.isInitialized()
        ? this.details.getItems().map((d) => d.toDTO())
        : [],
      client: client ? { name: client.name, ...(staff && { dni: client.dni }) } : null,
      authority: staff && authority ? { name: authority.name, dni: authority.dni } : null,
      distributor: {
        publicId: distributor.id,
        name: distributor.name,
        ...(staff && { dni: distributor.dni }),
        zone: distributor.zone ? { id: distributor.zone.id, name: distributor.zone.name } : null,
      },
    };
  }
}