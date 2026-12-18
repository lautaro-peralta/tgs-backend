// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response } from 'express';
import { SqlEntityManager, Populate } from '@mikro-orm/postgresql';
import { LockMode } from '@mikro-orm/core';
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
import { searchSalesSchema } from './sale.schema.js';
import { User, Role } from '../auth/user/user.entity.js';
import { SalesFilters, ChartData } from '../../shared/types/common.types';
import { routeParam } from '../../shared/utils/route-param.util.js';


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

    // ──────────────────────────────────────────────────────────────────────
    // Get authenticated user and check roles
    // ──────────────────────────────────────────────────────────────────────
    const userId = (req as any).user?.id;
    const user = userId ? await em.findOne(User, { id: userId }, { populate: ['person'] }) : null;
    
    let authorityId: string | number | undefined;
    if (user && (user.roles.includes(Role.PARTNER) || user.roles.includes(Role.AUTHORITY))) {
      const authority = await em.findOne(Authority, { email: user.email });
      if (authority) {
        authorityId = authority.id;
      }
    }

    let distributorDni: string | undefined;
    if (user && user.roles.includes(Role.DISTRIBUTOR)) {
      const distributor = await em.findOne(Distributor, { email: user.email });
      if (distributor) {
        distributorDni = distributor.dni;
      }
    }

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
        const filters: SalesFilters = {};

        // If PARTNER or AUTHORITY, filter only sales from their authority
        if (authorityId) {
          (filters as any).authority = authorityId;
        }
        if (distributorDni) {
          (filters as any).distributor = { dni: distributorDni };
        }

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
    try {
      const knex = em.getKnex();

      // Group in the database instead of loading every sale
      const salesSummary = await knex
        .select(knex.raw('DATE(sale_date) as date'))
        .sum('sale_amount as total')
        .from('sales')
        .groupBy(knex.raw('DATE(sale_date)'))
        .orderBy('date', 'asc');

      // Format data for Chart.js
      const labels = salesSummary.map((s: { date: string; total: string }) => {
        const date = new Date(s.date);
        return date.toLocaleDateString('es-AR', { timeZone: 'UTC' });
      });
      const data = salesSummary.map((s: { date: string; total: string }) => parseFloat(s.total));

      return ResponseUtil.success(res, 'Sales summary retrieved successfully', { labels, data });

    } catch (err) {
      logger.error({ err }, 'Error retrieving sales summary');
      return ResponseUtil.internalError(res, 'Error retrieving sales summary', err);
    }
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
    const validatedData = res.locals.validated.body;

    // ──────────────────────────────────────────────────────────────────────
    // Get authenticated user and verify purchase permissions
    // ──────────────────────────────────────────────────────────────────────
    const userId = (req as any).user?.id;
    if (!userId) {
      return ResponseUtil.unauthorized(res, 'Authentication required');
    }

    const user = await em.findOne(User, { id: userId }, { populate: ['person'] });
    if (!user) {
      return ResponseUtil.notFound(res, 'User', userId);
    }

    // Check if user can make purchases
    if (!user.canPurchase()) {
      const suggestions = user.getPurchaseRequirementSuggestions();
      return ResponseUtil.error(
        res,
        'User cannot make purchases. Complete profile and verify email first.',
        403,
        suggestions.map(suggestion => ({ message: suggestion }))
      );
    }

    // Validate business rules
    const businessErrors = validateBusinessRules('sale', 'create', validatedData);
    if (businessErrors.length > 0) {
      return ResponseUtil.validationError(res, 'Business rule validation failed', businessErrors);
    }

    const { clientDni, distributorDni, details, person } = validatedData;

    // Use authenticated user's DNI as client DNI if not provided
    // (populate already loaded it; the relation holds the entity itself, not a Ref)
    const personEntity = user.person as unknown as BasePersonEntity | undefined;
    const effectiveClientDni = clientDni || personEntity?.dni;

    if (!effectiveClientDni) {
      return ResponseUtil.validationError(res, 'Client DNI is required', [
        { field: 'clientDni', message: 'Client DNI is required for purchase' }
      ]);
    }

    try {
      const createdSale = await em.transactional(async (txEm) => {
        // ──────────────────────────────────────────────────────────────────────
        // Find distributor (required)
        // ──────────────────────────────────────────────────────────────────────
        const distributor = await txEm.findOne(Distributor, { dni: String(distributorDni) }, { populate: ['zone'] });
        if (!distributor) {
          throw new Error('DISTRIBUTOR_NOT_FOUND');
        }

        // ──────────────────────────────────────────────────────────────────────
        // Find or create person and client IN TX
        // ──────────────────────────────────────────────────────────────────────
        let client = await txEm.findOne(Client, { dni: String(effectiveClientDni) });

        if (!client) {
          let basePerson = await txEm.findOne(BasePersonEntity, {
            dni: String(effectiveClientDni),
          });

          if (!basePerson) {
            if (!person && !user.person) {
              throw new Error('PERSON_DATA_REQUIRED');
            }

            const personData = person || {
              name: personEntity?.name,
              email: user.email,
              phone: personEntity?.phone,
              address: personEntity?.address,
            };

            basePerson = txEm.create(BasePersonEntity, {
              dni: String(effectiveClientDni),
              name: personData.name,
              email: personData.email,
              phone: personData.phone ?? '-',
              address: personData.address ?? '-',
            });
            txEm.persist(basePerson);
          }

          const txUser = await txEm.findOne(User, { id: userId });
          if (txUser && !txUser.person) {
            txUser.person = basePerson as any;
            txEm.persist(txUser);
          }

          client = txEm.create(Client, {
            dni: basePerson.dni,
            name: basePerson.name,
            email: basePerson.email,
            phone: basePerson.phone,
            address: basePerson.address,
          });
          txEm.persist(client);
        }

        // ──────────────────────────────────────────────────────────────────────
        // Create new sale and details
        // ──────────────────────────────────────────────────────────────────────
        const newSale = txEm.create(Sale, {
          client,
          distributor,
          saleDate: new Date(),
          saleAmount: 0,
          details: [],
        });

        let isIllegalProduct = false;
        let totalIllegalAmount = 0;

        const offers = await txEm.find(DistributorProduct, {
          distributor,
          product: { $in: details.map((d: { productId: number }) => d.productId) },
        });
        const ownPrices = new Map(offers.map((o) => [o.product.id, o.price]));

        for (const detail of details) {
          // Acquire pessimistic write lock to prevent race conditions on stock decrement
          const product = await txEm.findOne(Product, { id: detail.productId }, { lockMode: LockMode.PESSIMISTIC_WRITE });
          if (!product) {
            throw new Error(`PRODUCT_NOT_FOUND_${detail.productId}`);
          }
          
          if (product.stock < detail.quantity) {
             throw new Error(`INSUFFICIENT_STOCK_${product.id}`);
          }
          
          // Decrement stock inside the transaction
          product.stock -= detail.quantity;

          const newDetail = txEm.create(Detail, {
            product,
            quantity: detail.quantity,
            subtotal: (ownPrices.get(product.id) ?? product.price) * detail.quantity,
            sale: newSale,
          });

          if (product.isIllegal) {
            isIllegalProduct = true;
            totalIllegalAmount += newDetail.subtotal;
          }

          newSale.details.add(newDetail);
        }

        newSale.saleAmount = newSale.details.getItems().reduce((acc, d) => acc + d.subtotal, 0);

        // ──────────────────────────────────────────────────────────────────────
        // Handle illegal products and bribes
        // ──────────────────────────────────────────────────────────────────────
        if (isIllegalProduct) {
          const distributorZoneId = distributor.zone?.id;

          if (!distributorZoneId) {
            logger.warn({ distributorDni: distributor.dni }, 'Illegal product detected, but distributor has no zone assigned.');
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

        // ──────────────────────────────────────────────────────────────────────
        // Assign CLIENT role to user
        // ──────────────────────────────────────────────────────────────────────
        const txUser = await txEm.findOne(User, { id: userId });
        if (txUser && !txUser.roles.includes(Role.CLIENT)) {
          txUser.roles.push(Role.CLIENT);
          txEm.persist(txUser);
        }

        return newSale;
      });

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response (using outer em)
      // ──────────────────────────────────────────────────────────────────────
      const sale = await em.findOne(
        Sale,
        { id: createdSale.id },
        { populate: ['details', 'client', 'authority'] }
      );

      return ResponseUtil.created(res, 'Sale registered successfully', sale ? sale.toDTO() : null);

    } catch (err: any) {
      logger.error({ err }, 'Error registering sale');
      
      const errorMessage = err.message || '';
      
      if (errorMessage === 'DISTRIBUTOR_NOT_FOUND') {
          return ResponseUtil.notFound(res, 'Distributor', distributorDni);
      }
      if (errorMessage === 'PERSON_DATA_REQUIRED') {
          return ResponseUtil.error(res, 'The person does not exist, the data is required to create it', 400);
      }
      if (errorMessage.startsWith('PRODUCT_NOT_FOUND_')) {
          const pId = errorMessage.split('_')[2];
          return ResponseUtil.error(res, `Product with ID ${pId} not found`, 400);
      }
      if (errorMessage.startsWith('INSUFFICIENT_STOCK_')) {
          const pName = errorMessage.replace('INSUFFICIENT_STOCK_', '');
          return ResponseUtil.error(res, `Insufficient stock for product: ${pName}`, 400);
      }
      
      return ResponseUtil.internalError(res, 'Error registering the sale', err);
    }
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

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Get authenticated user
      // ──────────────────────────────────────────────────────────────────────
      const userId = (req as any).user?.id;
      if (!userId) {
        return ResponseUtil.unauthorized(res, 'Authentication required');
      }

      const user = await em.findOne(User, { id: userId }, { populate: ['person'] });
      if (!user) {
        return ResponseUtil.notFound(res, 'User', userId);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Get user's DNI from person entity
      // ──────────────────────────────────────────────────────────────────────
      let userDni: string | undefined;

      logger.info({
        userId,
        email: user.email,
        hasPerson: !!user.person,
        personType: user.person ? typeof user.person : 'undefined'
      }, 'Checking user person data');

      // Try to get DNI from person
      if (user.person) {
        // Load person if not initialized
        if (typeof user.person.load === 'function' && !user.person.isInitialized?.()) {
          await user.person.load();
        }

        // Try different ways to access DNI
        userDni = (user.person as any)?.dni || user.person?.getEntity?.()?.dni;

        logger.info({ userDni, personData: user.person }, 'Person data extracted');
      }

      // If no DNI, try to find sales by email as fallback
      if (!userDni) {
        logger.warn({ userId, email: user.email }, 'User has no DNI, trying to find sales by email');

        const sales = await em.find(
          Sale,
          { client: { email: user.email } },
          {
            populate: ['client', 'distributor', 'distributor.zone', 'details', 'details.product', 'authority'] as any,
            orderBy: { saleDate: 'DESC' } as any
          }
        );

        if (sales.length > 0) {
          logger.info({ userId, purchaseCount: sales.length, searchBy: 'email' }, 'Found purchases by email');

          // If we found sales, try to associate the person with the user
          const firstSale = sales[0];
          const firstClient = firstSale.client;

          // Get client DNI from the wrapped reference
          const clientDni = (firstClient as any)?.dni;

          if (clientDni) {
            const basePerson = await em.findOne(BasePersonEntity, { dni: clientDni });
            if (basePerson && !user.person) {
              user.person = basePerson as any;
              await em.persistAndFlush(user);
              logger.info({ userId, personDni: basePerson.dni }, 'Auto-associated person with user from existing purchase');
            }
          }

          return ResponseUtil.success(
            res,
            `${sales.length} purchase(s) retrieved successfully`,
            sales.map(sale => sale.toDTO())
          );
        }

        // No sales found by email either
        return ResponseUtil.error(
          res,
          'Cannot retrieve purchases: User profile is incomplete. Please complete your personal information (DNI) first.',
          400
        );
      }

      logger.info({ userId, userDni, email: user.email }, 'Fetching purchases for authenticated user');

      // ──────────────────────────────────────────────────────────────────────
      // Find all sales where the client DNI matches the user's DNI
      // ──────────────────────────────────────────────────────────────────────
      const sales = await em.find(
        Sale,
        { client: { dni: userDni } },
        {
          populate: ['client', 'distributor', 'distributor.zone', 'details', 'details.product', 'authority'] as any,
          orderBy: { saleDate: 'DESC' } as any
        }
      );

      logger.info({ userId, purchaseCount: sales.length }, 'Purchases retrieved successfully');

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.success(
        res,
        sales.length === 0
          ? 'No purchases found'
          : `${sales.length} purchase(s) retrieved successfully`,
        sales.map(sale => sale.toDTO())
      );
    } catch (err) {
      logger.error({ err }, 'Error retrieving user purchases');
      return ResponseUtil.internalError(res, 'Error retrieving your purchases', err);
    }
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

    // ──────────────────────────────────────────────────────────────────────
    // Get authenticated user and check roles
    // ──────────────────────────────────────────────────────────────────────
    const userId = (req as any).user?.id;
    const user = userId ? await em.findOne(User, { id: userId }, { populate: ['person'] }) : null;
    
    const filters: any = {};
    
    // If PARTNER or AUTHORITY, filter only sales from their authority
    if (user && (user.roles.includes(Role.PARTNER) || user.roles.includes(Role.AUTHORITY))) {
      // Find authority by user email (must match)
      const authority = await em.findOne(Authority, { email: user.email });
      if (authority) {
        filters.authority = authority.id;
      }
    }

    // If DISTRIBUTOR, filter only sales from that distributor
    if (user && user.roles.includes(Role.DISTRIBUTOR)) {
      const distributor = await em.findOne(Distributor, { email: user.email });
      if (distributor) {
        filters.distributor = { dni: distributor.dni };
      }
    }

    return searchEntityWithPagination(req, res, Sale, {
      entityName: 'sale',
      em,
      buildFilters: () => filters,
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
        { populate: ['client', 'details.product', 'authority'] }
      );
      if (!sale) {
        return ResponseUtil.notFound(res, 'Sale', id);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Check access if user is PARTNER or AUTHORITY
      // ──────────────────────────────────────────────────────────────────────
      const userId = (req as any).user?.id;
      const user = userId ? await em.findOne(User, { id: userId }, { populate: ['person'] }) : null;
      
      if (user && (user.roles.includes(Role.PARTNER) || user.roles.includes(Role.AUTHORITY))) {
        const authority = await em.findOne(Authority, { email: user.email });
        if (authority && sale.authority) {
          const saleAuthority = await em.findOne(Authority, { id: (sale.authority as any).id });
          if (!saleAuthority || saleAuthority.id !== authority.id) {
            return ResponseUtil.error(res, 'Access denied: You can only view sales from your authority', 403);
          }
        } else if (!sale.authority) {
          return ResponseUtil.error(res, 'Access denied: This sale has no associated authority', 403);
        }
      }

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.success(res, 'Sale found successfully', sale.toDTO());
    } catch (err) {
      logger.error({ err }, 'Error searching for sale');
      return ResponseUtil.internalError(
        res,
        'Error searching for the sale',
        err
      );
    }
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
      logger.error({ err }, 'Error updating sale');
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
      logger.error({ err }, 'Error deleting sale');
      return ResponseUtil.internalError(res, 'Error deleting sale', err);
    }
  }
}