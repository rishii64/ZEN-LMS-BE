import { Op, Sequelize } from 'sequelize';
import {
  Enrollment,
  Course,
  Policy,
  PolicyAcknowledgement,
  OrganizationMembership,
  OrganizationSetting,
  User,
  Notification,
  LearningEvent,
  withTenantContext
} from '../models/index.js';
import { NotificationService } from './notification.service.js';

export class ComplianceService {
  /**
   * Escalates overdue mandatory enrollments and missing/expired mandatory policy acknowledgements
   * to each learner's reporting manager (or Tenant Admins as fallback).
   */
  static async runManagerEscalations(organizationId, transaction = null) {
    const dayKey = new Date().toISOString().slice(0, 10);
    const now = new Date();

    const runner = async (t) => {
      const [overdueEnrollments, mandatoryPolicies, activeMembers, adminMembers] = await Promise.all([
        Enrollment.findAll({
          where: {
            organization_id: organizationId,
            is_mandatory: true,
            status: 'active',
            due_date: { [Op.lt]: now }
          },
          include: [
            { model: Course, as: 'course', attributes: ['id', 'title'] },
            {
              model: OrganizationMembership,
              as: 'membership',
              include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
            }
          ],
          transaction: t
        }),
        Policy.findAll({
          where: { organization_id: organizationId, is_mandatory: true, is_active: true },
          transaction: t
        }),
        OrganizationMembership.findAll({
          where: { organization_id: organizationId, status: 'active' },
          include: [{ model: User, as: 'user', attributes: ['id', 'full_name', 'email'] }],
          transaction: t
        }),
        OrganizationMembership.findAll({
          where: { organization_id: organizationId, is_org_admin: true, status: 'active' },
          attributes: ['id', 'user_id'],
          transaction: t
        })
      ]);

      const policyIds = mandatoryPolicies.map((p) => p.id);
      const acks = policyIds.length
        ? await PolicyAcknowledgement.findAll({
            where: { organization_id: organizationId, policy_id: { [Op.in]: policyIds } },
            transaction: t
          })
        : [];
      const ackMap = new Map(acks.map((a) => [`${a.policy_id}:${a.membership_id}`, a]));
      const fallbackAdminIds = adminMembers.map((a) => a.id).filter(Boolean);

      // Group escalation bullets by target manager membership ID
      const byManager = new Map();
      const pushEscalation = (managerIds, itemText) => {
        const recipients = managerIds.length ? managerIds : fallbackAdminIds;
        for (const mgrId of recipients) {
          if (!byManager.has(mgrId)) byManager.set(mgrId, []);
          byManager.get(mgrId).push(itemText);
        }
      };

      for (const enr of overdueEnrollments) {
        const learnerName = enr.membership?.user?.full_name || 'Learner';
        const mgrId = enr.membership?.manager_membership_id;
        const daysOver = Math.max(1, Math.floor((now.getTime() - new Date(enr.due_date).getTime()) / 86400000));
        pushEscalation(
          mgrId ? [mgrId] : [],
          `Overdue mandatory course "${enr.course?.title || 'Course'}" for ${learnerName} (${daysOver}d overdue)`
        );
      }

      let unacknowledgedPoliciesCount = 0;
      for (const pol of mandatoryPolicies) {
        for (const mem of activeMembers) {
          const ack = ackMap.get(`${pol.id}:${mem.id}`);
          const isExpired = Boolean(ack?.expires_at && new Date(ack.expires_at).getTime() < now.getTime());
          if (!ack || isExpired) {
            unacknowledgedPoliciesCount += 1;
            const learnerName = mem.user?.full_name || 'Member';
            const statusText = isExpired ? 'expired policy acknowledgement' : 'missing policy acknowledgement';
            pushEscalation(
              mem.manager_membership_id ? [mem.manager_membership_id] : [],
              `"${pol.title}" (v${pol.version}) ${statusText} for ${learnerName}`
            );
          }
        }
      }

      let notificationsSent = 0;
      for (const [managerMembershipId, items] of byManager.entries()) {
        const mgr = await OrganizationMembership.findByPk(managerMembershipId, {
          attributes: ['user_id'],
          transaction: t
        });
        if (!mgr?.user_id) continue;

        const reminderKey = `escalation:${managerMembershipId}:${dayKey}`;
        const alreadySent = await Notification.findOne({
          where: {
            organization_id: organizationId,
            user_id: mgr.user_id,
            [Op.and]: [
              Sequelize.where(Sequelize.literal(`metadata->>'reminderKey'`), Op.eq, reminderKey)
            ]
          },
          attributes: ['id'],
          transaction: t
        });
        if (alreadySent) continue;

        const preview = items.slice(0, 5).join('; ');
        const extra = items.length > 5 ? ` (+${items.length - 5} more)` : '';
        await NotificationService.notifyUsers({
          organizationId,
          userIds: [mgr.user_id],
          sendEmail: true,
          title: `Manager Compliance Escalation (${items.length} item${items.length === 1 ? '' : 's'})`,
          body: `${preview}${extra}`,
          actionUrl: '/compliance',
          metadata: { type: 'compliance_escalation', reminderKey, itemsCount: items.length },
          transaction: t
        });
        notificationsSent += 1;
      }

      return {
        escalatedManagers: byManager.size,
        overdueEnrollmentsCount: overdueEnrollments.length,
        unacknowledgedPoliciesCount,
        notificationsSent
      };
    };

    return transaction ? runner(transaction) : withTenantContext(organizationId, runner);
  }

  /**
   * Enforces organization retention_policy windows across expired notifications & learning events.
   */
  static async enforceRetention(organizationId, transaction = null) {
    const runner = async (t) => {
      const setting = await OrganizationSetting.findOne({
        where: { organization_id: organizationId },
        transaction: t
      });
      const policy = setting?.retention_policy || {};
      const notifDays = Number(policy.notification_days || 0);
      const eventDays = Number(policy.learning_event_days || 0);

      let notificationsDeleted = 0;
      let learningEventsDeleted = 0;

      if (notifDays >= 7) {
        const cutoff = new Date(Date.now() - notifDays * 86400000);
        notificationsDeleted = await Notification.destroy({
          where: {
            organization_id: organizationId,
            is_read: true,
            created_at: { [Op.lt]: cutoff }
          },
          transaction: t
        });
      }

      if (eventDays >= 30) {
        const cutoff = new Date(Date.now() - eventDays * 86400000);
        learningEventsDeleted = await LearningEvent.destroy({
          where: {
            organization_id: organizationId,
            created_at: { [Op.lt]: cutoff }
          },
          transaction: t
        });
      }

      await setting?.update(
        {
          retention_policy: {
            ...policy,
            last_enforced_at: new Date().toISOString()
          }
        },
        { transaction: t }
      );

      return {
        notificationsDeleted,
        learningEventsDeleted,
        policyApplied: {
          notification_days: notifDays || null,
          learning_event_days: eventDays || null,
          audit_log_days: Number(policy.audit_log_days || 0) || null
        }
      };
    };

    return transaction ? runner(transaction) : withTenantContext(organizationId, runner);
  }
}
