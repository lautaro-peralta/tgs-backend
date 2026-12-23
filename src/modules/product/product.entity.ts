// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import {
  Entity,
  Property,
  ManyToMany,
  OneToMany,
  Collection,
} from '@mikro-orm/core';

// ============================================================================
// IMPORTS - Internal modules
// ============================================================================
import { BaseObjectEntity } from '../../shared/base.object.entity.js';
import { Distributor } from '../distributor/distributor.entity.js';
import { DistributorProduct } from './distributor-product.entity.js';
import { Detail } from '../sale/detail.entity.js';

// ============================================================================
// ENTITY - Product
// ============================================================================
/**
 * Represents a Product entity in the system.
 * This entity is mapped to the 'products' table in the database.
 *
 * @class Product
 * @extends {BaseObjectEntity}
 */
@Entity({ tableName: 'products' })
export class Product extends BaseObjectEntity {
  // ──────────────────────────────────────────────────────────────────────────
  // Properties
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * The description of the product.
   *
   * @type {string}
   */
  @Property()
  description!: string;

  @Property()
  detail?: string;

  /**
   * The price of the product.
   *
   * @type {number}
   */
  @Property({ type: 'decimal', precision: 12, scale: 2 })
  price!: number;

  /**
   * The stock quantity of the product.
   *
   * @type {number}
   */
  @Property()
  stock!: number;

  /**
   * Indicates if the product is illegal.
   *
   * @type {boolean}
   */
  @Property({ default: false })
  isIllegal: boolean = false;

  /**
   * URL of the product image stored in UploadThing.
   * This is the public URL used to display the image.
   *
   * @type {string}
   */
  @Property({ nullable: true })
  imageUrl?: string;

  /**
   * UploadThing file key for the product image.
   * This key is required to delete the image from UploadThing storage.
   *
   * @type {string}
   */
  @Property({ nullable: true })
  imageKey?: string;

  // ──────────────────────────────────────────────────────────────────────────
  // Relationships
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Collection of distributors associated with this product.
   * This defines the inverse side of a many-to-many relationship with the Distributor entity.
   *
   * @type {Collection<Distributor>}
   */
  @ManyToMany({ entity: () => Distributor, mappedBy: (d) => d.products })
  distributors = new Collection<Distributor>(this);

  /** The same distributors, with the price each one charges. */
  @OneToMany({ entity: () => DistributorProduct, mappedBy: 'product' })
  offers = new Collection<DistributorProduct>(this);

  /**
   * Collection of sale details associated with this product.
   * This defines a one-to-many relationship with the Detail entity.
   *
   * @type {Collection<Detail>}
   */
  @OneToMany({ entity: () => Detail, mappedBy: 'product' })
  details = new Collection<Detail>(this);

  // ──────────────────────────────────────────────────────────────────────────
  // Constructor
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Creates an instance of Product.
   *
   * @param {number} price - The price of the product.
   * @param {number} stock - The stock quantity of the product.
   * @param {string} description - The description of the product.
   * @param {boolean} isIllegal - Whether the product is illegal.
   */
  constructor(
    price: number,
    stock: number,
    description: string,
    isIllegal: boolean
  ) {
    super();
    this.price = price;
    this.stock = stock;
    this.description = description;
    this.isIllegal = isIllegal;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // DTO (Data Transfer Object) Methods
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Converts the Product entity to a Data Transfer Object (DTO).
   *
   * @returns {object} The product DTO.
   */
  toDTO(includeDistributorDni = false) {
    return {
      id: this.id,
      description: this.description,
      price: this.price,
      detail: this.detail,
      stock: this.stock,
      isIllegal: this.isIllegal,
      imageUrl: this.imageUrl,
      distributorsCount: this.distributors.isInitialized()
        ? this.distributors.length
        : undefined,
      detailsCount: this.details.isInitialized()
        ? this.details.length
        : undefined,
      distributors: this.distributors.isInitialized()
        ? this.distributors.getItems().map(d => ({
            publicId: d.id,
            ...(includeDistributorDni ? { dni: d.dni } : {}),
            name: d.name,
            price: this.offers.isInitialized()
              ? this.offers.getItems().find((o) => o.distributor === d)?.price ?? this.price
              : undefined,
            zone: d.zone ? {
              id: d.zone.id,
              name: d.zone.name,
              isHeadquarters: d.zone.isHeadquarters,
            } : null,
          }))
        : undefined,
    };
  }
}
