import { ContentAsset, Organization, ShortLink, withPlatformContext, withTenantContext } from '../models/index.js';
import { createSignedAssetUrl, deleteAssetFile, readSignedLocalAsset, saveUploadedAsset } from '../services/storage.service.js';
import { NotFoundError } from '../utils/errors.js';

export class StorageController {
  static async downloadAsset(req, res, next) {
    try {
      const { asset, buffer } = await readSignedLocalAsset(req.query.token);
      res.setHeader('Content-Type', asset.mime_type);
      res.setHeader('Content-Disposition', `inline; filename="${asset.file_name}"`);
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.send(buffer);
    } catch (err) {
      next(err);
    }
  }

  static async listAssets(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return ContentAsset.findAll({
          where: { organization_id: req.organizationId },
          order: [['created_at', 'DESC']],
          limit: 100,
          transaction: t
        });
      });
      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async uploadAsset(req, res, next) {
    try {
      const asset = await saveUploadedAsset({
        organizationId: req.organizationId,
        userId: req.user.id,
        file: req.file,
        maxStorageBytes: req.entitlements.limits.maxStorageBytes,
        currentStorageBytes: req.organization.storage_used_bytes,
        maxFileSizeMb: req.entitlements.limits.storageOptions?.maxFileSizeMb,
        isReusable: req.body?.isReusable !== 'false',
        licenseType: req.body?.licenseType || 'proprietary',
        licenseAttribution: req.body?.licenseAttribution || '',
        altText: req.body?.altText || ''
      });
      return res.status(201).json({ data: asset });
    } catch (err) {
      next(err);
    }
  }

  static async updateAsset(req, res, next) {
    try {
      const b = req.body || {};
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const asset = await ContentAsset.findOne({
          where: { organization_id: req.organizationId, id: req.params.assetId },
          transaction: t
        });
        if (!asset) throw new NotFoundError('Asset');

        const nextMeta = { ...(asset.metadata || {}) };
        if (b.licenseType !== undefined || b.licenseAttribution !== undefined) {
          nextMeta.licensing = {
            licenseType: b.licenseType ?? nextMeta.licensing?.licenseType ?? 'proprietary',
            attribution: b.licenseAttribution !== undefined ? b.licenseAttribution : (nextMeta.licensing?.attribution ?? null)
          };
        }
        if (b.altText !== undefined) nextMeta.altText = b.altText;

        const updates = { metadata: nextMeta };
        if (b.isReusable !== undefined) updates.is_reusable = Boolean(b.isReusable);
        await asset.update(updates, { transaction: t });
        return asset;
      });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteAsset(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        const asset = await ContentAsset.findOne({
          where: { organization_id: req.organizationId, id: req.params.assetId },
          transaction: t
        });
        if (!asset) throw new NotFoundError('Asset');

        const sizeBytes = Number(asset.size_bytes || 0);
        const storageKey = asset.storage_key;
        await asset.destroy({ transaction: t });

        await Organization.sequelize.query(
          `UPDATE organizations SET storage_used_bytes = GREATEST(0, storage_used_bytes - :size) WHERE id = :orgId`,
          { replacements: { size: sizeBytes, orgId: req.organizationId }, transaction: t }
        );
        return { id: req.params.assetId, storageKey };
      });

      await withPlatformContext(async (t) => {
        await ShortLink.destroy({
          where: { organization_id: req.organizationId, asset_id: deleted.id },
          transaction: t
        });
      });

      await deleteAssetFile(deleted.storageKey);
      return res.status(200).json({ success: true, message: 'Asset deleted' });
    } catch (err) {
      next(err);
    }
  }

  static async getSignedUrl(req, res, next) {
    try {
      const out = await createSignedAssetUrl(req.organizationId, req.params.assetId, 300);
      return res.status(200).json(out);
    } catch (err) {
      next(err);
    }
  }
}
