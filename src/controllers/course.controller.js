import { Op, fn, col } from 'sequelize';
import {
  Course,
  CourseVersion,
  Module,
  Lesson,
  Category,
  ContentAsset,
  ShortLink,
  Enrollment,
  withPlatformContext,
  withTenantContext
} from '../models/index.js';
import { BadRequestError, NotFoundError, QuotaExceededError } from '../utils/errors.js';
import { parsePagination, paginatedResponse } from '../utils/pagination.js';
import { auditFromReq } from '../services/audit.service.js';
import { createShortLink } from '../services/shortLink.service.js';
import { ProgressService } from '../services/progress.service.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isAssetRestricted(asset) {
  return Boolean(
    asset &&
      (asset.is_reusable === false || asset.metadata?.licensing?.licenseType === 'restricted')
  );
}

async function ensureAssetUsableInCourse(organizationId, assetId, targetCourseId, transaction) {
  if (!assetId) return null;
  const asset = await ContentAsset.findOne({
    where: { id: assetId, organization_id: organizationId },
    transaction
  });
  if (!asset) throw new NotFoundError('Content Asset');

  if (isAssetRestricted(asset)) {
    const otherCourseWhere = {
      organization_id: organizationId,
      thumbnail_asset_id: assetId
    };
    const otherLessonWhere = {
      organization_id: organizationId,
      [Op.or]: [{ asset_id: assetId }, { caption_asset_id: assetId }]
    };
    if (targetCourseId) {
      otherCourseWhere.id = { [Op.ne]: targetCourseId };
      otherLessonWhere.course_id = { [Op.ne]: targetCourseId };
    }
    const [usedInCourse, usedInLesson] = await Promise.all([
      Course.findOne({ where: otherCourseWhere, attributes: ['id'], transaction }),
      Lesson.findOne({ where: otherLessonWhere, attributes: ['id'], transaction })
    ]);
    if (usedInCourse || usedInLesson) {
      throw new BadRequestError(
        'This asset is marked single-use or restricted by license and is already used in another course.'
      );
    }
  }
  return asset;
}

function buildLessonTranslations(existingTranslations, incomingTranslations, altText) {
  const base =
    incomingTranslations && typeof incomingTranslations === 'object'
      ? { ...incomingTranslations }
      : { ...(existingTranslations || {}) };
  if (altText !== undefined) {
    base._accessibility = { ...(base._accessibility || {}), altText: altText || null };
  }
  return base;
}

function formatLessonOutput(lesson) {
  const json = typeof lesson.toJSON === 'function' ? lesson.toJSON() : { ...lesson };
  const mediaAsset = json.mediaAsset || null;
  const captionAsset = json.captionAsset || null;
  return {
    ...json,
    media_url: mediaAsset?.metadata?.shortUrl || null,
    media_mime_type: mediaAsset?.mime_type || null,
    media_kind: mediaAsset?.asset_kind || null,
    media_file_name: mediaAsset?.file_name || null,
    media_license: mediaAsset?.metadata?.licensing || null,
    caption_url: captionAsset?.metadata?.shortUrl || null,
    caption_file_name: captionAsset?.file_name || null,
    alt_text: json.translations?._accessibility?.altText || mediaAsset?.metadata?.altText || null
  };
}

export class CourseController {
  static async listCategories(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return Category.findAll({
          where: { organization_id: req.organizationId },
          order: [['name', 'ASC']],
          transaction: t
        });
      });
      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createCategory(req, res, next) {
    try {
      const b = req.body;
      const slug = b.slug || b.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const row = await withTenantContext(req.organizationId, async (t) => {
        return Category.create(
          {
            organization_id: req.organizationId,
            parent_id: b.parentId || null,
            name: b.name,
            slug,
            description: b.description || null
          },
          { transaction: t }
        );
      });
      return res.status(201).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async deleteCategory(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        const cat = await Category.findOne({
          where: { id: req.params.categoryId, organization_id: req.organizationId },
          transaction: t
        });
        if (!cat) throw new NotFoundError('Category');
        await Course.update(
          { category_id: null },
          { where: { organization_id: req.organizationId, category_id: cat.id }, transaction: t }
        );
        await cat.destroy({ transaction: t });
        return cat;
      });
      await auditFromReq(req, 'courses.category_deleted', 'category', deleted.id, { name: deleted.name });
      return res.status(200).json({ success: true, message: 'Category deleted' });
    } catch (err) {
      next(err);
    }
  }

  static async listCourses(req, res, next) {
    try {
      const pg = parsePagination(req.query);
      const scope = req.permissionScope;
      const statusFilter = req.query.status || null;
      const categoryId = req.query.categoryId || null;
      const isTemplateFilter = req.query.isTemplate;

      const data = await withTenantContext(req.organizationId, async (t) => {
        const andConditions = [{ organization_id: req.organizationId }];

        if (scope?.scope === 'course') {
          const courseIds = scope.scopeEntities?.course || [];
          andConditions.push({
            [Op.or]: [
              { id: { [Op.in]: courseIds } },
              { created_by_membership_id: req.membership.id },
              { status: 'published' }
            ]
          });
        }

        if (statusFilter) andConditions.push({ status: statusFilter });
        if (categoryId) andConditions.push({ category_id: categoryId });
        if (isTemplateFilter === 'true') andConditions.push({ is_template: true });
        else if (isTemplateFilter === 'false') andConditions.push({ is_template: false });

        if (pg.search) {
          andConditions.push({
            [Op.or]: [
              { title: { [Op.iLike]: `%${pg.search}%` } },
              { code: { [Op.iLike]: `%${pg.search}%` } },
              { summary: { [Op.iLike]: `%${pg.search}%` } }
            ]
          });
        }

        const whereClause = { [Op.and]: andConditions };

        const { count, rows } = await Course.findAndCountAll({
          where: whereClause,
          include: [
            { model: Category, as: 'category', required: false },
            { model: ContentAsset, as: 'thumbnailAsset', attributes: ['id', 'file_name', 'metadata'], required: false }
          ],
          limit: pg.limit,
          offset: pg.offset,
          order: [['updated_at', 'DESC']],
          transaction: t
        });

        const courseIds = rows.map((r) => r.id);
        const [lessonCounts, enrollCounts] = courseIds.length
          ? await Promise.all([
              Lesson.findAll({
                where: { organization_id: req.organizationId, course_id: { [Op.in]: courseIds } },
                attributes: ['course_id', [fn('COUNT', col('id')), 'cnt']],
                group: ['course_id'],
                raw: true,
                transaction: t
              }),
              Enrollment.findAll({
                where: { organization_id: req.organizationId, course_id: { [Op.in]: courseIds } },
                attributes: ['course_id', [fn('COUNT', col('id')), 'cnt']],
                group: ['course_id'],
                raw: true,
                transaction: t
              })
            ])
          : [[], []];

        const lessonMap = new Map(lessonCounts.map((r) => [r.course_id, Number(r.cnt)]));
        const enrollMap = new Map(enrollCounts.map((r) => [r.course_id, Number(r.cnt)]));

        const formatted = rows.map((c) => {
          const json = c.toJSON();
          return {
            ...json,
            category_name: c.category?.name || null,
            thumbnail_url: c.thumbnailAsset?.metadata?.shortUrl || null,
            short_url: c.short_code ? `/api/v1/s/${c.short_code}` : null,
            licensing: c.completion_policy?.licensing || { licenseType: 'proprietary', attribution: null },
            alt_text: c.completion_policy?.altText || c.thumbnailAsset?.metadata?.altText || null,
            lessons_count: lessonMap.get(c.id) || 0,
            enrolled_count: enrollMap.get(c.id) || 0
          };
        });

        return paginatedResponse(formatted, count, pg);
      });

      return res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  }

  static async createCourse(req, res, next) {
    try {
      const b = req.body;
      const slug = b.slug || b.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36);

      const result = await withTenantContext(req.organizationId, async (t) => {
        const courseCount = await Course.count({
          where: { organization_id: req.organizationId },
          transaction: t
        });
        const maxCourses = req.entitlements?.limits?.maxCourses ?? 25;
        if (courseCount >= maxCourses) {
          throw new QuotaExceededError(`Maximum course allocation (${maxCourses}) reached for your subscription.`);
        }

        if (b.thumbnailAssetId) {
          await ensureAssetUsableInCourse(req.organizationId, b.thumbnailAssetId, null, t);
        }

        const completionPolicy = {
          mode:
            b.completionPolicy?.mode ||
            (b.completionPolicy?.require_assessment_pass === true || b.completionPolicy?.require_all_required_lessons === false
              ? 'custom'
              : 'inherit'),
          require_all_required_lessons: b.completionPolicy?.require_all_required_lessons ?? true,
          require_assessment_pass: b.completionPolicy?.require_assessment_pass ?? false,
          licensing: {
            licenseType: b.licenseType || 'proprietary',
            attribution: b.licenseAttribution || null
          },
          altText: b.altText || null
        };

        const course = await Course.create(
          {
            organization_id: req.organizationId,
            category_id: b.categoryId || null,
            thumbnail_asset_id: b.thumbnailAssetId || null,
            code: b.code || null,
            title: b.title,
            slug,
            summary: b.summary || null,
            description: b.description || null,
            delivery_mode: b.deliveryMode || 'self_paced',
            status: 'draft',
            language: b.language || 'en',
            estimated_minutes: b.estimatedMinutes || 60,
            is_template: Boolean(b.isTemplate),
            is_mandatory: Boolean(b.isMandatory),
            prerequisite_course_ids: b.prerequisiteCourseIds || [],
            completion_policy: completionPolicy,
            created_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        const version = await CourseVersion.create(
          {
            organization_id: req.organizationId,
            course_id: course.id,
            version_number: 1,
            title: b.title,
            status: 'draft',
            is_current: true,
            created_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        const defaultModule = await Module.create(
          {
            organization_id: req.organizationId,
            course_id: course.id,
            course_version_id: version.id,
            title: 'Module 1: Getting Started',
            sort_order: 1
          },
          { transaction: t }
        );

        return { course, version, defaultModule };
      });

      const short = await createShortLink({
        organizationId: req.organizationId,
        targetType: 'course',
        targetId: result.course.id,
        targetPath: `/courses/${result.course.id}`,
        createdBy: req.user.id
      });

      await withTenantContext(req.organizationId, async (t) => {
        await Course.update(
          { short_code: short.code },
          { where: { id: result.course.id, organization_id: req.organizationId }, transaction: t }
        );
      });

      await auditFromReq(req, 'courses.created', 'course', result.course.id, { title: b.title, shortCode: short.code });
      return res.status(201).json({
        success: true,
        data: {
          ...result.course.toJSON(),
          short_code: short.code,
          short_url: short.shortUrl,
          defaultModuleId: result.defaultModule.id,
          versionId: result.version.id
        }
      });
    } catch (err) {
      next(err);
    }
  }

  static async getCourse(req, res, next) {
    try {
      const idOrCode = req.params.id;
      const whereCourse = UUID_REGEX.test(idOrCode)
        ? { id: idOrCode, organization_id: req.organizationId }
        : { short_code: idOrCode, organization_id: req.organizationId };

      const course = await withTenantContext(req.organizationId, async (t) => {
        const record = await Course.findOne({
          where: whereCourse,
          include: [
            { model: Category, as: 'category' },
            { model: ContentAsset, as: 'thumbnailAsset', attributes: ['id', 'file_name', 'metadata'], required: false }
          ],
          transaction: t
        });
        if (!record) throw new NotFoundError('Course');

        const versions = await CourseVersion.findAll({
          where: { organization_id: req.organizationId, course_id: record.id },
          order: [['version_number', 'DESC']],
          transaction: t
        });
        const currentVersion = versions.find((v) => v.is_current) || versions[0] || null;

        const moduleWhere = {
          organization_id: req.organizationId,
          course_id: record.id
        };
        if (currentVersion) {
          moduleWhere[Op.or] = [{ course_version_id: currentVersion.id }, { course_version_id: null }];
        }

        const modules = await Module.findAll({
          where: moduleWhere,
          include: [
            {
              model: Lesson,
              as: 'lessons',
              include: [
                {
                  model: ContentAsset,
                  as: 'mediaAsset',
                  attributes: ['id', 'file_name', 'mime_type', 'asset_kind', 'is_reusable', 'metadata'],
                  required: false
                },
                {
                  model: ContentAsset,
                  as: 'captionAsset',
                  attributes: ['id', 'file_name', 'mime_type', 'metadata'],
                  required: false
                }
              ]
            }
          ],
          order: [
            ['sort_order', 'ASC'],
            [{ model: Lesson, as: 'lessons' }, 'sort_order', 'ASC']
          ],
          transaction: t
        });

        const prereqIds = Array.isArray(record.prerequisite_course_ids) ? record.prerequisite_course_ids : [];
        const prerequisites = prereqIds.length
          ? await Course.findAll({
              where: { organization_id: req.organizationId, id: { [Op.in]: prereqIds } },
              attributes: ['id', 'title', 'code', 'status'],
              transaction: t
            })
          : [];

        const json = record.toJSON();
        return {
          ...json,
          modules: modules.map((m) => ({
            ...m.toJSON(),
            lessons: (m.lessons || []).map(formatLessonOutput)
          })),
          thumbnail_url: record.thumbnailAsset?.metadata?.shortUrl || null,
          short_url: record.short_code ? `/api/v1/s/${record.short_code}` : null,
          licensing: record.completion_policy?.licensing || { licenseType: 'proprietary', attribution: null },
          alt_text: record.completion_policy?.altText || record.thumbnailAsset?.metadata?.altText || null,
          currentVersion: currentVersion ? currentVersion.toJSON() : null,
          versionsCount: versions.length,
          prerequisites
        };
      });

      return res.status(200).json({ data: course });
    } catch (err) {
      next(err);
    }
  }

  static async updateCourse(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        if (b.thumbnailAssetId && b.thumbnailAssetId !== course.thumbnail_asset_id) {
          await ensureAssetUsableInCourse(req.organizationId, b.thumbnailAssetId, course.id, t);
        }

        const updates = {};
        if (b.title) updates.title = b.title;
        if (b.code !== undefined) updates.code = b.code;
        if (b.categoryId !== undefined) updates.category_id = b.categoryId || null;
        if (b.thumbnailAssetId !== undefined) updates.thumbnail_asset_id = b.thumbnailAssetId || null;
        if (b.summary !== undefined) updates.summary = b.summary;
        if (b.description !== undefined) updates.description = b.description;
        if (b.deliveryMode) updates.delivery_mode = b.deliveryMode;
        if (b.language) updates.language = b.language;
        if (b.estimatedMinutes) updates.estimated_minutes = Number(b.estimatedMinutes);
        if (b.isTemplate !== undefined) updates.is_template = Boolean(b.isTemplate);
        if (b.isMandatory !== undefined) updates.is_mandatory = Boolean(b.isMandatory);
        if (Array.isArray(b.prerequisiteCourseIds)) updates.prerequisite_course_ids = b.prerequisiteCourseIds;

        if (b.completionPolicy || b.licenseType !== undefined || b.licenseAttribution !== undefined || b.altText !== undefined) {
          const existingPolicy = course.completion_policy || {};
          updates.completion_policy = {
            ...existingPolicy,
            ...(b.completionPolicy || {}),
            ...(b.completionPolicy && !b.completionPolicy.mode
              ? { mode: 'custom' }
              : {}),
            licensing: {
              licenseType: b.licenseType ?? existingPolicy.licensing?.licenseType ?? 'proprietary',
              attribution: b.licenseAttribution !== undefined ? b.licenseAttribution : (existingPolicy.licensing?.attribution ?? null)
            },
            altText: b.altText !== undefined ? b.altText : (existingPolicy.altText ?? null)
          };
        }

        await course.update(updates, { transaction: t });
        if (b.completionPolicy) {
          await ProgressService.recalculateCourseEnrollments(req.organizationId, course.id, t);
        }
        return course;
      });

      await auditFromReq(req, 'courses.updated', 'course', updated.id);
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteCourse(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');
        await Course.destroy({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        return course;
      });

      await withPlatformContext(async (t) => {
        await ShortLink.destroy({
          where: { organization_id: req.organizationId, target_type: 'course', target_id: deleted.id },
          transaction: t
        });
      });

      await auditFromReq(req, 'courses.deleted', 'course', deleted.id, { title: deleted.title });
      return res.status(200).json({ success: true, message: 'Course deleted' });
    } catch (err) {
      next(err);
    }
  }

  static async cloneCourse(req, res, next) {
    try {
      const b = req.body || {};
      const cloned = await withTenantContext(req.organizationId, async (t) => {
        const src = await Course.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          include: [
            { model: ContentAsset, as: 'thumbnailAsset', required: false }
          ],
          transaction: t
        });
        if (!src) throw new NotFoundError('Course');

        const courseCount = await Course.count({
          where: { organization_id: req.organizationId },
          transaction: t
        });
        const maxCourses = req.entitlements?.limits?.maxCourses ?? 25;
        if (courseCount >= maxCourses) {
          throw new QuotaExceededError(`Maximum course allocation (${maxCourses}) reached for your subscription.`);
        }

        const newTitle = b.title || `${src.title} (Copy)`;
        const slug = newTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36);
        const canReuseThumb = src.thumbnail_asset_id && !isAssetRestricted(src.thumbnailAsset);

        const newCourse = await Course.create(
          {
            organization_id: req.organizationId,
            category_id: src.category_id,
            thumbnail_asset_id: canReuseThumb ? src.thumbnail_asset_id : null,
            code: b.code !== undefined ? b.code : (src.code ? `${src.code}-COPY` : null),
            title: newTitle,
            slug,
            summary: b.summary !== undefined ? b.summary : src.summary,
            description: src.description,
            delivery_mode: src.delivery_mode,
            status: 'draft',
            language: src.language,
            estimated_minutes: src.estimated_minutes,
            is_template: Boolean(b.isTemplate),
            is_mandatory: src.is_mandatory,
            prerequisite_course_ids: src.prerequisite_course_ids || [],
            completion_policy: src.completion_policy || {},
            created_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        const newVersion = await CourseVersion.create(
          {
            organization_id: req.organizationId,
            course_id: newCourse.id,
            version_number: 1,
            title: newTitle,
            status: 'draft',
            is_current: true,
            changelog: `Cloned from ${src.title}`,
            created_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        const srcVersion = await CourseVersion.findOne({
          where: { organization_id: req.organizationId, course_id: src.id, is_current: true },
          transaction: t
        });
        const srcModules = await Module.findAll({
          where: {
            organization_id: req.organizationId,
            course_id: src.id,
            ...(srcVersion ? { [Op.or]: [{ course_version_id: srcVersion.id }, { course_version_id: null }] } : {})
          },
          include: [
            {
              model: Lesson,
              as: 'lessons',
              include: [
                { model: ContentAsset, as: 'mediaAsset', required: false },
                { model: ContentAsset, as: 'captionAsset', required: false }
              ]
            }
          ],
          order: [
            ['sort_order', 'ASC'],
            [{ model: Lesson, as: 'lessons' }, 'sort_order', 'ASC']
          ],
          transaction: t
        });

        for (const m of srcModules) {
          const newMod = await Module.create(
            {
              organization_id: req.organizationId,
              course_id: newCourse.id,
              course_version_id: newVersion.id,
              title: m.title,
              description: m.description,
              sort_order: m.sort_order
            },
            { transaction: t }
          );

          for (const l of m.lessons || []) {
            const reusableAssetId = l.asset_id && !isAssetRestricted(l.mediaAsset) ? l.asset_id : null;
            const reusableCaptionId = l.caption_asset_id && !isAssetRestricted(l.captionAsset) ? l.caption_asset_id : null;
            await Lesson.create(
              {
                organization_id: req.organizationId,
                course_id: newCourse.id,
                module_id: newMod.id,
                title: l.title,
                content_type: l.content_type,
                body_markdown: l.body_markdown,
                external_url: l.external_url,
                asset_id: reusableAssetId,
                caption_asset_id: reusableCaptionId,
                transcript: l.transcript,
                duration_minutes: l.duration_minutes,
                is_required: l.is_required,
                language: l.language,
                translations: l.translations || {},
                sort_order: l.sort_order
              },
              { transaction: t }
            );
          }
        }

        return newCourse;
      });

      const short = await createShortLink({
        organizationId: req.organizationId,
        targetType: 'course',
        targetId: cloned.id,
        targetPath: `/courses/${cloned.id}`,
        createdBy: req.user.id
      });
      await withTenantContext(req.organizationId, async (t) => {
        await Course.update(
          { short_code: short.code },
          { where: { id: cloned.id, organization_id: req.organizationId }, transaction: t }
        );
      });

      await auditFromReq(req, 'courses.cloned', 'course', cloned.id, { sourceCourseId: req.params.id });
      return res.status(201).json({
        success: true,
        data: { ...cloned.toJSON(), short_code: short.code, short_url: short.shortUrl }
      });
    } catch (err) {
      next(err);
    }
  }

  static async listVersions(req, res, next) {
    try {
      const versions = await withTenantContext(req.organizationId, async (t) => {
        const rows = await CourseVersion.findAll({
          where: { organization_id: req.organizationId, course_id: req.params.id },
          order: [['version_number', 'DESC']],
          transaction: t
        });
        const modRows = await Module.findAll({
          where: { organization_id: req.organizationId, course_id: req.params.id },
          attributes: ['id', 'course_version_id'],
          transaction: t
        });
        const modByVer = new Map();
        for (const m of modRows) {
          modByVer.set(m.course_version_id, (modByVer.get(m.course_version_id) || 0) + 1);
        }
        return rows.map((v) => ({
          ...v.toJSON(),
          modules_count: modByVer.get(v.id) || 0
        }));
      });
      return res.status(200).json({ data: versions });
    } catch (err) {
      next(err);
    }
  }

  static async createVersion(req, res, next) {
    try {
      const b = req.body || {};
      const created = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        const existingVersions = await CourseVersion.findAll({
          where: { organization_id: req.organizationId, course_id: course.id },
          order: [['version_number', 'DESC']],
          transaction: t
        });
        const currentVersion = existingVersions.find((v) => v.is_current) || existingVersions[0] || null;
        const nextVersionNumber = (existingVersions[0]?.version_number || 0) + 1;

        await CourseVersion.update(
          { is_current: false },
          { where: { organization_id: req.organizationId, course_id: course.id }, transaction: t }
        );

        const newVersion = await CourseVersion.create(
          {
            organization_id: req.organizationId,
            course_id: course.id,
            version_number: nextVersionNumber,
            title: b.title || course.title,
            changelog: b.changelog || `Snapshot v${nextVersionNumber}`,
            status: 'draft',
            is_current: true,
            created_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        if (currentVersion) {
          const modules = await Module.findAll({
            where: {
              organization_id: req.organizationId,
              course_id: course.id,
              course_version_id: currentVersion.id
            },
            include: [{ model: Lesson, as: 'lessons' }],
            order: [['sort_order', 'ASC']],
            transaction: t
          });

          for (const m of modules) {
            const copyMod = await Module.create(
              {
                organization_id: req.organizationId,
                course_id: course.id,
                course_version_id: newVersion.id,
                title: m.title,
                description: m.description,
                sort_order: m.sort_order
              },
              { transaction: t }
            );
            for (const l of m.lessons || []) {
              await Lesson.create(
                {
                  organization_id: req.organizationId,
                  course_id: course.id,
                  module_id: copyMod.id,
                  title: l.title,
                  content_type: l.content_type,
                  body_markdown: l.body_markdown,
                  external_url: l.external_url,
                  asset_id: l.asset_id,
                  caption_asset_id: l.caption_asset_id,
                  transcript: l.transcript,
                  duration_minutes: l.duration_minutes,
                  is_required: l.is_required,
                  language: l.language,
                  translations: l.translations || {},
                  sort_order: l.sort_order
                },
                { transaction: t }
              );
            }
          }
        }

        return newVersion;
      });

      await auditFromReq(req, 'courses.version_created', 'course_version', created.id, {
        courseId: req.params.id,
        versionNumber: created.version_number
      });
      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async restoreVersion(req, res, next) {
    try {
      const restored = await withTenantContext(req.organizationId, async (t) => {
        const target = await CourseVersion.findOne({
          where: {
            id: req.params.versionId,
            course_id: req.params.id,
            organization_id: req.organizationId
          },
          transaction: t
        });
        if (!target) throw new NotFoundError('Course Version');

        await CourseVersion.update(
          { is_current: false },
          { where: { organization_id: req.organizationId, course_id: req.params.id }, transaction: t }
        );
        await target.update({ is_current: true }, { transaction: t });

        await Course.update(
          { title: target.title },
          { where: { organization_id: req.organizationId, id: req.params.id }, transaction: t }
        );
        await ProgressService.recalculateCourseEnrollments(req.organizationId, req.params.id, t);
        return target;
      });

      await auditFromReq(req, 'courses.version_restored', 'course_version', restored.id, {
        courseId: req.params.id,
        versionNumber: restored.version_number
      });
      return res.status(200).json({ success: true, data: restored });
    } catch (err) {
      next(err);
    }
  }

  static async transitionCourse(req, res, next) {
    try {
      const { action, changelog } = req.body;
      const statusMap = {
        submit_review: 'in_review',
        approve: 'approved',
        publish: 'published',
        archive: 'archived',
        revert_draft: 'draft'
      };
      const newStatus = statusMap[action];
      if (!newStatus) throw new BadRequestError('Invalid transition action');

      const updated = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        if (action === 'publish') {
          const lessonsCount = await Lesson.count({
            where: { organization_id: req.organizationId, course_id: course.id },
            transaction: t
          });
          if (lessonsCount === 0) {
            throw new BadRequestError('Course cannot be published without at least one lesson');
          }
        }

        const updates = { status: newStatus };
        if (action === 'publish') {
          updates.published_at = new Date();
          updates.approved_by_membership_id = req.membership.id;
        } else if (action === 'approve') {
          updates.approved_by_membership_id = req.membership.id;
        }
        await course.update(updates, { transaction: t });

        await CourseVersion.update(
          {
            status: newStatus,
            published_at: action === 'publish' ? new Date() : undefined,
            changelog: changelog || undefined
          },
          { where: { course_id: course.id, is_current: true }, transaction: t }
        );

        return course;
      });

      await auditFromReq(req, `course.transition_${action}`, 'course', updated.id);
      return res.status(200).json({ success: true, data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async publishCourse(req, res, next) {
    try {
      const published = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        const lessonsCount = await Lesson.count({
          where: { organization_id: req.organizationId, course_id: course.id },
          transaction: t
        });
        if (lessonsCount === 0) {
          throw new BadRequestError('Course cannot be published without at least one lesson');
        }

        await course.update(
          {
            status: 'published',
            published_at: new Date(),
            approved_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        await CourseVersion.update(
          { status: 'published', published_at: new Date() },
          { where: { course_id: course.id, is_current: true }, transaction: t }
        );

        return course;
      });

      await auditFromReq(req, 'courses.published', 'course', published.id);
      return res.status(200).json({ success: true, message: 'Course published', data: published });
    } catch (err) {
      next(err);
    }
  }

  static async addModule(req, res, next) {
    try {
      const b = req.body;
      const mod = await withTenantContext(req.organizationId, async (t) => {
        const currentVersion = await CourseVersion.findOne({
          where: { course_id: req.params.id, organization_id: req.organizationId, is_current: true },
          transaction: t
        });
        if (!currentVersion) throw new NotFoundError('Course Version');

        const existingCount = await Module.count({
          where: { course_id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });

        return Module.create(
          {
            organization_id: req.organizationId,
            course_id: req.params.id,
            course_version_id: currentVersion.id,
            title: b.title,
            description: b.description || null,
            sort_order: b.sortOrder || existingCount + 1
          },
          { transaction: t }
        );
      });

      await auditFromReq(req, 'courses.module_created', 'module', mod.id, { courseId: req.params.id, title: mod.title });
      return res.status(201).json({ data: mod });
    } catch (err) {
      next(err);
    }
  }

  static async updateModule(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const mod = await Module.findOne({
          where: { id: req.params.moduleId, course_id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!mod) throw new NotFoundError('Module');

        const updates = {};
        if (b.title) updates.title = b.title;
        if (b.description !== undefined) updates.description = b.description;
        if (b.sortOrder !== undefined) updates.sort_order = Number(b.sortOrder);

        await mod.update(updates, { transaction: t });
        return mod;
      });
      await auditFromReq(req, 'courses.module_updated', 'module', updated.id);
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteModule(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        const mod = await Module.findOne({
          where: { id: req.params.moduleId, course_id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!mod) throw new NotFoundError('Module');

        await Lesson.destroy({
          where: { module_id: mod.id, course_id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        await mod.destroy({ transaction: t });
        await ProgressService.recalculateCourseEnrollments(req.organizationId, req.params.id, t);
        return mod;
      });
      await auditFromReq(req, 'courses.module_deleted', 'module', deleted.id, { courseId: req.params.id, title: deleted.title });
      return res.status(200).json({ success: true, message: 'Module deleted' });
    } catch (err) {
      next(err);
    }
  }

  static async addLesson(req, res, next) {
    try {
      const b = req.body;
      const lesson = await withTenantContext(req.organizationId, async (t) => {
        if (b.assetId) {
          await ensureAssetUsableInCourse(req.organizationId, b.assetId, req.params.id, t);
        }
        if (b.captionAssetId) {
          await ensureAssetUsableInCourse(req.organizationId, b.captionAssetId, req.params.id, t);
        }

        const translations = buildLessonTranslations({}, b.translations, b.altText);

        const created = await Lesson.create(
          {
            organization_id: req.organizationId,
            course_id: req.params.id,
            module_id: req.params.moduleId,
            title: b.title,
            content_type: b.contentType || 'text',
            body_markdown: b.bodyMarkdown || null,
            external_url: b.externalUrl || null,
            asset_id: b.assetId || null,
            caption_asset_id: b.captionAssetId || null,
            transcript: b.transcript || null,
            language: b.language || 'en',
            translations,
            duration_minutes: b.durationMinutes || 10,
            is_required: b.isRequired !== false,
            sort_order: b.sortOrder || 1
          },
          { transaction: t }
        );
        await ProgressService.recalculateCourseEnrollments(req.organizationId, req.params.id, t);
        return created;
      });

      return res.status(201).json({ data: lesson });
    } catch (err) {
      next(err);
    }
  }

  static async updateLesson(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const lesson = await Lesson.findOne({
          where: { id: req.params.lessonId, organization_id: req.organizationId, course_id: req.params.id },
          transaction: t
        });
        if (!lesson) throw new NotFoundError('Lesson');

        if (b.assetId && b.assetId !== lesson.asset_id) {
          await ensureAssetUsableInCourse(req.organizationId, b.assetId, req.params.id, t);
        }
        if (b.captionAssetId && b.captionAssetId !== lesson.caption_asset_id) {
          await ensureAssetUsableInCourse(req.organizationId, b.captionAssetId, req.params.id, t);
        }

        if (b.moduleId && b.moduleId !== lesson.module_id) {
          const targetMod = await Module.findOne({
            where: { id: b.moduleId, course_id: req.params.id, organization_id: req.organizationId },
            transaction: t
          });
          if (!targetMod) throw new NotFoundError('Module');
        }

        const updates = {};
        if (b.moduleId) updates.module_id = b.moduleId;
        if (b.title) updates.title = b.title;
        if (b.contentType) updates.content_type = b.contentType;
        if (b.bodyMarkdown !== undefined) updates.body_markdown = b.bodyMarkdown;
        if (b.externalUrl !== undefined) updates.external_url = b.externalUrl;
        if (b.assetId !== undefined) updates.asset_id = b.assetId || null;
        if (b.captionAssetId !== undefined) updates.caption_asset_id = b.captionAssetId || null;
        if (b.transcript !== undefined) updates.transcript = b.transcript;
        if (b.language) updates.language = b.language;
        if (b.translations !== undefined || b.altText !== undefined) {
          updates.translations = buildLessonTranslations(lesson.translations, b.translations, b.altText);
        }
        if (b.durationMinutes !== undefined) updates.duration_minutes = Number(b.durationMinutes) || 15;
        if (b.isRequired !== undefined) updates.is_required = Boolean(b.isRequired);
        if (b.sortOrder !== undefined) updates.sort_order = Number(b.sortOrder);

        await lesson.update(updates, { transaction: t });
        await ProgressService.recalculateCourseEnrollments(req.organizationId, req.params.id, t);
        return lesson;
      });

      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteLesson(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        await Lesson.destroy({
          where: { id: req.params.lessonId, organization_id: req.organizationId, course_id: req.params.id },
          transaction: t
        });
        await ProgressService.recalculateCourseEnrollments(req.organizationId, req.params.id, t);
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }
}
