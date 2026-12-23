// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response } from 'express';
import argon2 from 'argon2';

// ============================================================================
// IMPORTS - Internal modules
// ============================================================================
import { orm } from '../../shared/db/orm.js';
import { Authority } from './authority.entity.js';
import { Zone } from '../zone/zone.entity.js';
import { Role, User } from '../auth/user/user.entity.js';
import { Bribe } from '../../modules/bribe/bribe.entity.js';
import { BasePersonEntity } from '../../shared/base.person.entity.js';
import { ResponseUtil } from '../../shared/utils/response.util.js';
import { searchEntityWithPagination } from '../../shared/utils/search.util.js';
import { validateQueryParams } from '../../shared/middleware/validation.middleware.js';
import logger from '../../shared/utils/logger.js';
import { searchAuthoritiesSchema, authorityBribesQuerySchema } from './authority.schema.js';
import { AuthorityFilters, BribeFilters } from '../../shared/types/common.types.js';
import { routeParam } from '../../shared/utils/route-param.util.js';
// ============================================================================
// CONTROLLER - Authority
// ============================================================================

/**
 * Controller for handling authority-related operations.
 * @class AuthorityController
 */
export class AuthorityController {
  // ──────────────────────────────────────────────────────────────────────────
  // SEARCH & FILTER METHODS
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Search for authorities based on various criteria.
   *
   * Query params:
   * - q: string (min 2 chars) - Search by name
   * - zone: string - Filter by zone name
   * - rank: number - Filter by rank
   * - page: number (default: 1) - Page number
   * - limit: number (default: 10, max: 100) - Items per page
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   */
  async searchAuthorities(req: Request, res: Response) {
    const em = orm.em.fork();

    // Validate query params
    const validated = validateQueryParams(req, res, searchAuthoritiesSchema);
    if (!validated) return; // Validation failed, response already sent

    return searchEntityWithPagination(req, res, Authority, {
      entityName: 'authority',
      em,
      searchFields: 'name',
      buildFilters: () => {
        const { zone, rank } = validated;
        const filters: AuthorityFilters = {};

        if (zone) {
          filters.zone = { name: { $like: `%${zone}%` } } as any;
        }

        if (rank !== undefined) {
          filters.rank = rank;
        }

        return filters;
      },
      populate: ['zone', 'bribes'] as any,
      orderBy: { name: 'ASC' } as any,
    });
  }

  /**
   * Retrieves bribes for a specific authority.
   *
   * Query params:
   * - page: number (default: 1) - Page number
   * - limit: number (default: 10, max: 100) - Items per page
   * - paid: 'true' | 'false' - Filter by payment status
   * - minAmount: number - Minimum bribe amount
   * - maxAmount: number - Maximum bribe amount
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async getAuthorityBribes(req: Request, res: Response) {
    const em = orm.em.fork();
    const user = (req as any).user;
    const authorityDniFromParam = routeParam(req.params.dni);

    // Validate query params
    const validated = validateQueryParams(req, res, authorityBribesQuerySchema);
    if (!validated) return; // Validation failed, response already sent

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Authorization check
      // ──────────────────────────────────────────────────────────────────────
      const isAuthority = user.roles.includes(Role.AUTHORITY);
      const isAdmin = user.roles.includes(Role.ADMIN);

      if (!isAuthority && !isAdmin) {
        return ResponseUtil.forbidden(
          res,
          'You are not allowed to perform this action'
        );
      }

      // Authorities can only see their own bribes
      if (isAuthority && user.dni !== authorityDniFromParam) {
        return ResponseUtil.forbidden(
          res,
          'You are not allowed to view bribes for another authority'
        );
      }

      // ──────────────────────────────────────────────────────────────────────
      // Verify authority exists
      // ──────────────────────────────────────────────────────────────────────
      const authority = await em.findOne(Authority, { dni: authorityDniFromParam });
      if (!authority) {
        return ResponseUtil.notFound(res, 'Authority', authorityDniFromParam);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Use searchEntityWithPagination with filter builder
      // ──────────────────────────────────────────────────────────────────────
      return searchEntityWithPagination(req, res, Bribe, {
        entityName: 'bribe',
        em,
        buildFilters: () => {
          const { paid, min, max } = validated;
        const filters: BribeFilters = {
          authority: { dni: authorityDniFromParam },
        };

          // Filter by payment status
          if (paid !== undefined) {
            filters.paid = paid === 'true';
          }

          // Filter by amount range (already validated by Zod)
          if (min !== undefined || max !== undefined) {
            filters.amount = {};
            if (min !== undefined) filters.amount.$gte = min;
            if (max !== undefined) filters.amount.$lte = max;
          }

          return filters;
        },
        populate: ['authority', 'sale'] as any,
        orderBy: { creationDate: 'DESC' } as any,
      });
    } catch (err: any) {
      logger.error({ err }, 'Error getting bribes');
      return ResponseUtil.internalError(res, 'Error getting bribes', err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // CREATE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Creates a new authority.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async createAuthority(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Extract and validate data
      // ──────────────────────────────────────────────────────────────────────
      const { dni, name, email, address, phone, rank, zoneId, username, password } =
        res.locals.validated.body;

      const createUser = !!(username && password);
      let responseData: any;

      await em.transactional(async (txEm) => {
        // ──────────────────────────────────────────────────────────────────────
        // Verify existing DNI in Authority
        // ──────────────────────────────────────────────────────────────────────
        const existingDNI = await txEm.findOne(Authority, { dni });
        if (existingDNI) {
          throw new Error('AUTHORITY_ALREADY_EXISTS');
        }

        if (createUser) {
          // ──────────────────────────────────────────────────────────────────────
          // Additional validation when creating credentials
          // ──────────────────────────────────────────────────────────────────────
          const existingUser = await txEm.findOne(User, { username });
          if (existingUser) {
            throw new Error('USERNAME_ALREADY_EXISTS');
          }
        }

        // ──────────────────────────────────────────────────────────────────────
        // Verify zone existence
        // ──────────────────────────────────────────────────────────────────────
        const existingZone = await txEm.count(Zone, { id: zoneId });
        if (!existingZone) {
          throw new Error('ZONE_NOT_FOUND');
        }

        // ──────────────────────────────────────────────────────────────────────
        // Find or create base person by DNI
        // ──────────────────────────────────────────────────────────────────────
        let basePerson = await txEm.findOne(BasePersonEntity, { dni });
        if (!basePerson) {
          logger.info('🏛️ Creating base person...');
          basePerson = txEm.create(BasePersonEntity, {
            dni,
            name,
            email,
            phone: phone ?? '-',
            address: address ?? '-',
          });
          txEm.persist(basePerson);
          logger.info('✅ Base person created');
        }

        let user;
        if (createUser) {
          // ──────────────────────────────────────────────────────────────────────
          // Create user if credentials are provided (manual mode)
          // ──────────────────────────────────────────────────────────────────────
          user = await txEm.findOne(User, { person: { dni } });

          if (!user) {
            const hashedPassword = await argon2.hash(password);
            user = new User(
              username,
              email,
              hashedPassword,
              [Role.AUTHORITY]
            );
            user.person = basePerson as any;
            txEm.persist(user);
          }
        } else {
          // ──────────────────────────────────────────────────────────────────────
          // If creating from existing user (fromUser mode), assign AUTHORITY role
          // ──────────────────────────────────────────────────────────────────────
          user = await txEm.findOne(User, { person: { dni } });

          if (user) {
            // Add AUTHORITY role if not already present
            if (!user.roles.includes(Role.AUTHORITY)) {
              user.roles.push(Role.AUTHORITY);
              logger.info({ userId: user.id }, 'Assigned AUTHORITY role to existing user');
            }
          }
        }

        // ──────────────────────────────────────────────────────────────────────
        // Create Authority
        // ──────────────────────────────────────────────────────────────────────
        const authority = txEm.create(Authority, {
          dni,
          name,
          email,
          address: address ?? '-',
          phone: phone ?? '-',
          rank,
          zone: txEm.getReference(Zone, zoneId),
        });
        txEm.persist(authority);

        await txEm.flush();
        logger.info('✅ Authority created');

        if (user && !user.id) {
           throw new Error('USER_CREATION_FAILED');
        }

        const authorityData = authority.toDTO?.() ?? {
          id: authority.id,
          dni: authority.dni,
          name: authority.name,
          email: authority.email,
        };

        responseData = {
          authority: authorityData,
          ...(user && {
            user: {
              id: (user as User).id,
              username: (user as User).username,
              email: (user as User).email,
            },
          }),
        };
      });

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      const message = createUser
        ? 'Authority and user created successfully'
        : 'Authority created successfully';

      return ResponseUtil.created(
        res,
        message,
        responseData
      );

    } catch (error: any) {
      logger.error({ err: error }, '💥 Full error');
      if (error.message === 'AUTHORITY_ALREADY_EXISTS') {
         return ResponseUtil.conflict(res, 'An authority with that DNI already exists', 'dni');
      }
      if (error.message === 'USERNAME_ALREADY_EXISTS') {
         return ResponseUtil.conflict(res, 'A user with that username already exists', 'username');
      }
      if (error.message === 'ZONE_NOT_FOUND') {
         return ResponseUtil.notFound(res, 'Zone', res.locals.validated.body.zoneId);
      }
      if (error.message === 'USER_CREATION_FAILED') {
         return ResponseUtil.internalError(res, 'Could not create user');
      }
      return ResponseUtil.internalError(res, 'Error creating authority', error);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // READ ALL
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves all authorities with pagination.
   *
   * Query params:
   * - page: number (default: 1) - Page number
   * - limit: number (default: 10, max: 100) - Items per page
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async getAllAuthorities(req: Request, res: Response) {
    const em = orm.em.fork();

    // Use searchEntityWithPagination with empty filters
    return searchEntityWithPagination(req, res, Authority, {
      entityName: 'authority',
      em,
      buildFilters: () => ({}), // No filters, return all
      populate: ['zone', 'bribes'] as any,
      orderBy: { name: 'ASC' } as any,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // READ ONE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Retrieves a single authority by DNI.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async getOneAuthorityByDni(req: Request, res: Response) {
    const em = orm.em.fork();
    const dni = routeParam(req.params.dni);

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Fetch authority by DNI
      // ──────────────────────────────────────────────────────────────────────
      const authority = await em.findOne(
        Authority,
        { dni },
        { populate: ['zone', 'bribes'] }
      );

      if (!authority) {
        return ResponseUtil.notFound(res, 'Authority', dni);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.success(
        res,
        'Authority found successfully',
        authority.toDTO()
      );
    } catch (error) {
      logger.error({ err: error }, 'Error getting authority');
      return ResponseUtil.internalError(
        res,
        'Error searching for authority',
        error
      );
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // UPDATE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Updates an existing authority using PUT method.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async putUpdateAuthority(req: Request, res: Response) {
    const em = orm.em.fork();
    const dni = routeParam(req.params.dni);

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Fetch authority by DNI
      // ──────────────────────────────────────────────────────────────────────
      const authority = await em.findOne(
        Authority,
        { dni },
        { populate: ['zone', 'user'] }
      );

      if (!authority) {
        return ResponseUtil.notFound(res, 'Authority', dni);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Extract and validate data
      // ──────────────────────────────────────────────────────────────────────
      const { name, rank, zoneId } = res.locals.validated.body;

      if (!name || rank === undefined || zoneId === undefined) {
        return ResponseUtil.validationError(
          res,
          'Missing mandatory data to update',
          [
            { field: 'name', message: 'Name is required' },
            { field: 'rank', message: 'Rank is required' },
            { field: 'zoneId', message: 'Zone ID is required' },
          ]
        );
      }

      // ──────────────────────────────────────────────────────────────────────
      // Verify zone existence
      // ──────────────────────────────────────────────────────────────────────
      const existingZone = await em.count(Zone, { id: zoneId });
      if (!existingZone) {
        return ResponseUtil.notFound(res, 'Zone', zoneId);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Update authority properties
      // ──────────────────────────────────────────────────────────────────────
      authority.name = name;
      authority.rank = rank;
      authority.zone = em.getReference(Zone, zoneId);

      await em.flush();

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.updated(
        res,
        'Authority updated successfully',
        authority.toDTO()
      );
    } catch (error) {
      logger.error({ err: error }, 'Error updating authority');
      return ResponseUtil.internalError(res, 'Error updating authority', error);
    }
  }

  /**
   * Partially updates an existing authority using PATCH method.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async patchUpdateAuthority(req: Request, res: Response) {
    const em = orm.em.fork();
    const dni = routeParam(req.params.dni);

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Fetch authority by DNI
      // ──────────────────────────────────────────────────────────────────────
      const authority = await em.findOne(
        Authority,
        { dni },
        { populate: ['zone', 'user'] }
      );

      if (!authority) {
        return ResponseUtil.notFound(res, 'Authority', dni);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Apply partial updates
      // ──────────────────────────────────────────────────────────────────────
      const updates = res.locals.validated.body;

      if (updates.zoneId !== undefined) {
        const zone = await em.findOne(Zone, { id: updates.zoneId });
        if (!zone) {
          return ResponseUtil.notFound(res, 'Zone', updates.zoneId);
        }
        authority.zone = zone;
        delete updates.zoneId;
      }

      if (updates.name !== undefined) authority.name = updates.name;
      if (updates.rank !== undefined) authority.rank = updates.rank;

      await em.flush();

      // ──────────────────────────────────────────────────────────────────────
      // Prepare and send response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.updated(
        res,
        'Authority partially modified successfully',
        authority.toDTO()
      );
    } catch (error) {
      logger.error({ err: error }, 'Error in patchUpdate authority');
      return ResponseUtil.internalError(res, 'Error updating authority', error);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // DELETE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Deletes an authority by DNI.
   *
   * @param {Request} req - The Express request object.
   * @param {Response} res - The Express response object.
   * @returns {Promise<Response>} A promise that resolves to the response.
   */
  async deleteAuthority(req: Request, res: Response) {
    const em = orm.em.fork();
    const dni = routeParam(req.params.dni);

    try {
      let authorityName = '';

      await em.transactional(async (txEm) => {
        // ──────────────────────────────────────────────────────────────────────
        // Fetch authority by DNI
        // ──────────────────────────────────────────────────────────────────────
        const authority = await txEm.findOne(
          Authority,
          { dni },
          { populate: ['bribes'] }
        );

        if (!authority) {
          throw new Error('AUTHORITY_NOT_FOUND');
        }

        // ──────────────────────────────────────────────────────────────────────
        // Check for associated bribes before deletion
        // ──────────────────────────────────────────────────────────────────────
        if (authority.bribes.count() > 0) {
          throw new Error('AUTHORITY_HAS_BRIBES');
        }

        // ──────────────────────────────────────────────────────────────────────
        // Remove AUTHORITY role from associated user if exists
        // ──────────────────────────────────────────────────────────────────────
        const user = await txEm.findOne(User, { person: { dni } });
        if (user && user.roles.includes(Role.AUTHORITY)) {
          user.roles = user.roles.filter(role => role !== Role.AUTHORITY);
          logger.info({ userId: user.id }, 'Removed AUTHORITY role from user');
        }

        // ──────────────────────────────────────────────────────────────────────
        // Delete the authority
        // ──────────────────────────────────────────────────────────────────────
        authorityName = authority.name;
        txEm.remove(authority);
      });

      return ResponseUtil.deleted(
        res,
        `${authorityName}, DNI ${dni} successfully removed from the list of authorities`
      );
    } catch (error: any) {
      logger.error({ err: error }, 'Error deleting authority');
      if (error.message === 'AUTHORITY_NOT_FOUND') {
         return ResponseUtil.notFound(res, 'Authority', dni);
      }
      if (error.message === 'AUTHORITY_HAS_BRIBES') {
         return ResponseUtil.error(res, 'The authority cannot be deleted because it has associated pending bribes', 400);
      }
      return ResponseUtil.internalError(res, 'Error deleting authority', error);
    }
  }
}
