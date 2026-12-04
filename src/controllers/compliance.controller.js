import { Op } from 'sequelize';
import {
  Enrollment,
  Course,
  Certificate,
  Policy,
  PolicyAcknowledgement,
  EvidenceRecord,
  ContentAsset,
  OrganizationMembership,
  OrganizationSetting,
  Department,
  User,
  withTenantContext
} from '../models/index.js';
import { NotFoundError } from '../utils/errors.js';
import { auditFromReq } from '../services/audit.service.js';
import { NotificationService } from '../services/notification.service.js';
import { ComplianceService } from '../services/compliance.service.js';

function cleanName(name) {
  const cleaned = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || String(name || '').trim() || 'User';
}

export class ComplianceController {
  static async getOverview(req, res, next) {
    try {
      const isComplianceAuditor = Boolean(
        req.membership?.is_org_admin ||
        req.effectivePermissions?.['compliance:view'] ||
        req.effectivePermissions?.['compliance:approve'] ||
        req.effectivePermissions?.['compliance:manage']
      );

      const data = await withTenantContext(req.organizationId, async (t) => {
        const now = new Date();
        const nowMs = now.getTime();
        const thirtyDaysAhead = new Date(nowMs + 30 * 86400 * 1000);

        const enrollmentWhere = isComplianceAuditor
          ? { organization_id: req.organizationId, is_mandatory: true }
          : { organization_id: req.organizationId, is_mandatory: true, membership_id: req.membership.id };
        const certWhere = isComplianceAuditor
          ? { organization_id: req.organizationId, expires_at: { [Op.lte]: thirtyDaysAhead }, revoked_at: null }
          : { organization_id: req.organizationId, expires_at: { [Op.lte]: thirtyDaysAhead }, revoked_at: null, membership_id: req.membership.id };
        const evidenceWhere = isComplianceAuditor
          ? { organization_id: req.organizationId }
          : { organization_id: req.organizationId, membership_id: req.membership.id };

        const [
          mandatoryEnrollments,
          expiredCerts,
          policies,
          allAcks,
          activeMembersOrCount,
          evidence,
          orgSetting
        ] = await Promise.all([
          Enrollment.findAll({
            where: enrollmentWhere,
            include: [
              { model: Course, as: 'course', attributes: ['id', 'title'] },
              {
                model: OrganizationMembership,
                as: 'membership',
                include: [
                  { model: User, as: 'user', attributes: ['full_name', 'email'] },
                  { model: Department, as: 'department', attributes: ['id', 'name'], required: false },
                  {
                    model: OrganizationMembership,
                    as: 'manager',
                    required: false,
                    include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
                  }
                ]
              }
            ],
            transaction: t
          }),
          Certificate.findAll({
            where: certWhere,
            order: [['expires_at', 'ASC']],
            transaction: t
          }),
          Policy.findAll({
            where: { organization_id: req.organizationId, is_active: true },
            order: [['created_at', 'DESC']],
            transaction: t
          }),
          PolicyAcknowledgement.findAll({
            where: { organization_id: req.organizationId },
            transaction: t
          }),
          isComplianceAuditor
            ? OrganizationMembership.findAll({
                where: { organization_id: req.organizationId, status: 'active' },
                attributes: ['id', 'user_id', 'primary_department_id'],
                include: [
                  { model: User, as: 'user', attributes: ['full_name', 'email'] },
                  { model: Department, as: 'department', attributes: ['name'], required: false }
                ],
                transaction: t
              })
            : OrganizationMembership.count({
                where: { organization_id: req.organizationId, status: 'active' },
                transaction: t
              }),
          EvidenceRecord.findAll({
            where: evidenceWhere,
            include: [
              {
                model: OrganizationMembership,
                as: 'membership',
                required: false,
                include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
              },
              {
                model: OrganizationMembership,
                as: 'verifier',
                required: false,
                include: [{ model: User, as: 'user', attributes: ['full_name'] }]
              },
              { model: Course, as: 'course', attributes: ['id', 'title'], required: false },
              { model: ContentAsset, as: 'asset', attributes: ['id', 'file_name', 'metadata'], required: false }
            ],
            order: [['created_at', 'DESC']],
            limit: 100,
            transaction: t
          }),
          OrganizationSetting.findOne({
            where: { organization_id: req.organizationId },
            transaction: t
          })
        ]);

        const totalMandatory = mandatoryEnrollments.length;
        const completedMandatory = mandatoryEnrollments.filter((e) => e.status === 'completed').length;
        const overdueRows = mandatoryEnrollments.filter(
          (e) => e.status === 'active' && e.due_date && new Date(e.due_date).getTime() < nowMs
        );
        const overdueMandatory = overdueRows.length;

        // Department compliance & overdue escalation breakdown (auditors/admins only)
        let departmentCompliance = [];
        let overdueMandatoryList = [];
        if (isComplianceAuditor) {
          const deptStats = new Map();
          for (const e of mandatoryEnrollments) {
            const deptName = e.membership?.department?.name || 'Unassigned';
            if (!deptStats.has(deptName)) {
              deptStats.set(deptName, { department: deptName, total: 0, completed: 0, overdue: 0 });
            }
            const st = deptStats.get(deptName);
            st.total += 1;
            if (e.status === 'completed') st.completed += 1;
            if (e.status === 'active' && e.due_date && new Date(e.due_date).getTime() < nowMs) st.overdue += 1;
          }
          departmentCompliance = Array.from(deptStats.values()).map((d) => ({
            ...d,
            compliance_rate: d.total > 0 ? Math.round((d.completed / d.total) * 100) : 0
          }));

          overdueMandatoryList = overdueRows.map((e) => ({
            enrollment_id: e.id,
            learner_name: cleanName(e.membership?.user?.full_name),
            learner_email: e.membership?.user?.email || '',
            department_name: e.membership?.department?.name || null,
            manager_name: e.membership?.manager?.user?.full_name ? cleanName(e.membership.manager.user.full_name) : null,
            course_id: e.course_id,
            course_title: e.course?.title || 'Course',
            due_date: e.due_date,
            days_overdue: Math.max(1, Math.floor((nowMs - new Date(e.due_date).getTime()) / 86400000))
          }));
        }

        // Policy acknowledgement enrichment
        const activeMembersCount = isComplianceAuditor ? activeMembersOrCount.length : activeMembersOrCount;
        const formattedPolicies = policies.map((p) => {
          const pAcks = allAcks.filter((a) => a.policy_id === p.id);
          const validAckByMemId = new Map();
          for (const a of pAcks) {
            const expired = Boolean(a.expires_at && new Date(a.expires_at).getTime() <= nowMs);
            if (!expired) validAckByMemId.set(a.membership_id, a);
          }
          const myAck = pAcks.find((a) => a.membership_id === req.membership.id) || null;
          const myAckExpired = Boolean(myAck?.expires_at && new Date(myAck.expires_at).getTime() <= nowMs);

          const base = {
            ...p.toJSON(),
            ack_count: validAckByMemId.size,
            expired_ack_count: pAcks.length - validAckByMemId.size,
            total_active_members: activeMembersCount,
            acknowledged_by_me: Boolean(myAck && !myAckExpired),
            my_ack_expired: myAckExpired,
            my_acknowledged_at: myAck?.acknowledged_at || null,
            my_expires_at: myAck?.expires_at || null
          };

          if (isComplianceAuditor) {
            const ackMap = new Map(pAcks.map((a) => [a.membership_id, a]));
            const acknowledged_members = [];
            const pending_members = [];
            for (const m of activeMembersOrCount) {
              const ack = ackMap.get(m.id);
              const isExpired = Boolean(ack?.expires_at && new Date(ack.expires_at).getTime() <= nowMs);
              const memberInfo = {
                membership_id: m.id,
                name: cleanName(m.user?.full_name),
                email: m.user?.email || '',
                department_name: m.department?.name || null
              };
              if (ack && !isExpired) {
                acknowledged_members.push({
                  ...memberInfo,
                  acknowledged_at: ack.acknowledged_at,
                  expires_at: ack.expires_at
                });
              } else {
                pending_members.push({
                  ...memberInfo,
                  expired_ack: Boolean(ack && isExpired),
                  last_expired_at: isExpired ? ack.expires_at : null
                });
              }
            }
            base.acknowledged_members = acknowledged_members;
            base.pending_members = pending_members;
          }

          return base;
        });

        const formattedCerts = expiredCerts.map((c) => ({
          ...c.toJSON(),
          recipient_name: cleanName(c.recipient_name),
          is_expired: Boolean(c.expires_at && new Date(c.expires_at).getTime() < nowMs)
        }));

        const formattedEvidence = evidence.map((ev) => ({
          ...ev.toJSON(),
          submitter_name: ev.membership?.user?.full_name ? cleanName(ev.membership.user.full_name) : 'Member',
          verifier_name: ev.verifier?.user?.full_name ? cleanName(ev.verifier.user.full_name) : null,
          course_title: ev.course?.title || null,
          asset_name: ev.asset?.file_name || null,
          asset_short_url: ev.asset?.metadata?.shortUrl || null
        }));

        return {
          isComplianceAuditor,
          summary: {
            total_mandatory: totalMandatory,
            completed_mandatory: completedMandatory,
            overdue_mandatory: overdueMandatory,
            compliance_rate_percent: totalMandatory > 0 ? Math.round((completedMandatory / totalMandatory) * 100) : 100,
            pending_evidence: formattedEvidence.filter((e) => e.status === 'submitted').length,
            expiring_certs_count: formattedCerts.length
          },
          departmentCompliance,
          overdueMandatoryList,
          expiringOrExpiredCertificates: formattedCerts,
          policies: formattedPolicies,
          evidenceRecords: formattedEvidence,
          retentionPolicy: orgSetting?.retention_policy || {}
        };
      });

      return res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  }

  static async listPolicies(req, res, next) {
    try {
      const policies = await withTenantContext(req.organizationId, async (t) => {
        return Policy.findAll({
          where: { organization_id: req.organizationId },
          order: [['created_at', 'DESC']],
          transaction: t
        });
      });
      return res.status(200).json({ data: policies });
    } catch (err) {
      next(err);
    }
  }

  static async createPolicy(req, res, next) {
    try {
      const b = req.body;
      const policy = await withTenantContext(req.organizationId, async (t) => {
        const created = await Policy.create(
          {
            organization_id: req.organizationId,
            title: b.title,
            version: b.version || '1.0',
            content: b.content,
            is_mandatory: b.isMandatory !== false,
            renewal_days: b.renewalDays || null
          },
          { transaction: t }
        );

        const activeMems = await OrganizationMembership.findAll({
          where: { organization_id: req.organizationId, status: 'active' },
          attributes: ['user_id'],
          transaction: t
        });
        await NotificationService.notifyUsers({
          organizationId: req.organizationId,
          userIds: activeMems.map((m) => m.user_id),
          sendEmail: Boolean(b.isMandatory !== false),
          title: `Policy Published: ${created.title} (v${created.version})`,
          body: created.is_mandatory
            ? 'Mandatory compliance policy requires your acknowledgement.'
            : 'A new organization policy has been published.',
          actionUrl: '/compliance',
          metadata: { type: 'policy_published', policyId: created.id },
          transaction: t
        });

        return created;
      });

      await auditFromReq(req, 'compliance.policy_created', 'policy', policy.id, { title: policy.title });
      return res.status(201).json({ data: policy });
    } catch (err) {
      next(err);
    }
  }

  static async deletePolicy(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const pol = await Policy.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!pol) throw new NotFoundError('Policy');
        await pol.destroy({ transaction: t });
      });
      await auditFromReq(req, 'compliance.policy_deleted', 'policy', req.params.id);
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async acknowledgePolicy(req, res, next) {
    try {
      const ack = await withTenantContext(req.organizationId, async (t) => {
        const policy = await Policy.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!policy) throw new NotFoundError('Policy');

        const expiresAt = policy.renewal_days
          ? new Date(Date.now() + policy.renewal_days * 86400000)
          : null;

        const existing = await PolicyAcknowledgement.findOne({
          where: {
            organization_id: req.organizationId,
            policy_id: policy.id,
            membership_id: req.membership.id
          },
          transaction: t
        });

        if (existing) {
          await existing.update(
            {
              acknowledged_at: new Date(),
              expires_at: expiresAt,
              ip_address: req.ip
            },
            { transaction: t }
          );
          return existing;
        }

        return PolicyAcknowledgement.create(
          {
            organization_id: req.organizationId,
            policy_id: policy.id,
            membership_id: req.membership.id,
            acknowledged_at: new Date(),
            expires_at: expiresAt,
            ip_address: req.ip
          },
          { transaction: t }
        );
      });

      await auditFromReq(req, 'compliance.policy_acknowledged', 'policy', req.params.id);
      return res.status(200).json({ success: true, data: ack });
    } catch (err) {
      next(err);
    }
  }

  static async submitEvidence(req, res, next) {
    try {
      const b = req.body;
      const record = await withTenantContext(req.organizationId, async (t) => {
        return EvidenceRecord.create(
          {
            organization_id: req.organizationId,
            membership_id: req.membership.id,
            course_id: b.courseId || null,
            title: b.title,
            description: b.description || null,
            asset_id: b.assetId || null,
            status: 'submitted'
          },
          { transaction: t }
        );
      });

      await auditFromReq(req, 'compliance.evidence_submitted', 'evidence_record', record.id, { title: record.title });
      return res.status(201).json({ data: record });
    } catch (err) {
      next(err);
    }
  }

  static async reviewEvidence(req, res, next) {
    try {
      const { status, notes } = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const record = await EvidenceRecord.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!record) throw new NotFoundError('Evidence Record');

        await record.update(
          {
            status,
            description: notes ? `${record.description ? `${record.description}\n\n` : ''}[Reviewer note]: ${notes}` : record.description,
            verified_by_membership_id: req.membership.id,
            verified_at: new Date()
          },
          { transaction: t }
        );

        if (record.membership_id) {
          await NotificationService.notifyMemberships({
            organizationId: req.organizationId,
            membershipIds: [record.membership_id],
            sendEmail: true,
            title: `Compliance Evidence ${status === 'verified' ? 'Verified' : 'Rejected'}: ${record.title}`,
            body: notes || `Your evidence submission "${record.title}" was marked as ${status}.`,
            actionUrl: '/compliance',
            metadata: { type: 'evidence_reviewed', evidenceId: record.id, status },
            transaction: t
          });
        }

        return record;
      });

      await auditFromReq(req, 'compliance.evidence_reviewed', 'evidence_record', updated.id, { status });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async runEscalations(req, res, next) {
    try {
      const result = await ComplianceService.runManagerEscalations(req.organizationId);
      await auditFromReq(req, 'compliance.escalations_dispatched', 'organization', req.organizationId, result);
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }

  static async runRetention(req, res, next) {
    try {
      const result = await ComplianceService.enforceRetention(req.organizationId);
      await auditFromReq(req, 'compliance.retention_enforced', 'organization', req.organizationId, result);
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }
}
