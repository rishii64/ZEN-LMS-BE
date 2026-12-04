import { Op } from 'sequelize';
import {
  Notification,
  Organization,
  OrganizationMembership,
  User,
  Enrollment,
  Course,
  withTenantContext
} from '../models/index.js';
import { emitUserNotification } from './socket.service.js';
import { sendNotificationEmail } from './mail.service.js';
import { logger } from '../config/logger.js';

export class NotificationService {
  static async notifyUsers({
    organizationId,
    userIds = [],
    title,
    body,
    actionUrl = null,
    metadata = {},
    sendEmail = false,
    transaction = null
  }) {
    const cleanIds = [...new Set((userIds || []).filter(Boolean))];
    if (cleanIds.length === 0) return [];

    const channels = sendEmail ? ['in_app', 'email'] : ['in_app'];
    const mergedMeta = { ...(metadata || {}), channels };

    const runner = async (t) => {
      const created = [];
      for (const userId of cleanIds) {
        const row = await Notification.create(
          {
            organization_id: organizationId,
            user_id: userId,
            channel: 'in_app',
            title: String(title).slice(0, 220),
            body: String(body || title),
            action_url: actionUrl,
            metadata: mergedMeta
          },
          { transaction: t }
        );
        created.push(row);
      }

      let emailTargets = [];
      let orgName = 'ZenLearn LMS';
      if (sendEmail) {
        const [users, org] = await Promise.all([
          User.findAll({
            where: { id: { [Op.in]: cleanIds }, is_active: true },
            attributes: ['id', 'email', 'full_name'],
            transaction: t
          }),
          organizationId
            ? Organization.findByPk(organizationId, { attributes: ['name'], transaction: t })
            : null
        ]);
        orgName = org?.name || orgName;
        emailTargets = users.filter((u) => Boolean(u.email));
      }

      return { created, emailTargets, orgName };
    };

    const { created, emailTargets, orgName } = transaction
      ? await runner(transaction)
      : await withTenantContext(organizationId, runner);

    setImmediate(() => {
      for (const row of created) {
        emitUserNotification(row.user_id, typeof row.toJSON === 'function' ? row.toJSON() : row);
      }
      if (sendEmail && emailTargets.length > 0) {
        Promise.allSettled(
          emailTargets.map((u) =>
            sendNotificationEmail({
              to: u.email,
              fullName: u.full_name,
              organizationName: orgName,
              title,
              body,
              actionUrl
            })
          )
        ).catch((err) => {
          logger.warn({ err: err.message }, 'Async email notification dispatch warning');
        });
      }
    });

    return created;
  }

  static async notifyMemberships({
    organizationId,
    membershipIds = [],
    extraUserIds = [],
    title,
    body,
    actionUrl = null,
    metadata = {},
    sendEmail = false,
    transaction = null
  }) {
    const cleanMems = [...new Set((membershipIds || []).filter(Boolean))];
    const userIds = [...(extraUserIds || []).filter(Boolean)];

    if (cleanMems.length > 0) {
      const runner = async (t) => {
        const mems = await OrganizationMembership.findAll({
          where: { organization_id: organizationId, id: { [Op.in]: cleanMems }, status: 'active' },
          attributes: ['user_id'],
          transaction: t
        });
        return mems.map((m) => m.user_id);
      };
      const resolved = transaction ? await runner(transaction) : await withTenantContext(organizationId, runner);
      userIds.push(...resolved);
    }

    return this.notifyUsers({
      organizationId,
      userIds,
      title,
      body,
      actionUrl,
      metadata,
      sendEmail,
      transaction
    });
  }

  static async notifyCourseAudience({
    organizationId,
    courseId,
    offeringId = null,
    extraMembershipIds = [],
    extraUserIds = [],
    includeAdmins = false,
    title,
    body,
    actionUrl = null,
    metadata = {},
    sendEmail = false,
    transaction = null
  }) {
    const runner = async (t) => {
      const enrWhere = {
        organization_id: organizationId,
        course_id: courseId,
        status: { [Op.in]: ['active', 'completed', 'pending_approval', 'waitlisted'] }
      };
      if (offeringId) enrWhere.offering_id = offeringId;

      const [enrs, course, admins] = await Promise.all([
        Enrollment.findAll({ where: enrWhere, attributes: ['membership_id'], transaction: t }),
        Course.findOne({
          where: { id: courseId, organization_id: organizationId },
          attributes: ['created_by_membership_id'],
          transaction: t
        }),
        includeAdmins
          ? OrganizationMembership.findAll({
              where: { organization_id: organizationId, is_org_admin: true, status: 'active' },
              attributes: ['user_id'],
              transaction: t
            })
          : []
      ]);

      const membershipIds = [
        ...enrs.map((e) => e.membership_id),
        course?.created_by_membership_id,
        ...(extraMembershipIds || [])
      ].filter(Boolean);

      const userIds = [
        ...admins.map((a) => a.user_id),
        ...(extraUserIds || [])
      ].filter(Boolean);

      return this.notifyMemberships({
        organizationId,
        membershipIds,
        extraUserIds: userIds,
        title,
        body,
        actionUrl,
        metadata,
        sendEmail,
        transaction: t
      });
    };

    return transaction ? runner(transaction) : withTenantContext(organizationId, runner);
  }
}
