// ============================================================================
// IMPORTS - Dependencies
// ============================================================================
import { Request, Response } from 'express';
import { UTApi } from 'uploadthing/server';

// ============================================================================
// IMPORTS - Internal modules
// ============================================================================
import { orm } from '../../shared/db/orm.js';
import { Product } from '../product/product.entity.js';
import { ResponseUtil } from '../../shared/utils/response.util.js';
import { routeParam } from '../../shared/utils/route-param.util.js';

// ============================================================================
// UPLOADTHING API CLIENT
// ============================================================================

/**
 * UploadThing API client for file operations.
 * Uses UPLOADTHING_TOKEN from environment variables.
 */
const utapi = new UTApi();

// ============================================================================
// CONTROLLER - Upload
// ============================================================================

/**
 * Controller for handling file upload operations.
 * Manages product images via UploadThing.
 *
 * @class UploadController
 */
export class UploadController {
  // ──────────────────────────────────────────────────────────────────────────
  // UPLOAD PRODUCT IMAGE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Uploads a product image and stores the URL in the database.
   *
   * This endpoint:
   * 1. Validates that the product exists
   * 2. Deletes the old image from UploadThing if one exists
   * 3. Uploads the new image to UploadThing
   * 4. Updates the database with the new imageUrl and imageKey
   *
   * @param {Request} req - The Express request object
   * @param {Response} res - The Express response object
   * @returns {Promise<Response>} A promise that resolves to the response
   */
  async uploadProductImage(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Validate product exists
      // ──────────────────────────────────────────────────────────────────────
      const productId = Number(routeParam(req.params.id));
      const product = await em.findOne(Product, { id: productId });

      if (!product) {
        return ResponseUtil.notFound(res, 'Product', productId);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Validate that a file was uploaded
      // ──────────────────────────────────────────────────────────────────────
      if (!req.file) {
        return ResponseUtil.validationError(res, 'No file uploaded', [
          { field: 'file', message: 'A file is required' },
        ]);
      }

      const file = req.file;

      const bytes = file.buffer;
      const jpeg = bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
      const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
      const allowedFile = (file.mimetype === 'image/jpeg' && jpeg)
        || (file.mimetype === 'image/png' && png)
        || (file.mimetype === 'image/webp' && webp);

      if (!allowedFile) {
        return ResponseUtil.validationError(res, 'Invalid file type', [
          { field: 'file', message: 'Expected a JPEG, PNG or WebP image' },
        ]);
      }

      const previousImageKey = product.imageKey;

      // ──────────────────────────────────────────────────────────────────────
      // Upload new image to UploadThing
      // ──────────────────────────────────────────────────────────────────────
      // Convert multer file (Buffer) to File object for UploadThing
      const fileBlob = new File([file.buffer], file.originalname, {
        type: file.mimetype,
      });

      const uploadResponse = await utapi.uploadFiles(fileBlob);

      if (!uploadResponse || uploadResponse.error) {
        return ResponseUtil.internalError(
          res,
          'Failed to upload image to UploadThing',
          uploadResponse?.error
        );
      }

      const { url, key, name, size } = uploadResponse.data;

      // ──────────────────────────────────────────────────────────────────────
      // Update product with new image URL and key
      // ──────────────────────────────────────────────────────────────────────
      product.imageUrl = url;
      product.imageKey = key;
      try {
        await em.flush();
      } catch (error) {
        await utapi.deleteFiles(key).catch(() => undefined);
        throw error;
      }
      if (previousImageKey) {
        await utapi.deleteFiles(previousImageKey).catch(error => {
          console.warn('[Upload] Could not remove the previous product image', error);
        });
      }

      console.log(`[Upload] Image uploaded for product ${productId}:`, {
        url,
        key,
        name,
        size,
      });

      // ──────────────────────────────────────────────────────────────────────
      // Return success response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.success(res, 'Image uploaded successfully', {
        productId: product.id,
        imageUrl: product.imageUrl,
        imageName: name,
        imageSize: size,
      });
    } catch (err) {
      return ResponseUtil.internalError(res, 'Error uploading image', err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // DELETE PRODUCT IMAGE
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Deletes a product image from UploadThing and removes the URL from the database.
   *
   * This endpoint:
   * 1. Validates that the product exists
   * 2. Validates that the product has an image
   * 3. Deletes the image from UploadThing
   * 4. Removes the imageUrl and imageKey from the database
   *
   * @param {Request} req - The Express request object
   * @param {Response} res - The Express response object
   * @returns {Promise<Response>} A promise that resolves to the response
   */
  async deleteProductImage(req: Request, res: Response) {
    const em = orm.em.fork();

    try {
      // ──────────────────────────────────────────────────────────────────────
      // Validate product exists
      // ──────────────────────────────────────────────────────────────────────
      const productId = Number(routeParam(req.params.id));
      const product = await em.findOne(Product, { id: productId });

      if (!product) {
        return ResponseUtil.notFound(res, 'Product', productId);
      }

      // ──────────────────────────────────────────────────────────────────────
      // Validate product has an image
      // ──────────────────────────────────────────────────────────────────────
      if (!product.imageKey) {
        return ResponseUtil.validationError(
          res,
          'Product does not have an image',
          [{ field: 'imageUrl', message: 'No image to delete' }]
        );
      }

      // ──────────────────────────────────────────────────────────────────────
      // Delete image from UploadThing
      // ──────────────────────────────────────────────────────────────────────
      try {
        await utapi.deleteFiles(product.imageKey);
        console.log(`[Upload] Deleted image: ${product.imageKey}`);
      } catch (deleteError) {
        // Log error but continue (image might have been deleted manually)
        console.warn(
          `[Upload] Failed to delete image from UploadThing: ${product.imageKey}`,
          deleteError
        );
      }

      // ──────────────────────────────────────────────────────────────────────
      // Remove image URL and key from database
      // ──────────────────────────────────────────────────────────────────────
      product.imageUrl = undefined;
      product.imageKey = undefined;
      await em.flush();

      console.log(`[Upload] Image removed from product ${productId}`);

      // ──────────────────────────────────────────────────────────────────────
      // Return success response
      // ──────────────────────────────────────────────────────────────────────
      return ResponseUtil.success(res, 'Image deleted successfully', {
        productId: product.id,
      });
    } catch (err) {
      return ResponseUtil.internalError(res, 'Error deleting image', err);
    }
  }
}
