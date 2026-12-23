// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Router } from 'express';

// ============================================================================
// IMPORTS - Internal modules
// ============================================================================
import { SaleController } from './sale.controller.js';
import { validateWithSchema } from '../../shared/middleware/validation.middleware.js';
import { createSaleSchema } from './sale.schema.js';
import { authMiddleware, rolesMiddleware } from '../auth/auth.middleware.js';
import { Role } from '../auth/user/user.entity.js';

// ============================================================================
// ROUTER - Sale
// ============================================================================
export const saleRouter = Router();
const saleController = new SaleController();
const canReadSales = rolesMiddleware([Role.ADMIN, Role.DISTRIBUTOR, Role.PARTNER, Role.AUTHORITY]);

// ──────────────────────────────────────────────────────────────────────────
// ROUTES
// ──────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/sales:
 *   get:
 *     tags: [Sales]
 *     summary: Get all sales
 *     description: Retrieves sales within the caller’s authorized scope
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: List of sales retrieved successfully
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Insufficient permissions
 */
saleRouter.get(
  '/',
  authMiddleware,
  canReadSales,
  saleController.getAllSales
);

/**
 * @swagger
 * /api/sales/search:
 *   get:
 *     tags: [Sales]
 *     summary: Search sales
 *     description: Search sales within the caller’s authorized scope
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *         description: Search query
 *       - in: query
 *         name: by
 *         schema:
 *           type: string
 *           enum: [client, distributor, zone]
 *         description: Required when q is supplied
 *     responses:
 *       200:
 *         description: Matching sales found
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Insufficient permissions
 */
saleRouter.get('/search', authMiddleware, canReadSales, saleController.searchSales);

/**
 * @swagger
 * /api/sales/my-purchases:
 *   get:
 *     tags: [Sales]
 *     summary: Get my purchases
 *     description: Retrieves all purchases made by the authenticated user (requires only authentication, no specific role)
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: Purchases retrieved successfully
 *       400:
 *         description: User profile incomplete (missing DNI)
 *       401:
 *         description: Not authenticated
 */
saleRouter.get(
  '/my-purchases',
  authMiddleware,
  saleController.getMyPurchases
);

/**
 * @swagger
 * /api/sales/summary:
 *   get:
 *     tags: [Sales]
 *     summary: Get sales summary
 *     description: Get daily totals within the caller’s authorized scope
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: Sales summary retrieved successfully
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Insufficient permissions
 */
saleRouter.get(
  '/summary',
  authMiddleware,
  canReadSales,
  saleController.getSalesSummary
);

/**
 * @swagger
 * /api/sales/{id}:
 *   get:
 *     tags: [Sales]
 *     summary: Get sale by ID
 *     description: Retrieves a single sale within the caller’s authorized scope
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Sale ID
 *         example: 1
 *     responses:
 *       200:
 *         description: Sale found
 *       404:
 *         description: Sale not found
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Insufficient permissions
 */
saleRouter.get(
  '/:id',
  authMiddleware,
  canReadSales,
  saleController.getOneSaleById
);

/**
 * @swagger
 * /api/sales:
 *   post:
 *     tags: [Sales]
 *     summary: Create a new sale
 *     description: Register a new sale transaction (requires authentication and purchase permissions)
 *     security:
 *       - cookieAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [detail, details]
 *             oneOf:
 *               - required: [distributorId]
 *               - required: [distributorDni]
 *             properties:
 *               clientDni:
 *                 type: string
 *                 description: Defaults to the authenticated buyer. Only administrators and the assigned distributor can sell on behalf of a client.
 *               distributorId:
 *                 type: string
 *                 format: uuid
 *                 description: Public ID of the distributor in the catalog
 *               distributorDni:
 *                 type: string
 *                 description: Alternative identifier for legacy clients
 *               detail:
 *                 type: string
 *               details:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 50
 *                 items:
 *                   type: object
 *                   required: [productId, quantity]
 *                   properties:
 *                     productId: { type: integer, minimum: 1 }
 *                     quantity: { type: integer, minimum: 1, maximum: 1000 }
 *     responses:
 *       201:
 *         description: Sale created successfully
 *       400:
 *         description: Invalid input, unavailable offer, insufficient stock or amount above 1,000,000
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Profile incomplete, account unverified or sale on behalf of another buyer denied
 *       404:
 *         description: Distributor not found
 */
saleRouter.post(
  '/',
  authMiddleware,
  validateWithSchema({ body: createSaleSchema }),
  saleController.createSale
);

/**
 * @swagger
 * /api/sales/{id}:
 *   patch:
 *     tags: [Sales]
 *     summary: Update sale
 *     description: Update a sale (e.g., reassign distributor) - Admin only
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Sale ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               distributorDni:
 *                 type: string
 *               authorityDni:
 *                 type: string
 *                 nullable: true
 *     responses:
 *       200:
 *         description: Sale updated successfully
 *       404:
 *         description: Sale not found
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Insufficient permissions
 */
saleRouter.patch(
  '/:id',
  authMiddleware,
  rolesMiddleware([Role.ADMIN]),
  saleController.updateSale
);

/**
 * @swagger
 * /api/sales/{id}:
 *   delete:
 *     tags: [Sales]
 *     summary: Delete sale
 *     description: Removes a sale from the system (Admin only)
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: Sale ID
 *     responses:
 *       200:
 *         description: Sale deleted successfully
 *       404:
 *         description: Sale not found
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Insufficient permissions
 */
saleRouter.delete(
  '/:id',
  authMiddleware,
  rolesMiddleware([Role.ADMIN]),
  saleController.deleteSale
);
