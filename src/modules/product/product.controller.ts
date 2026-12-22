import { LockMode } from '@mikro-orm/core';
// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response } from 'express';

// ============================================================================
// IMPORTS - Internal modules
// ============================================================================
import { orm } from '../../shared/db/orm.js';
import { Role } from '../auth/user/user.entity.js';
import { Product } from './product.entity.js';
import { DistributorProduct } from './distributor-product.entity.js';
import { Detail } from '../sale/detail.entity.js';
import { Distributor } from '../distributor/distributor.entity.js';
import {
  createProductSchema,
  updateProductSchema,
  searchProductsSchema,
} from './product.schema.js';
import { ResponseUtil } from '../../shared/utils/response.util.js';
import { ProductFilters } from '../../shared/types/common.types.js';
import { searchEntityWithPagination } from '../../shared/utils/search.util.js';
import { validateQueryParams, validateBusinessRules } from '../../shared/middleware/validation.middleware.js';
import { routeParam } from '../../shared/utils/route-param.util.js';

// ============================================================================
// CONTROLLER - Product
// ============================================================================

/**
 * Controller for handling product-related operations.
 * @class ProductController
 */
export class ProductController {
  // ──────────────────────────────────────────────────────────────────────────
  // SEARCH & FILTER METHODS
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Search products with multiple criteria.
   *
   * Query params:
   * - q: string (min 2 chars) - Search by description or legal status
   * - by: 'description' | 'legal' (optional, default: 'description') - Search type
   * - min: number (optional) - Minimum price
   * - max: number (optional) - Maximum price
   * - page: number (default: 1) - Page number
   * - limit: number (default: 10, max: 100) - Items per page
   *
   * Note: If by='legal', q must be 'true' (legal) or 'false' (illegal)
   */
  async searchProducts(req: Request, res: Response) {
    const em = orm.em.fork();

    // Validate query params
    const validated = validateQueryParams(req, res, searchProductsSchema);
    if (!validated) return; // Validation failed, response already sent

    // Additional business rule validation for product search
    if (validated.by === 'legal' && validated.q) {
      const allowedValues = ['true', 'false'];
      if (!allowedValues.includes(validated.q)) {
        return ResponseUtil.validationError(res, 'Invalid legal status value', [
          { field: 'q', message: 'Legal status must be "true" or "false"' }
        ]);
      }
    }

    return searchEntityWithPagination(req, res, Product, {
      entityName: 'product',
      em,
      searchFields: validated.by === 'legal' ? undefined : 'description',
      buildFilters: () => {
        const { by, min, max, q } = validated;
        const filters: ProductFilters = {};

        // Filter by legal status
        if (by === 'legal' && q) {
          filters.isIllegal = q === 'false';
        }

        // Filter by price range
        if (min !== undefined || max !== undefined) {
          filters.price = {};
          if (min !== undefined) filters.price.$gte = min;
          if (max !== undefined) filters.price.$lte = max;
        }

        return filters;
      },
      orderBy: { description: 'ASC' } as any,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // CREATE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Creates a new product.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async createProduct(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Validate request body and create product
      // ──────────────────────────────────────────────────────────────────────
      const validatedData = createProductSchema.parse(req.body);

      const user = req.user!;
      let distributorsIds = validatedData.distributorsIds ?? [];
      if (!user.roles.includes(Role.ADMIN)) {
        const distributor = await em.findOne(Distributor, { user: user.id }, { fields: ['dni'] });
        if (!distributor || distributorsIds.some(dni => dni !== distributor.dni)) {
          return ResponseUtil.forbidden(res, 'Products can only be assigned to your distributor account');
        }
        distributorsIds = [distributor.dni];
      }

      const productExists = await em.findOne(Product,{description: validatedData.description})

      if(productExists){
        return ResponseUtil.conflict(res,'A product with that description already exists.', 'description')
      }

      const product = em.create(Product,{
        price: validatedData.price,
        stock: validatedData.stock ?? 0,
        description: validatedData.description,
        detail: validatedData.detail ?? '',
        isIllegal: validatedData.isIllegal ?? false
        });

      // ──────────────────────────────────────────────────────────────────────
      // Associate distributors if provided
      // CRITICAL FIX: Add relationship from BOTH sides (owner and inverse)
      // This ensures the many-to-many relationship is properly persisted
      // ──────────────────────────────────────────────────────────────────────
      if (distributorsIds.length > 0) {
        const distributors = await em.find(Distributor, {
          dni: { $in: distributorsIds }
        });

        if (distributors.length > 0) {
          // Add from both sides to ensure persistence
          for (const dist of distributors) {
            // Add from inverse side (Product)
            product.distributors.add(dist);
            // Add from owning side (Distributor) - CRITICAL for persistence
            dist.products.add(product);
          }
        }
      }

      // ──────────────────────────────────────────────────────────────────────
      // Persist with explicit flush to ensure transaction commits
      // CRITICAL FIX: Use persistAndFlush with await to ensure DB write completes
      // before function returns (important for serverless environments like Vercel)
      // ──────────────────────────────────────────────────────────────────────
      await em.persistAndFlush(product);

      // ──────────────────────────────────────────────────────────────────────
      // Populate distributors for response
      // Clear and re-fetch from DB to ensure we have the persisted state
      // ──────────────────────────────────────────────────────────────────────
      em.clear();
      const savedProduct = await em.findOne(Product, { id: product.id }, {
        populate: ['distributors', 'distributors.zone', 'offers']
      });

      if (!savedProduct) {
        throw new Error('Product was not saved correctly to database');
      }

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.created(
        res,
        'Product created successfully',
        savedProduct.toDTO(true)
      );
    } catch (err: any) {
      if (err.errors) {
        const validationErrors = err.errors.map((error: any) => ({
          field: error.path?.join('.'),
          message: error.message,
          code: 'VALIDATION_ERROR',
        }));
        return ResponseUtil.validationError(
          res,
          'Validation error',
          validationErrors
        );
      } else {
        return ResponseUtil.internalError(res, 'Error creating product', err);
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // READ ALL
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves all products with pagination.
   *
   * Query params:
   * - page: number (default: 1) - Page number
   * - limit: number (default: 10, max: 100) - Items per page
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async getAllProducts(req: Request, res: Response) {
    const em = orm.em.fork();

    return searchEntityWithPagination(req, res, Product, {
      entityName: 'product',
      em,
      buildFilters: () => ({}),
      orderBy: { description: 'ASC' } as any,
      populate: req.user ? ['distributors', 'distributors.zone', 'offers'] as any : [],
      serialize: product => product.toDTO(!!req.user?.roles.some(role =>
        [Role.ADMIN, Role.DISTRIBUTOR, Role.PARTNER, Role.AUTHORITY].includes(role)
      )),
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // READ ONE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves a single product by ID.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async getOneProductById(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Fetch product by ID
      // ──────────────────────────────────────────────────────────────────────
      const id = Number(routeParam(req.params.id));
      const product = await em.findOne(Product, { id });
      if (!product) {
        return ResponseUtil.notFound(res, 'Product', id);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.success(
        res,
        'Product found successfully',
        product.toDTO()
      );
    } catch (err) {
      return ResponseUtil.internalError(res, 'Error searching for product', err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // UPDATE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Updates an existing product.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async updateProduct(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Validate request and fetch product
      // ──────────────────────────────────────────────────────────────────────
      const id = Number(routeParam(req.params.id));
      const validatedData = updateProductSchema.parse(req.body);

      const product = await em.findOne(Product, { id });
      if (!product) {
        return ResponseUtil.notFound(res, 'Product', id);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Apply updates
      // ──────────────────────────────────────────────────────────────────────
      if (validatedData.description !== undefined)
        product.description = validatedData.description;
      if (validatedData.detail !== undefined)  
      product.detail = validatedData.detail;
      if (validatedData.price !== undefined)
        product.price = validatedData.price;
      if (validatedData.stock !== undefined)
        product.stock = validatedData.stock;
      if (validatedData.isIllegal !== undefined)
        product.isIllegal = validatedData.isIllegal;

      await em.flush();

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.updated(
        res,
        'Product updated successfully',
        product.toDTO()
      );
    } catch (err: any) {
      if (err.errors) {
        const validationErrors = err.errors.map((error: any) => ({
          field: error.path?.join('.'),
          message: error.message,
          code: 'VALIDATION_ERROR',
        }));
        return ResponseUtil.validationError(
          res,
          'Validation error',
          validationErrors
        );
      } else {
        return ResponseUtil.internalError(res, 'Error updating product', err);
      }
    }
  }

  /**
   * Sets the price a distributor charges for a product, without touching the
   * price of the others. Distributors can only change their own.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async setDistributorPrice(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      const id = Number(routeParam(req.params.id));
      const dni = routeParam(req.params.dni).trim();

      const user = req.user!;
      if (!user.roles.includes(Role.ADMIN)) {
        const own = await em.findOne(Distributor, { user: user.id, dni }, { fields: ['id'] });
        if (!own) {
          return ResponseUtil.forbidden(res, 'Distributors can only change their own prices');
        }
      }

      const offer = await em.findOne(DistributorProduct, { product: id, distributor: { dni } });
      if (!offer) {
        return ResponseUtil.notFound(res, 'Product of this distributor', id);
      }

      offer.price = res.locals.validated.body.price;
      await em.flush();

      const product = await em.findOneOrFail(Product, { id }, {
        populate: ['distributors', 'distributors.zone', 'offers'],
      });
      return ResponseUtil.updated(res, 'Distributor price updated successfully', product.toDTO(true));
    } catch (err) {
      return ResponseUtil.internalError(res, 'Error updating distributor price', err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // DELETE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Deletes a product by ID.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async deleteProduct(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      const id = Number(routeParam(req.params.id));
      const result = await em.transactional(async tx => {
        const product = await tx.findOne(Product, { id }, {
          lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        if (!product) return 'missing';
        if (await tx.count(Detail, { product: id })) return 'sold';

        tx.remove(product);
        return 'deleted';
      });

      if (result === 'missing') return ResponseUtil.notFound(res, 'Product', id);
      if (result === 'sold') {
        return ResponseUtil.conflict(res, 'Products referenced by sales cannot be deleted', 'id');
      }
      return ResponseUtil.deleted(res, 'Product deleted successfully');
    } catch (err) {
      return ResponseUtil.internalError(res, 'Error deleting product', err);
    }
  }
}
