import {
  Organization,
  OrganizationSetting,
  OrganizationDomain,
  CustomFieldDefinition,
  WorkflowDefinition,
  Course,
  OrganizationMembership,
  withTenantContext
} from '../models/index.js';
import { BadRequestError, EntitlementError, NotFoundError } from '../utils/errors.js';
import { randomToken } from '../utils/crypto.js';
import { auditFromReq } from '../services/audit.service.js';
import { saveUploadedAsset } from '../services/storage.service.js';
import { ProgressService } from '../services/progress.service.js';

export class OrganizationController {
  static async getCurrent(req, res, next) {
    try {
      const details = await withTenantContext(req.organizationId, async (t) => {
        const domains = await OrganizationDomain.findAll({
          where: { organization_id: req.organizationId },
          order: [['created_at', 'DESC']],
          transaction: t
        });
        const customFields = await CustomFieldDefinition.findAll({
          where: { organization_id: req.organizationId },
          order: [['created_at', 'ASC']],
          transaction: t
        });
        const workflows = await WorkflowDefinition.findAll({
          where: { organization_id: req.organizationId },
          order: [['created_at', 'ASC']],
          transaction: t
        });
        const activeUsers = await OrganizationMembership.count({
          where: { organization_id: req.organizationId, status: 'active' },
          transaction: t
        });
        const coursesCount = await Course.count({
          where: { organization_id: req.organizationId },
          transaction: t
        });

        return {
          domains,
          customFields,
          workflows,
          usage: {
            active_users: activeUsers,
            courses_count: coursesCount,
            storageBytes: Number(req.organization?.storage_used_bytes || 0)
          }
        };
      });

      return res.status(200).json({
        organization: {
          ...req.organization,
          default_theme: req.organization?.dashboard_layout?.defaultTheme || 'light',
          storage_driver: req.entitlements?.limits?.storageDriver || 'local',
          storage_options: req.entitlements?.limits?.storageOptions || {}
        },
        subscription: req.subscription,
        entitlements: req.entitlements,
        ...details
      });
    } catch (err) {
      next(err);
    }
  }

  static async updateCurrent(req, res, next) {
    try {
      const b = req.body;
      const changingBranding = b.primaryColor !== undefined || b.secondaryColor !== undefined || b.logoUrl !== undefined;
      if (changingBranding && req.entitlements?.modules?.custom_branding === false) {
        throw new EntitlementError('custom_branding');
      }

      const updated = await withTenantContext(req.organizationId, async (t) => {
        const org = await Organization.findByPk(req.organizationId, { transaction: t });
        if (!org) throw new NotFoundError('Organization');

        const orgUpdates = {};
        if (b.name) orgUpdates.name = b.name;
        if (b.legalName) orgUpdates.legal_name = b.legalName;
        if (b.industry) orgUpdates.industry = b.industry;
        if (b.contactEmail) orgUpdates.contact_email = b.contactEmail;
        if (b.contactPhone) orgUpdates.contact_phone = b.contactPhone;
        if (b.country) orgUpdates.country = b.country;
        if (Object.keys(orgUpdates).length > 0) {
          await org.update(orgUpdates, { transaction: t });
        }

        const [settings] = await OrganizationSetting.findOrCreate({
          where: { organization_id: req.organizationId },
          defaults: { organization_id: req.organizationId },
          transaction: t
        });

        const settingUpdates = {};
        if (b.logoUrl !== undefined) settingUpdates.logo_url = b.logoUrl;
        if (b.primaryColor) settingUpdates.primary_color = b.primaryColor;
        if (b.secondaryColor) settingUpdates.secondary_color = b.secondaryColor;
        if (b.defaultLanguage) settingUpdates.default_language = b.defaultLanguage;
        if (b.timezone) settingUpdates.timezone = b.timezone;
        if (b.dateFormat) settingUpdates.date_format = b.dateFormat;
        if (b.timeFormat) settingUpdates.time_format = b.timeFormat;
        if (b.terminology) settingUpdates.terminology = { ...settings.terminology, ...b.terminology };
        if (b.completionPolicy) settingUpdates.completion_policy = { ...settings.completion_policy, ...b.completionPolicy };
        if (b.securityPolicy) settingUpdates.security_policy = { ...settings.security_policy, ...b.securityPolicy };
        if (b.retentionPolicy) settingUpdates.retention_policy = { ...settings.retention_policy, ...b.retentionPolicy };
        if (b.storageDriver !== undefined) {
          const allowed = req.entitlements?.limits?.storageOptions?.allowedDrivers || ['local'];
          if (!allowed.includes(b.storageDriver)) {
            throw new BadRequestError(`Storage driver "${b.storageDriver}" is not available on your current subscription plan.`);
          }
        }
        if (b.dashboardLayout || b.defaultTheme !== undefined || b.storageDriver !== undefined) {
          settingUpdates.dashboard_layout = {
            ...settings.dashboard_layout,
            ...(b.dashboardLayout || {}),
            ...(b.defaultTheme !== undefined ? { defaultTheme: b.defaultTheme === 'dark' ? 'dark' : 'light' } : {}),
            ...(b.storageDriver !== undefined ? { storageDriver: b.storageDriver } : {})
          };
        }

        if (Object.keys(settingUpdates).length > 0) {
          await settings.update(settingUpdates, { transaction: t });
        }

        if (b.completionPolicy) {
          const orgCourses = await Course.findAll({
            where: { organization_id: req.organizationId },
            attributes: ['id'],
            transaction: t
          });
          for (const c of orgCourses) {
            await ProgressService.recalculateCourseEnrollments(req.organizationId, c.id, t);
          }
        }

        return { ...org.toJSON(), settings: settings.toJSON() };
      });

      await auditFromReq(req, 'organization.update_settings', 'organization', req.organizationId, b);
      return res.status(200).json({ success: true, data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async uploadLogo(req, res, next) {
    try {
      if (!req.file || !req.file.mimetype?.startsWith('image/')) {
        throw new BadRequestError('Please upload a valid image file (PNG, JPG, WebP, or SVG)');
      }

      const asset = await saveUploadedAsset({
        organizationId: req.organizationId,
        userId: req.user.id,
        file: req.file,
        maxStorageBytes: req.entitlements?.limits?.maxStorageBytes ?? 5368709120,
        currentStorageBytes: req.organization?.storage_used_bytes ?? 0,
        maxFileSizeMb: req.entitlements?.limits?.storageOptions?.maxFileSizeMb,
        isReusable: false,
        isLogo: true
      });

      await withTenantContext(req.organizationId, async (t) => {
        const [settings] = await OrganizationSetting.findOrCreate({
          where: { organization_id: req.organizationId },
          defaults: { organization_id: req.organizationId },
          transaction: t
        });
        await settings.update({ logo_url: asset.shortUrl }, { transaction: t });
      });

      await auditFromReq(req, 'organization.logo_uploaded', 'organization', req.organizationId, {
        assetId: asset.id,
        shortUrl: asset.shortUrl
      });

      return res.status(201).json({
        success: true,
        logoUrl: asset.shortUrl,
        shortCode: asset.shortCode,
        data: asset
      });
    } catch (err) {
      next(err);
    }
  }

  static async listDomains(req, res, next) {
    try {
      const domains = await withTenantContext(req.organizationId, async (t) => {
        return OrganizationDomain.findAll({
          where: { organization_id: req.organizationId },
          order: [['created_at', 'DESC']],
          transaction: t
        });
      });
      return res.status(200).json({ data: domains });
    } catch (err) {
      next(err);
    }
  }

  static async addDomain(req, res, next) {
    try {
      const { domain } = req.body;
      const token = randomToken(16);
      const row = await withTenantContext(req.organizationId, async (t) => {
        return OrganizationDomain.create(
          {
            organization_id: req.organizationId,
            domain: domain.toLowerCase().trim(),
            verification_token: token
          },
          { transaction: t }
        );
      });
      return res.status(201).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async verifyDomain(req, res, next) {
    try {
      const { id } = req.params;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const dom = await OrganizationDomain.findOne({
          where: { id, organization_id: req.organizationId },
          transaction: t
        });
        if (!dom) throw new NotFoundError('Domain');
        await dom.update({ is_verified: true, verified_at: new Date() }, { transaction: t });
        return dom;
      });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteDomain(req, res, next) {
    try {
      const { id } = req.params;
      await withTenantContext(req.organizationId, async (t) => {
        await OrganizationDomain.destroy({
          where: { id, organization_id: req.organizationId },
          transaction: t
        });
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }
}
