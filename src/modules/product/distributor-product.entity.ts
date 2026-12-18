import { Entity, ManyToOne, PrimaryKeyProp, Property, Rel } from '@mikro-orm/core';
import { Distributor } from '../distributor/distributor.entity.js';
import { Product } from './product.entity.js';

/**
 * A product in the catalog of a distributor. It is the pivot table of
 * `Distributor.products`, plus the price that distributor charges.
 */
@Entity({ tableName: 'distributors_products' })
export class DistributorProduct {
  [PrimaryKeyProp]?: ['distributor', 'product'];

  @ManyToOne({ entity: () => Distributor, primary: true, updateRule: 'cascade', deleteRule: 'cascade' })
  distributor!: Rel<Distributor>;

  @ManyToOne({ entity: () => Product, primary: true, updateRule: 'cascade', deleteRule: 'cascade' })
  product!: Rel<Product>;

  /** Empty when the distributor sells at the price of the product. */
  @Property({ type: 'decimal', runtimeType: 'number', precision: 12, scale: 2, nullable: true })
  price?: number | null;
}
