import { Op } from 'sequelize';
import {
  ForumThread,
  ForumPost,
  Notification,
  Survey,
  SurveyResponse,
  TenantAnnouncement,
  OrganizationMembership,
  User,
  Course,
  withTenantContext
} from '../models/index.js';
import { ForbiddenError, NotFoundError } from '../utils/errors.js';
import { hasInstructorRole } from '../middleware/rbac.js';
import { NotificationService } from '../services/notification.service.js';
import { ReminderService } from '../services/reminder.service.js';
import { auditFromReq } from '../services/audit.service.js';

function canModerateEngagement(req) {
  return Boolean(
    req.membership?.is_org_admin ||
      hasInstructorRole(req.roles || []) ||
      req.effectivePermissions?.['courses:edit'] ||
      req.effectivePermissions?.['courses:manage']
  );
}

export class EngagementController {
  // Discussion Forums & Replies
  static async listForums(req, res, next) {
    try {
      const courseId = req.query.courseId || null;
      const threads = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = { organization_id: req.organizationId };
        if (courseId) whereClause.course_id = courseId;

        const records = await ForumThread.findAll({
          where: whereClause,
          include: [
            {
              model: OrganizationMembership,
              as: 'author',
              include: [{ model: User, as: 'user', attributes: ['full_name'] }]
            },
            { model: Course, as: 'course', attributes: ['id', 'title'] }
          ],
          order: [
            ['is_pinned', 'DESC'],
            ['created_at', 'DESC']
          ],
          transaction: t
        });

        const threadIds = records.map((r) => r.id);
        const posts = threadIds.length
          ? await ForumPost.findAll({
              where: { organization_id: req.organizationId, thread_id: { [Op.in]: threadIds } },
              attributes: ['thread_id'],
              transaction: t
            })
          : [];
        const replyMap = new Map();
        for (const p of posts) {
          replyMap.set(p.thread_id, (replyMap.get(p.thread_id) || 0) + 1);
        }

        return records.map((ft) => ({
          ...ft.toJSON(),
          author_name: ft.author?.user?.full_name || 'Member',
          course_title: ft.course?.title || null,
          reply_count: replyMap.get(ft.id) || 0
        }));
      });

      return res.status(200).json({ data: threads });
    } catch (err) {
      next(err);
    }
  }

  static async createForumThread(req, res, next) {
    try {
      const row = await withTenantContext(req.organizationId, async (t) => {
        const thread = await ForumThread.create(
          {
            organization_id: req.organizationId,
            course_id: req.body.courseId || null,
            author_membership_id: req.membership.id,
            title: req.body.title,
            body: req.body.body
          },
          { transaction: t }
        );

        if (req.body.courseId) {
          await NotificationService.notifyCourseAudience({
            organizationId: req.organizationId,
            courseId: req.body.courseId,
            title: `New Discussion: ${req.body.title}`,
            body: req.body.body.slice(0, 140),
            actionUrl: '/engagement',
            metadata: { type: 'forum_thread', threadId: thread.id, courseId: req.body.courseId },
            transaction: t
          });
        }
        return thread;
      });
      return res.status(201).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async listForumPosts(req, res, next) {
    try {
      const posts = await withTenantContext(req.organizationId, async (t) => {
        const thread = await ForumThread.findOne({
          where: { id: req.params.threadId, organization_id: req.organizationId },
          transaction: t
        });
        if (!thread) throw new NotFoundError('Discussion Thread');

        const rows = await ForumPost.findAll({
          where: { organization_id: req.organizationId, thread_id: thread.id },
          include: [
            {
              model: OrganizationMembership,
              as: 'author',
              include: [{ model: User, as: 'user', attributes: ['full_name'] }]
            }
          ],
          order: [['created_at', 'ASC']],
          transaction: t
        });

        return rows.map((p) => ({
          ...p.toJSON(),
          author_name: p.author?.user?.full_name || 'Member'
        }));
      });

      return res.status(200).json({ data: posts });
    } catch (err) {
      next(err);
    }
  }

  static async createForumPost(req, res, next) {
    try {
      const created = await withTenantContext(req.organizationId, async (t) => {
        const thread = await ForumThread.findOne({
          where: { id: req.params.threadId, organization_id: req.organizationId },
          transaction: t
        });
        if (!thread) throw new NotFoundError('Discussion Thread');

        const post = await ForumPost.create(
          {
            organization_id: req.organizationId,
            thread_id: thread.id,
            author_membership_id: req.membership.id,
            body: req.body.body
          },
          { transaction: t }
        );

        await thread.update({ updated_at: new Date() }, { transaction: t });

        if (thread.author_membership_id && thread.author_membership_id !== req.membership.id) {
          await NotificationService.notifyMemberships({
            organizationId: req.organizationId,
            membershipIds: [thread.author_membership_id],
            title: `New Reply on "${thread.title}"`,
            body: req.body.body.slice(0, 140),
            actionUrl: '/engagement',
            metadata: { type: 'forum_reply', threadId: thread.id, postId: post.id },
            transaction: t
          });
        }

        return post;
      });

      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async togglePinThread(req, res, next) {
    try {
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const thread = await ForumThread.findOne({
          where: { id: req.params.threadId, organization_id: req.organizationId },
          transaction: t
        });
        if (!thread) throw new NotFoundError('Discussion Thread');
        await thread.update({ is_pinned: !thread.is_pinned }, { transaction: t });
        return thread;
      });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteForumThread(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const thread = await ForumThread.findOne({
          where: { id: req.params.threadId, organization_id: req.organizationId },
          transaction: t
        });
        if (!thread) throw new NotFoundError('Discussion Thread');
        if (thread.author_membership_id !== req.membership.id && !canModerateEngagement(req)) {
          throw new ForbiddenError('Only the author, an instructor, or an admin can delete this thread.');
        }
        await thread.destroy({ transaction: t });
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  // Tenant & Course Announcements
  static async listAnnouncements(req, res, next) {
    try {
      const courseId = req.query.courseId || null;
      const now = new Date();
      const rows = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = {
          organization_id: req.organizationId,
          [Op.or]: [{ expires_at: null }, { expires_at: { [Op.gt]: now } }]
        };
        if (courseId) whereClause.course_id = courseId;

        const records = await TenantAnnouncement.findAll({
          where: whereClause,
          include: [
            {
              model: OrganizationMembership,
              as: 'author',
              include: [{ model: User, as: 'user', attributes: ['full_name'] }]
            },
            { model: Course, as: 'course', attributes: ['id', 'title'] }
          ],
          order: [
            ['is_pinned', 'DESC'],
            ['created_at', 'DESC']
          ],
          transaction: t
        });

        return records.map((a) => ({
          ...a.toJSON(),
          author_name: a.author?.user?.full_name || 'Administrator',
          course_title: a.course?.title || null
        }));
      });

      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createAnnouncement(req, res, next) {
    try {
      const b = req.body;
      const created = await withTenantContext(req.organizationId, async (t) => {
        const ann = await TenantAnnouncement.create(
          {
            organization_id: req.organizationId,
            course_id: b.courseId || null,
            author_membership_id: req.membership.id,
            title: b.title,
            body: b.body,
            severity: b.severity || 'info',
            is_pinned: Boolean(b.isPinned),
            expires_at: b.expiresAt ? new Date(b.expiresAt) : null
          },
          { transaction: t }
        );

        if (b.courseId) {
          await NotificationService.notifyCourseAudience({
            organizationId: req.organizationId,
            courseId: b.courseId,
            includeAdmins: true,
            sendEmail: true,
            title: `Announcement: ${b.title}`,
            body: b.body,
            actionUrl: '/engagement',
            metadata: { type: 'tenant_announcement', announcementId: ann.id, courseId: b.courseId },
            transaction: t
          });
        } else {
          const activeMembers = await OrganizationMembership.findAll({
            where: { organization_id: req.organizationId, status: 'active' },
            attributes: ['user_id'],
            transaction: t
          });
          await NotificationService.notifyUsers({
            organizationId: req.organizationId,
            userIds: activeMembers.map((m) => m.user_id),
            sendEmail: true,
            title: `Announcement: ${b.title}`,
            body: b.body,
            actionUrl: '/engagement',
            metadata: { type: 'tenant_announcement', announcementId: ann.id },
            transaction: t
          });
        }

        return ann;
      });

      await auditFromReq(req, 'announcement.created', 'tenant_announcement', created.id, { title: created.title });
      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async deleteAnnouncement(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const ann = await TenantAnnouncement.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!ann) throw new NotFoundError('Announcement');
        await ann.destroy({ transaction: t });
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  // Notifications
  static async listNotifications(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return Notification.findAll({
          where: { organization_id: req.organizationId, user_id: req.user.id },
          order: [['created_at', 'DESC']],
          limit: 50,
          transaction: t
        });
      });
      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async markNotificationRead(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        await Notification.update(
          { is_read: true, read_at: new Date() },
          {
            where: { id: req.params.id, organization_id: req.organizationId, user_id: req.user.id },
            transaction: t
          }
        );
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async clearNotifications(req, res, next) {
    try {
      const deletedCount = await withTenantContext(req.organizationId, async (t) => {
        return Notification.destroy({
          where: { organization_id: req.organizationId, user_id: req.user.id },
          transaction: t
        });
      });
      return res.status(200).json({ success: true, deletedCount });
    } catch (err) {
      next(err);
    }
  }

  // Surveys & Feedback
  static async listSurveys(req, res, next) {
    try {
      const isMod = canModerateEngagement(req);
      const data = await withTenantContext(req.organizationId, async (t) => {
        const surveys = await Survey.findAll({
          where: { organization_id: req.organizationId, is_active: true },
          include: [{ model: Course, as: 'course', attributes: ['id', 'title'], required: false }],
          order: [['created_at', 'DESC']],
          transaction: t
        });

        const surveyIds = surveys.map((s) => s.id);
        const allResponses = surveyIds.length
          ? await SurveyResponse.findAll({
              where: { organization_id: req.organizationId, survey_id: { [Op.in]: surveyIds } },
              transaction: t
            })
          : [];

        return surveys.map((s) => {
          const sResponses = allResponses.filter((r) => r.survey_id === s.id);
          const myResp = sResponses.find((r) => r.membership_id === req.membership.id) || null;
          const rated = sResponses.filter((r) => r.rating !== null && r.rating !== undefined);
          const avgRating = rated.length
            ? Math.round((rated.reduce((sum, r) => sum + Number(r.rating), 0) / rated.length) * 100) / 100
            : null;
          return {
            ...s.toJSON(),
            course_title: s.course?.title || null,
            my_response: myResp,
            ...(isMod ? { response_count: sResponses.length, average_rating: avgRating } : {})
          };
        });
      });
      return res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  }

  static async createSurvey(req, res, next) {
    try {
      const b = req.body;
      const created = await withTenantContext(req.organizationId, async (t) => {
        return Survey.create(
          {
            organization_id: req.organizationId,
            course_id: b.courseId || null,
            title: b.title,
            questions: b.questions || [],
            is_active: true
          },
          { transaction: t }
        );
      });
      await auditFromReq(req, 'survey.created', 'survey', created.id, { title: created.title });
      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async deleteSurvey(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const s = await Survey.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!s) throw new NotFoundError('Survey');
        await s.destroy({ transaction: t });
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async getSurveyResults(req, res, next) {
    try {
      const data = await withTenantContext(req.organizationId, async (t) => {
        const survey = await Survey.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          include: [{ model: Course, as: 'course', attributes: ['id', 'title'], required: false }],
          transaction: t
        });
        if (!survey) throw new NotFoundError('Survey');

        const responses = await SurveyResponse.findAll({
          where: { organization_id: req.organizationId, survey_id: survey.id },
          include: [
            {
              model: OrganizationMembership,
              as: 'membership',
              include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
            }
          ],
          order: [['submitted_at', 'DESC']],
          transaction: t
        });

        const rated = responses.filter((r) => r.rating !== null && r.rating !== undefined);
        const averageRating = rated.length
          ? Math.round((rated.reduce((s, r) => s + Number(r.rating), 0) / rated.length) * 100) / 100
          : null;

        return {
          survey,
          total_responses: responses.length,
          average_rating: averageRating,
          responses: responses.map((r) => ({
            id: r.id,
            respondent_name: r.membership?.user?.full_name || 'Member',
            respondent_email: r.membership?.user?.email || '',
            rating: r.rating,
            answers: r.answers,
            submitted_at: r.submitted_at
          }))
        };
      });
      return res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  }

  static async submitSurvey(req, res, next) {
    try {
      const { answers, rating } = req.body;
      const resp = await withTenantContext(req.organizationId, async (t) => {
        const survey = await Survey.findOne({
          where: { id: req.params.id, organization_id: req.organizationId, is_active: true },
          transaction: t
        });
        if (!survey) throw new NotFoundError('Survey');

        const existing = await SurveyResponse.findOne({
          where: {
            organization_id: req.organizationId,
            survey_id: survey.id,
            membership_id: req.membership.id
          },
          transaction: t
        });

        if (existing) {
          await existing.update(
            {
              answers: answers || {},
              rating: rating ?? existing.rating,
              submitted_at: new Date()
            },
            { transaction: t }
          );
          return existing;
        }

        return SurveyResponse.create(
          {
            organization_id: req.organizationId,
            survey_id: survey.id,
            membership_id: req.membership.id,
            answers: answers || {},
            rating: rating ?? null
          },
          { transaction: t }
        );
      });
      return res.status(200).json({ success: true, data: resp });
    } catch (err) {
      next(err);
    }
  }

  static async dispatchReminders(req, res, next) {
    try {
      const result = await ReminderService.dispatchOrgReminders(req.organizationId);
      await auditFromReq(req, 'reminders.dispatched', 'organization', req.organizationId, result);
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }
}
