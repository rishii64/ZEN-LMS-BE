import { Op } from 'sequelize';
import {
  LearningPath,
  LearningPathItem,
  Course,
  Enrollment,
  CompletionRecord,
  OrganizationMembership,
  withTenantContext
} from '../models/index.js';
import { NotFoundError } from '../utils/errors.js';
import { auditFromReq } from '../services/audit.service.js';

export class LearningPathController {
  static async listLearningPaths(req, res, next) {
    try {
      const paths = await withTenantContext(req.organizationId, async (t) => {
        const records = await LearningPath.findAll({
          where: { organization_id: req.organizationId },
          include: [
            {
              model: LearningPathItem,
              as: 'items',
              include: [{ model: Course, as: 'course', attributes: ['title', 'status', 'estimated_minutes'] }]
            }
          ],
          order: [
            ['created_at', 'DESC'],
            [{ model: LearningPathItem, as: 'items' }, 'sort_order', 'ASC']
          ],
          transaction: t
        });

        const allCourseIds = [
          ...new Set(records.flatMap((p) => (p.items || []).map((i) => i.course_id).filter(Boolean)))
        ];

        const myEnrollments = allCourseIds.length && req.membership?.id
          ? await Enrollment.findAll({
              where: {
                organization_id: req.organizationId,
                membership_id: req.membership.id,
                course_id: { [Op.in]: allCourseIds },
                status: { [Op.notIn]: ['dropped', 'rejected'] }
              },
              include: [{ model: CompletionRecord, as: 'completion', required: false }],
              transaction: t
            })
          : [];

        const enrByCourse = new Map();
        for (const e of myEnrollments) {
          if (!enrByCourse.has(e.course_id)) enrByCourse.set(e.course_id, e);
        }

        const nowMs = Date.now();
        return records.map((p) => {
          const items = (p.items || []).map((i) => {
            const enr = enrByCourse.get(i.course_id);
            const isCompleted = enr?.status === 'completed' || Boolean(enr?.completion?.is_course_completed);
            const pct = enr
              ? Number(enr.completion?.completion_percent ?? (isCompleted ? 100 : 0))
              : 0;
            const isOverdue = Boolean(enr && enr.status === 'active' && enr.due_date && new Date(enr.due_date).getTime() < nowMs);
            return {
              ...i.toJSON(),
              course_title: i.course?.title,
              course_status: i.course?.status,
              estimated_minutes: i.course?.estimated_minutes,
              my_enrollment_status: enr?.status || null,
              my_completion_percent: pct,
              my_assessment_passed: enr?.completion?.assessment_passed ?? null,
              my_last_activity_at: enr?.last_activity_at || null,
              my_due_date: enr?.due_date || null,
              is_overdue: isOverdue
            };
          });

          const requiredItems = items.filter((i) => i.is_required !== false);
          const targetItems = requiredItems.length > 0 ? requiredItems : items;
          const totalCourses = targetItems.length;
          const enrolledCourses = targetItems.filter((i) => Boolean(i.my_enrollment_status)).length;
          const completedCourses = targetItems.filter(
            (i) => i.my_enrollment_status === 'completed' || i.my_completion_percent >= 100
          ).length;
          const overdueCourses = targetItems.filter((i) => i.is_overdue).length;
          const sumPct = targetItems.reduce((acc, i) => acc + (Number(i.my_completion_percent) || 0), 0);
          const completionPercent = totalCourses > 0 ? Math.round((sumPct / totalCourses) * 100) / 100 : 0;

          return {
            ...p.toJSON(),
            items,
            my_progress: {
              total_courses: totalCourses,
              enrolled_courses: enrolledCourses,
              completed_courses: completedCourses,
              overdue_courses: overdueCourses,
              completion_percent: completionPercent,
              is_completed: totalCourses > 0 && completedCourses >= totalCourses
            }
          };
        });
      });

      return res.status(200).json({ data: paths });
    } catch (err) {
      next(err);
    }
  }

  static async createLearningPath(req, res, next) {
    try {
      const b = req.body;
      const slug = `${b.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Math.floor(Math.random() * 9000 + 1000)}`;

      const pathRow = await withTenantContext(req.organizationId, async (t) => {
        const lp = await LearningPath.create(
          {
            organization_id: req.organizationId,
            title: b.title,
            slug,
            description: b.description || null,
            is_mandatory: Boolean(b.isMandatory),
            status: b.status || 'published',
            estimated_hours: b.estimatedHours || 0,
            created_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        if (Array.isArray(b.courseIds)) {
          let order = 1;
          for (const courseId of b.courseIds) {
            await LearningPathItem.create(
              {
                organization_id: req.organizationId,
                learning_path_id: lp.id,
                course_id: courseId,
                sort_order: order++,
                is_required: true
              },
              { transaction: t }
            );
          }
        }

        return lp;
      });

      await auditFromReq(req, 'learning_path.created', 'learning_path', pathRow.id, { title: pathRow.title });
      return res.status(201).json({ data: pathRow });
    } catch (err) {
      next(err);
    }
  }

  static async enrollLearningPath(req, res, next) {
    try {
      const enrolledCount = await withTenantContext(req.organizationId, async (t) => {
        const items = await LearningPathItem.findAll({
          where: { organization_id: req.organizationId, learning_path_id: req.params.id },
          order: [['sort_order', 'ASC']],
          transaction: t
        });

        if (items.length === 0) throw new NotFoundError('Learning Path or items');

        let targetMembers = req.body.membershipIds || [];
        if (req.body.departmentId) {
          const mems = await OrganizationMembership.findAll({
            where: {
              organization_id: req.organizationId,
              primary_department_id: req.body.departmentId,
              status: 'active'
            },
            attributes: ['id'],
            transaction: t
          });
          targetMembers = [...new Set([...targetMembers, ...mems.map((r) => r.id)])];
        }
        if (targetMembers.length === 0) targetMembers = [req.membership.id];

        let count = 0;
        for (const mId of targetMembers) {
          for (const item of items) {
            const [enr, created] = await Enrollment.findOrCreate({
              where: {
                organization_id: req.organizationId,
                course_id: item.course_id,
                membership_id: mId
              },
              defaults: {
                organization_id: req.organizationId,
                course_id: item.course_id,
                membership_id: mId,
                assigned_by_membership_id: req.membership.id,
                assignment_source: 'learning_path',
                status: 'active'
              },
              transaction: t
            });
            if (created) count++;
          }
        }
        return count;
      });

      return res.status(200).json({ success: true, enrolledCount });
    } catch (err) {
      next(err);
    }
  }

  static async updateLearningPath(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const lp = await LearningPath.findOne({
          where: { organization_id: req.organizationId, id: req.params.id },
          transaction: t
        });
        if (!lp) throw new NotFoundError('Learning Path');

        const updates = {};
        if (b.title !== undefined) updates.title = b.title;
        if (b.description !== undefined) updates.description = b.description;
        if (b.isMandatory !== undefined) updates.is_mandatory = Boolean(b.isMandatory);
        if (b.status !== undefined) updates.status = b.status;
        if (b.estimatedHours !== undefined) updates.estimated_hours = Number(b.estimatedHours) || 0;
        await lp.update(updates, { transaction: t });

        if (Array.isArray(b.courseIds)) {
          await LearningPathItem.destroy({
            where: { organization_id: req.organizationId, learning_path_id: lp.id },
            transaction: t
          });
          let order = 1;
          for (const courseId of b.courseIds) {
            await LearningPathItem.create(
              {
                organization_id: req.organizationId,
                learning_path_id: lp.id,
                course_id: courseId,
                sort_order: order++,
                is_required: true
              },
              { transaction: t }
            );
          }
        }
        return lp;
      });

      await auditFromReq(req, 'learning_path.updated', 'learning_path', updated.id, { title: updated.title });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteLearningPath(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        const lp = await LearningPath.findOne({
          where: { organization_id: req.organizationId, id: req.params.id },
          transaction: t
        });
        if (!lp) throw new NotFoundError('Learning Path');
        await LearningPathItem.destroy({
          where: { organization_id: req.organizationId, learning_path_id: lp.id },
          transaction: t
        });
        await lp.destroy({ transaction: t });
        return lp;
      });
      await auditFromReq(req, 'learning_path.deleted', 'learning_path', deleted.id, { title: deleted.title });
      return res.status(200).json({ success: true, message: 'Learning Path deleted' });
    } catch (err) {
      next(err);
    }
  }
}
