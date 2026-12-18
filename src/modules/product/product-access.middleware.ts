import { NextFunction, Request, Response } from 'express';
import { Role } from '../auth/user/user.entity.js';
import { Distributor } from '../distributor/distributor.entity.js';
import { orm } from '../../shared/db/orm.js';
import { ResponseUtil } from '../../shared/utils/response.util.js';
import { routeParam } from '../../shared/utils/route-param.util.js';

export async function requireProductAccess(req: Request, res: Response, next: NextFunction) {
  const user = req.user!;
  if (user.roles.includes(Role.ADMIN)) return next();

  const id = Number(routeParam(req.params.id));
  if (!Number.isSafeInteger(id) || id < 1) {
    return ResponseUtil.validationError(res, 'Invalid product ID', []);
  }

  const distributor = await orm.em.findOne(Distributor, {
    user: user.id,
    products: id,
  }, { fields: ['id'] });

  if (!distributor) return ResponseUtil.forbidden(res, 'Product access denied');

  return next();
}
