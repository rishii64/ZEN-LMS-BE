import { Op, Sequelize } from 'sequelize';
import {
  Organization,
  OrganizationMembership,
  LearningSession,
  Enrollment,
  Certificate,
  Course,
  Notification,
  withPlatformContext,
  withTenantContext
} from '../models/index.js';
import { NotificationService } from './notification.service.js';
import { ComplianceService } from './compliance.service.js';
import { logger } from '../config/logger.js';

function getDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function getWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export class ReminderService {
  static async wasReminderSent(organizationId, userId, reminderKey, transaction) {
    if (!userId || !reminderKey) return true;
    const existing = await Notification.findOne({
      where: {
        organization_id: organizationId,
        user_id: userId,
        [Op.and]: [
          Sequelize.where(
            Sequelize.literal(`metadata->>'reminderKey'`),
            Op.eq,
            reminderKey
          )
        ]
      },
      attributes: ['id'],
      transaction
    });
    return Boolean(existing);
  }

  static async dispatchOrgReminders(organizationId) {
    const now = new Date();
    const in24Hours = new Date(now.getTime() + 24 * 3600 * 1000);
    const in48Hours = new Date(now.getTime() + 48 * 3600 * 1000);
    const in30Days = new Date(now.getTime() + 30 * 86400 * 1000);
    const dayKey = getDayKey(now);
    const weekKey = getWeekKey(now);

    return withTenantContext(organizationId, async (t) => {
      let sessionReminders = 0;
      let dueReminders = 0;
      let certificateReminders = 0;

      // 1. Upcoming live sessions within next 24h
      const upcomingSessions = await LearningSession.findAll({
        where: {
          organization_id: organizationId,
          status: { [Op.in]: ['scheduled', 'rescheduled'] },
          starts_at: { [Op.between]: [now, in24Hours] }
        },
        include: [{ model: Course, as: 'course', attributes: ['id', 'title'] }],
        transaction: t
      });

      for (const s of upcomingSessions) {
        const enrWhere = {
          organization_id: organizationId,
          course_id: s.course_id,
          status: 'active'
        };
        if (s.offering_id) enrWhere.offering_id = s.offering_id;

        const enrollments = await Enrollment.findAll({
          where: enrWhere,
          include: [{ model: OrganizationMembership, as: 'membership', attributes: ['user_id'] }],
          transaction: t
        });

        const candidateUserIds = enrollments.map((e) => e.membership?.user_id).filter(Boolean);
        if (s.instructor_membership_id) {
          const inst = await OrganizationMembership.findByPk(s.instructor_membership_id, {
            attributes: ['user_id'],
            transaction: t
          });
          if (inst?.user_id) candidateUserIds.push(inst.user_id);
        }

        const uniqueUserIds = [...new Set(candidateUserIds)];
        const reminderKey = `session:${s.id}:${dayKey}`;
        const toNotify = [];
        for (const uid of uniqueUserIds) {
          const sent = await this.wasReminderSent(organizationId, uid, reminderKey, t);
          if (!sent) toNotify.push(uid);
        }

        if (toNotify.length > 0) {
          await NotificationService.notifyUsers({
            organizationId,
            userIds: toNotify,
            sendEmail: true,
            title: `Session Reminder: ${s.title}`,
            body: `Your ${String(s.session_type || 'live').replace('_', ' ')} session for ${s.course?.title || 'Course'} starts at ${new Date(s.starts_at).toLocaleString()}.`,
            actionUrl: '/enrollments',
            metadata: { type: 'session_reminder', sessionId: s.id, reminderKey },
            transaction: t
          });
          sessionReminders += toNotify.length;
        }
      }

      // 2. Due-soon (<48h) & overdue active enrollments
      const dueEnrollments = await Enrollment.findAll({
        where: {
          organization_id: organizationId,
          status: 'active',
          due_date: { [Op.ne]: null, [Op.lte]: in48Hours }
        },
        include: [
          { model: Course, as: 'course', attributes: ['id', 'title'] },
          { model: OrganizationMembership, as: 'membership', attributes: ['user_id'] }
        ],
        transaction: t
      });

      for (const e of dueEnrollments) {
        const uid = e.membership?.user_id;
        if (!uid) continue;
        const isOverdue = new Date(e.due_date).getTime() < now.getTime();
        const reminderKey = `enrollment_due:${e.id}:${dayKey}`;
        const sent = await this.wasReminderSent(organizationId, uid, reminderKey, t);
        if (sent) continue;

        await NotificationService.notifyUsers({
          organizationId,
          userIds: [uid],
          sendEmail: true,
          title: isOverdue
            ? `Overdue Training: ${e.course?.title || 'Course'}`
            : `Upcoming Due Date: ${e.course?.title || 'Course'}`,
          body: isOverdue
            ? `Your enrollment in ${e.course?.title || 'Course'} passed its due date (${new Date(e.due_date).toLocaleDateString()}). Please complete it.`
            : `Your enrollment in ${e.course?.title || 'Course'} is due on ${new Date(e.due_date).toLocaleString()}.`,
          actionUrl: `/courses/${e.course_id}`,
          metadata: { type: isOverdue ? 'overdue_reminder' : 'due_soon_reminder', enrollmentId: e.id, reminderKey },
          transaction: t
        });
        dueReminders += 1;
      }

      // 3. Certificates expiring within 30 days
      const expiringCerts = await Certificate.findAll({
        where: {
          organization_id: organizationId,
          revoked_at: null,
          expires_at: { [Op.between]: [now, in30Days] }
        },
        include: [{ model: OrganizationMembership, as: 'membership', attributes: ['user_id'] }],
        transaction: t
      });

      for (const c of expiringCerts) {
        const uid = c.membership?.user_id;
        if (!uid) continue;
        const reminderKey = `cert_expiry:${c.id}:${weekKey}`;
        const sent = await this.wasReminderSent(organizationId, uid, reminderKey, t);
        if (sent) continue;

        await NotificationService.notifyUsers({
          organizationId,
          userIds: [uid],
          sendEmail: true,
          title: `Certificate Expiring Soon: ${c.course_title}`,
          body: `Credential ${c.certificate_number} expires on ${new Date(c.expires_at).toLocaleDateString()}. Contact your administrator for renewal.`,
          actionUrl: '/certificates',
          metadata: { type: 'certificate_expiry_reminder', certificateId: c.id, reminderKey },
          transaction: t
        });
        certificateReminders += 1;
      }

      const escalations = await ComplianceService.runManagerEscalations(organizationId, t);

      return {
        organizationId,
        sessionReminders,
        dueReminders,
        certificateReminders,
        escalationsSent: escalations.notificationsSent,
        totalSent: sessionReminders + dueReminders + certificateReminders + escalations.notificationsSent
      };
    });
  }

  static async dispatchReminders({ organizationId = null } = {}) {
    if (organizationId) {
      return this.dispatchOrgReminders(organizationId);
    }

    const orgs = await withPlatformContext(async (t) =>
      Organization.findAll({ where: { status: 'active' }, attributes: ['id'], transaction: t })
    );

    const summary = {
      organizationsProcessed: 0,
      sessionReminders: 0,
      dueReminders: 0,
      certificateReminders: 0,
      totalSent: 0
    };

    for (const org of orgs) {
      try {
        const res = await this.dispatchOrgReminders(org.id);
        summary.organizationsProcessed += 1;
        summary.sessionReminders += res.sessionReminders;
        summary.dueReminders += res.dueReminders;
        summary.certificateReminders += res.certificateReminders;
        summary.totalSent += res.totalSent;
      } catch (err) {
        logger.warn({ orgId: org.id, err: err.message }, 'Reminder dispatch failed for organization');
      }
    }

    return summary;
  }
}
