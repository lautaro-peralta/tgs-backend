// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response } from 'express';
import { SqlEntityManager, Populate } from '@mikro-orm/postgresql';
import { EntityManager, LockMode, Reference } from '@mikro-orm/core';
import { orm } from '../../shared/db/orm.js';
import { ResponseUtil } from '../../shared/utils/response.util.js';
import { searchEntityWithPagination } from '../../shared/utils/search.util.js';
import { validateQueryParams, validateBusinessRules } from '../../shared/middleware/validation.middleware.js';
import logger from '../../shared/utils/logger.js';
import { Sale } from './sale.entity.js';
import { Client } from '../client/client.entity.js';
import { Distributor } from '../distributor/distributor.entity.js';
import { BasePersonEntity } from '../../shared/base.person.entity.js';
import { Product } from '../product/product.entity.js';
import { DistributorProduct } from '../product/distributor-product.entity.js';
import { Detail } from './detail.entity.js';
import { Authority } from '../authority/authority.entity.js';
import { Bribe } from '../bribe/bribe.entity.js';
import { type CreateSale, searchSalesSchema } from './sale.schema.js';
import { User, Role } from '../auth/user/user.entity.js';
import type { SalesFilters } from '../../shared/types/common.types.js';
import { Partner } from '../partner/partner.entity.js';
import { BadRequestError, ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/custom-errors.js';
import { routeParam } from '../../shared/utils/route-param.util.js';


type SalesScope = { distributor?: string; authority?: string };

async function salesScope(em: EntityManager, user: Request['user']): Promise<SalesScope> {
  if (!user) throw new ForbiddenError();

  const { id, roles } = user;
  if (roles.includes(Role.ADMIN)) return {};

  // Operational roles restrict the results even when combined with a partner role.
  const scope: SalesScope = {};
  if (roles.includes(Role.DISTRIBUTOR)) {
    const profile = await em.findOne(Distributor, { user: id }, { fields: ['id'] });
    if (!profile) throw new ForbiddenError();
    scope.distributor = profile.id;
  }
  if (roles.includes(Role.AUTHORITY)) {
    const profile = await em.findOne(Authority, { user: id }, { fields: ['id'] });
    if (!profile) throw new ForbiddenError();
    scope.authority = profile.id;
  }
  if (scope.distributor || scope.authority) return scope;

  // Partners use company-wide sales in monthly reviews and client reports.
  if (roles.includes(Role.PARTNER) && await em.findOne(Partner, { user: id }, { fields: ['id'] })) {
    return {};
  }
  throw new ForbiddenError();
}

async function resolveClient(
  em: EntityManager, user: User, distributor: Distributor, order: CreateSale,
): Promise<Client> {
  if (!user.person || !user.canPurchase()) {
    throw new ForbiddenError('Complete your profile and verify your account before buying.');
  }
  const person = Reference.unwrapReference(user.person);
  const forAnotherClient = order.clientDni !== undefined && order.clientDni !== person.dni;
  if (forAnotherClient) {
    const isSeller = user.roles.includes(Role.DISTRIBUTOR) && distributor.user?.id === user.id;
    if (!user.roles.includes(Role.ADMIN) && !isSeller) throw new ForbiddenError();
  }

  const dni = order.clientDni ?? person.dni;
  const client = await em.findOne(Client, { dni }, { lockMode: LockMode.PESSIMISTIC_WRITE });
  if (client) {
    if (forAnotherClient || client.user?.id === user.id) return client;
    // Only recover unlinked records for a verified profile with both identifiers.
    if (client.user || !user.emailVerified || client.email !== user.email) throw new ForbiddenError();
    client.user = Reference.create(user);
    return client;
  }

  let source = forAnotherClient ? await em.findOne(BasePersonEntity, { dni }) : person;
  if (!source) {
    if (!order.person) throw new BadRequestError('Personal information is required for a new client');
    source = em.create(BasePersonEntity, {
      dni,
      name: order.person.name,
      email: order.person.email,
      address: order.person.address ?? '-',
      phone: order.person.phone ?? '-',
    });
    em.persist(source);
  }
  const customer = em.create(Client, {
    dni,
    name: source.name,
    email: source.email,
    phone: source.phone,
    address: source.address,
    user: forAnotherClient ? undefined : Reference.create(user),
  });
  em.persist(customer);
  return customer;
}

// Lock products in a consistent order before taking the matching offer locks.
// Every order is priced and checked in full before applying stock changes.
async function addSaleDetails(em: EntityManager, sale: Sale, distributor: Distributor, details: CreateSale['details']) {
  const quantities = new Map<number, number>();
  for (const { productId, quantity } of details) {
    const combined = (quantities.get(productId) ?? 0) + quantity;
    if (combined > 1000) throw new BadRequestError('Quantity cannot exceed 1000 units per product');
    quantities.set(productId, combined);
  }
  const ids = [...quantities.keys()];
  const products = await em.find(Product, { id: { $in: ids } }, {
    orderBy: { id: 'asc' }, lockMode: LockMode.PESSIMISTIC_WRITE,
  });
  const offers = await em.find(DistributorProduct, { distributor, product: { $in: ids } }, {
    lockMode: LockMode.PESSIMISTIC_READ,
  });
  const offersByProduct = new Map(offers.map(offer => [offer.product.id, offer]));
  if (products.length !== ids.length) throw new BadRequestError('Unknown product');

  let totalCents = 0;
  let illegalCents = 0;
  for (const product of products) {
    const offer = offersByProduct.get(product.id);
    if (!offer) throw new BadRequestError('Distributor does not offer the requested product');
    const quantity = quantities.get(product.id)!;
    if (product.stock < quantity) throw new BadRequestError('Insufficient stock for product');
    const subtotalCents = Math.round((offer.price ?? product.price) * 100) * quantity;
    totalCents += subtotalCents;
    if (product.isIllegal) illegalCents += subtotalCents;
    sale.details.add(em.create(Detail, { product, quantity, sale, subtotal: subtotalCents / 100 }));
  }
  sale.saleAmount = totalCents / 100;
  const errors = validateBusinessRules('sale', 'create', sale);
  if (errors.length > 0) throw new ValidationError('Business rule validation failed', errors);
  for (const line of sale.details) line.product.stock -= line.quantity;
  return illegalCents / 100;
}

// ============================================================================
// CONTROLLER - Sale
// ============================================================================

/**
 * Controller for handling sale-related operations.
 * @class SaleController
 */
export class SaleController {

  // ──────────────────────────────────────────────────────────────────────────
  // SEARCH & FILTER METHODS
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Search sales with multiple criteria.
   *
   * Query params:
   * - q: string (min 2 chars) - Search by client, distributor, or zone name
   * - by: 'client' | 'distributor' | 'zone' - Field to search (required if q is provided)
   * - date: ISO 8601 date - Filter by sale date
   * - type: 'exact' | 'before' | 'after' | 'between' - Date search type (required if date is provided)
   * - endDate: ISO 8601 date - End date (only for type='between')
   * - page: number (default: 1) - Page number
   * - limit: number (default: 10, max: 100) - Items per page
   */
  async searchSales(req: Request, res: Response) {
    const em = orm.em.fork();

    // Validate query params
    const validated = validateQueryParams(req, res, searchSalesSchema);
    if (!validated) return; // Validation failed, response already sent

    const scope = await salesScope(em, req.user);

    return searchEntityWithPagination(req, res, Sale, {
      entityName: 'sale',
      em,
      searchFields: (() => {
        const { by } = validated;
        switch (by) {
          case 'client': return 'client.name';
          case 'distributor': return 'distributor.name';
          case 'zone': return 'distributor.zone.name';
          default: return 'client.name';
        }
      })(),
      buildFilters: () => {
        const { date, type, endDate } = validated;
        // Search filters are merged at the root, so keep authorization in a separate AND clause.
        const filters: SalesFilters = { $and: [scope] };

        // Filter by date (already validated by Zod)
        if (date && type) {
          const parsedDate = new Date(date);
          const startOfDay = new Date(parsedDate);
          startOfDay.setHours(0, 0, 0, 0);
          const endOfDay = new Date(parsedDate);
          endOfDay.setHours(23, 59, 59, 999);

          switch (type) {
            case 'exact':
              filters.saleDate = { $gte: startOfDay, $lte: endOfDay };
              break;
            case 'before':
              filters.saleDate = { $lte: endOfDay };
              break;
            case 'after':
              filters.saleDate = { $gte: startOfDay };
              break;
            case 'between':
              if (endDate) {
                const parsedEndDate = new Date(endDate);
                const endOfEndDate = new Date(parsedEndDate);
                endOfEndDate.setHours(23, 59, 59, 999);
                filters.saleDate = { $gte: startOfDay, $lte: endOfEndDate };
              }
              break;
          }
        }

        return filters;
      },
      populate: ['distributor', 'distributor.zone', 'client', 'details', 'details.product', 'authority'] as unknown as Populate<Sale, string>,
      orderBy: { saleDate: 'desc' } as any,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // SUMMARY & CHART METHODS
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves a summary of sales grouped by date for charting.
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response with labels and data.
   */
  async getSalesSummary(req: Request, res: Response) {
    // Cast to SqlEntityManager to access Knex
    const em = orm.em.fork() as SqlEntityManager;
    const scope = await salesScope(em, req.user);
    const knex = em.getKnex();
    const query = knex
      .select(knex.raw('DATE(sale_date) as date'))
      .sum('sale_amount as total')
      .from('sales')
      .groupBy(knex.raw('DATE(sale_date)'))
      .orderBy('date', 'asc');
    if (scope.distributor) query.where('distributor_id', scope.distributor);
    if (scope.authority) query.where('authority_id', scope.authority);
    const salesSummary = await query;
    const labels = salesSummary.map((row: { date: string }) =>
      new Date(row.date).toLocaleDateString('es-AR', { timeZone: 'UTC' })
    );
    const data = salesSummary.map((row: { total: string }) => Number(row.total));
    return ResponseUtil.success(res, 'Sales summary retrieved successfully', { labels, data });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // CREATE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Creates a new sale.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async createSale(req: Request, res: Response) {
    const em = orm.em.fork();
    const order: CreateSale = res.locals.validated.body;
    const userId = req.user?.id;
    if (!userId) return ResponseUtil.unauthorized(res);

    const createdSale = await em.transactional(async txEm => {
      const user = await txEm.findOne(User, { id: userId, isActive: true }, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
      });
      if (!user) throw new ForbiddenError();
      await txEm.populate(user, ['person']);
      const distributor = await txEm.findOne(Distributor,
        order.distributorId ? { id: order.distributorId } : { dni: order.distributorDni! },
        { lockMode: LockMode.PESSIMISTIC_READ },
      );
      if (!distributor) throw new NotFoundError('Distributor');
      const client = await resolveClient(txEm, user, distributor, order);
      const newSale = txEm.create(Sale, {
        client, distributor, saleDate: new Date(), saleAmount: 0, details: [],
      });
      const totalIllegalAmount = await addSaleDetails(txEm, newSale, distributor, order.details);
      const isIllegalProduct = newSale.details.getItems().some(line => line.product.isIllegal);
      if (isIllegalProduct) {
        const distributorZoneId = distributor.zone?.id;

        if (!distributorZoneId) {
          logger.warn({ distributorId: distributor.id }, 'Illegal product detected, but distributor has no zone assigned.');
        } else {
          const authoritiesInZone = await txEm.find(Authority, { zone: distributorZoneId });
          let selectedAuthority: Authority | null = null;

          if (authoritiesInZone.length > 0) {
            const authoritiesWithCounts = await Promise.all(
              authoritiesInZone.map(async (auth) => {
                const bribeCount = await txEm.count(Bribe, { authority: auth.id });
                return { authority: auth, bribeCount };
              })
            );

            const minBribes = Math.min(...authoritiesWithCounts.map(a => a.bribeCount));
            const candidatesWithMinBribes = authoritiesWithCounts.filter(a => a.bribeCount === minBribes);
            candidatesWithMinBribes.sort((a, b) => a.authority.rank - b.authority.rank);
            const minRank = candidatesWithMinBribes[0].authority.rank;
            const finalCandidates = candidatesWithMinBribes.filter(a => a.authority.rank === minRank);

            if (finalCandidates.length === 1) {
              selectedAuthority = finalCandidates[0].authority;
            } else {
              const randomIndex = Math.floor(Math.random() * finalCandidates.length);
              selectedAuthority = finalCandidates[randomIndex].authority;
            }
          }

          if (selectedAuthority) {
            const authority = selectedAuthority;
            newSale.authority = txEm.getReference(Authority, authority.id);

            const percentage = Authority.rankToCommission(authority.rank) ?? 0;
            const bribe = txEm.create(Bribe, {
              authority,
              totalAmount: parseFloat((totalIllegalAmount * percentage).toFixed(2)),
              paidAmount: 0,
              sale: newSale,
              creationDate: new Date(),
            } as any);

            txEm.persist(bribe);
          }
        }
      }

      txEm.persist(newSale);
      if (client.user?.id === user.id && !user.roles.includes(Role.CLIENT)) {
        user.roles.push(Role.CLIENT);
      }
      return newSale;
    });

    const sale = await em.findOneOrFail(Sale, { id: createdSale.id }, {
      populate: ['details.product', 'client', 'authority', 'distributor.zone'],
    });
    const staff = req.user?.roles.some(role => role === Role.ADMIN || role === Role.DISTRIBUTOR);
    return ResponseUtil.created(res, 'Sale registered successfully', sale.toDTO(staff ? 'staff' : 'buyer'));
  }

  // ──────────────────────────────────────────────────────────────────────────
  // GET MY PURCHASES (for authenticated users)
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves purchases for the authenticated user (CLIENT role).
   *
   * This endpoint allows clients to view their own purchase history without
   * needing admin permissions.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the user's purchases.
   */
  async getMyPurchases(req: Request, res: Response) {
    const em = orm.em.fork();

    const userId = req.user?.id;
    if (!userId) return ResponseUtil.unauthorized(res);
    const user = await em.findOne(User, { id: userId }, { populate: ['person'] });
    if (!user?.person) return ResponseUtil.error(res, 'Complete your profile to view purchases', 400);

    const person = Reference.unwrapReference(user.person);
    const owner = user.isVerified && user.emailVerified
      ? { $or: [{ user: userId }, { user: null, dni: person.dni, email: user.email }] }
      : { user: userId };
    const sales = await em.find(Sale, { client: owner }, {
      populate: ['client', 'distributor.zone', 'details.product'],
      orderBy: { saleDate: 'DESC' },
    });
    return ResponseUtil.success(
      res,
      `${sales.length} purchase(s) retrieved successfully`,
      sales.map(sale => sale.toDTO('buyer')),
    );
  }

  // ──────────────────────────────────────────────────────────────────────────
  // READ ALL
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves all sales with pagination.
   *
   * Query params:
   * - page: number (default: 1) - Page number
   * - limit: number (default: 10, max: 100) - Items per page
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async getAllSales(req: Request, res: Response) {
    const em = orm.em.fork();

    const scope = await salesScope(em, req.user);
    return searchEntityWithPagination(req, res, Sale, {
      entityName: 'sale',
      em,
      buildFilters: () => scope,
      populate: ['client', 'details', 'details.product', 'authority', 'distributor'] as any,
      orderBy: { saleDate: 'DESC' } as any,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // READ ONE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves a single sale by ID.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async getOneSaleById(req: Request, res: Response) {
    const em = orm.em.fork();
    const scope = await salesScope(em, req.user);
    const id = Number(routeParam(req.params.id).trim());
    if (!Number.isSafeInteger(id) || id <= 0) {
      return ResponseUtil.validationError(res, 'Invalid ID', [
        { field: 'id', message: 'The ID must be a positive integer' },
      ]);
    }
    const sale = await em.findOne(Sale, { id, ...scope }, {
      populate: ['client', 'details.product', 'authority', 'distributor.zone'],
    });
    if (!sale) return ResponseUtil.notFound(res, 'Sale', id);
    return ResponseUtil.success(res, 'Sale found successfully', sale.toDTO());
  }

  // ──────────────────────────────────────────────────────────────────────────
  // UPDATE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Updates a sale (reassign distributor and/or authority).
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async updateSale(req: Request, res: Response) {
    const em = orm.em.fork();
    try {
      // ──────────────────────────────────────────────────────────────────────
      // Validate and extract sale ID
      // ──────────────────────────────────────────────────────────────────────
      const id = Number(routeParam(req.params.id).trim());
      if (isNaN(id)) {
        return ResponseUtil.validationError(res, 'Invalid ID', [
          { field: 'id', message: 'The ID must be a valid number' },
        ]);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Fetch sale by ID with related data
      // ──────────────────────────────────────────────────────────────────────
      const sale = await em.findOne(
        Sale,
        { id },
        { populate: ['distributor', 'authority', 'client', 'details'] }
      );

      if (!sale) {
        return ResponseUtil.notFound(res, 'Sale', id);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Extract fields from request body
      // ──────────────────────────────────────────────────────────────────────
      const { distributorDni, authorityDni } = req.body;

      // Validate that at least one of the two is present
      if (!distributorDni && authorityDni === undefined) {
        return ResponseUtil.validationError(res, 'Validation error', [
          {
            field: 'body',
            message: 'At least one of "distributorDni" or "authorityDni" is required'
          },
        ]);
      }

      const updates: string[] = [];

      // ──────────────────────────────────────────────────────────────────────
      // Reassign distributor if provided
      // ──────────────────────────────────────────────────────────────────────
      if (distributorDni) {
        const newDistributor = await em.findOne(Distributor, { dni: String(distributorDni) });
        if (!newDistributor) {
          return ResponseUtil.error(res, `Distributor with DNI ${distributorDni} not found`, 404);
        }
        sale.distributor = newDistributor;
        updates.push(`distributor to ${newDistributor.name} (DNI ${distributorDni})`);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Reassign authority if provided
      // ──────────────────────────────────────────────────────────────────────
      if (authorityDni !== undefined) {
        if (authorityDni === null) {
          // Allow removing the authority
          sale.authority = undefined;
          updates.push('authority removed');
        } else {
          const newAuthority = await em.findOne(Authority, { dni: String(authorityDni) });
          if (!newAuthority) {
            return ResponseUtil.error(res, `Authority with DNI ${authorityDni} not found`, 404);
          }
          sale.authority = newAuthority;
          updates.push(`authority to ${newAuthority.name} (DNI ${authorityDni})`);
        }
      }

      await em.flush();

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.updated(
        res,
        `Sale #${id} updated: ${updates.join(', ')}`,
        sale.toDTO()
      );
    } catch (err) {
      logger.error({ requestId: req.requestId }, 'Error updating sale');
      return ResponseUtil.internalError(res, 'Error updating sale', err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // DELETE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Deletes a sale by ID.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async deleteSale(req: Request, res: Response) {
    const em = orm.em.fork();
    try {
      // ──────────────────────────────────────────────────────────────────────
      // Validate and extract sale ID
      // ──────────────────────────────────────────────────────────────────────
      const id = Number(routeParam(req.params.id).trim());
      if (isNaN(id)) {
        return ResponseUtil.validationError(res, 'Invalid ID', [
          { field: 'id', message: 'The ID must be a valid number' },
        ]);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Fetch sale by ID with related data
      // ──────────────────────────────────────────────────────────────────────
      const sale = await em.findOne(
        Sale,
        { id },
        { populate: ['client', 'distributor', 'details'] }
      );

      if (!sale) {
        return ResponseUtil.notFound(res, 'Sale', id);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Check for associated bribes before deletion
      // ──────────────────────────────────────────────────────────────────────
      const bribesCount = await em.count(Bribe, { sale: sale.id });

      if (bribesCount > 0) {
        return ResponseUtil.error(
          res,
          `Cannot delete sale #${id} because it has ${bribesCount} bribe(s) associated with it. Please delete the bribes first.`,
          400
        );
      }

      // ──────────────────────────────────────────────────────────────────────
      // Delete the sale (cascade will delete details automatically)
      // ──────────────────────────────────────────────────────────────────────
      await em.removeAndFlush(sale);

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.deleted(res, 'Sale deleted successfully');
    } catch (err) {
      logger.error({ requestId: req.requestId }, 'Error deleting sale');
      return ResponseUtil.internalError(res, 'Error deleting sale', err);
    }
  }
}