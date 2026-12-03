import crypto from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import {
  Certificate,
  CertificateTemplate,
  Organization,
  OrganizationMembership,
  User,
  Course,
  Enrollment,
  withPlatformContext,
  withTenantContext
} from '../models/index.js';
import { BadRequestError, NotFoundError } from '../utils/errors.js';
import { env } from '../config/env.js';
import { auditFromReq } from '../services/audit.service.js';
import { NotificationService } from '../services/notification.service.js';

function cleanRecipientName(name) {
  const cleaned = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || String(name || '').trim() || 'Learner';
}

function computeExpiresAt(expiresAtInput, validityDaysInput, templateValidityDays, baseDate = new Date()) {
  if (expiresAtInput) {
    const parsed = new Date(expiresAtInput);
    if (Number.isNaN(parsed.getTime())) throw new BadRequestError('Invalid expiration date');
    return parsed;
  }
  const days = validityDaysInput ?? templateValidityDays;
  if (days && Number(days) > 0) {
    return new Date(baseDate.getTime() + Number(days) * 86400000);
  }
  return null;
}

export class CertificateController {
  // Public Verification (No Auth Required)
  static async verifyCertificate(req, res, next) {
    try {
      const cert = await withPlatformContext(async (t) => {
        const record = await Certificate.findOne({
          where: {
            verification_code: req.params.code
          },
          include: [{ model: Organization, as: 'organization', attributes: ['name', 'slug'] }],
          transaction: t
        });
        if (!record) {
          const byNum = await Certificate.findOne({
            where: { certificate_number: req.params.code },
            include: [{ model: Organization, as: 'organization', attributes: ['name', 'slug'] }],
            transaction: t
          });
          return byNum;
        }
        return record;
      });

      if (!cert) throw new NotFoundError('Certificate');
      const isExpired = cert.expires_at && new Date(cert.expires_at) < new Date();
      const valid = !cert.revoked_at && !isExpired;

      return res.status(200).json({
        valid,
        status: cert.revoked_at ? 'revoked' : isExpired ? 'expired' : 'valid',
        certificate: {
          certificate_number: cert.certificate_number,
          verification_code: cert.verification_code,
          recipient_name: cleanRecipientName(cert.recipient_name),
          course_title: cert.course_title,
          issued_at: cert.issued_at,
          expires_at: cert.expires_at,
          revoked_at: cert.revoked_at,
          revocation_reason: cert.revocation_reason,
          organization_name: cert.organization?.name,
          organization_slug: cert.organization?.slug
        }
      });
    } catch (err) {
      next(err);
    }
  }

  static async listCertificates(req, res, next) {
    try {
      const statusFilter = req.query.status ? String(req.query.status).toLowerCase() : null;
      const rows = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = { organization_id: req.organizationId };
        if (req.permissionScope?.scope === 'self') {
          whereClause.membership_id = req.membership.id;
        }

        const certs = await Certificate.findAll({
          where: whereClause,
          include: [{ model: CertificateTemplate, as: 'template', attributes: ['name', 'validity_days'] }],
          order: [['issued_at', 'DESC']],
          transaction: t
        });

        const nowMs = Date.now();
        const mapped = certs.map((c) => {
          const isExpired = Boolean(!c.revoked_at && c.expires_at && new Date(c.expires_at).getTime() < nowMs);
          const effectiveStatus = c.revoked_at ? 'revoked' : isExpired ? 'expired' : 'valid';
          return {
            ...c.toJSON(),
            recipient_name: cleanRecipientName(c.recipient_name),
            template_name: c.template?.name || null,
            template_validity_days: c.template?.validity_days || null,
            is_expired: isExpired,
            effective_status: effectiveStatus,
            verify_url: `${env.APP_BASE_URL}/verify/${c.verification_code}`
          };
        });

        if (statusFilter && ['valid', 'expired', 'revoked'].includes(statusFilter)) {
          return mapped.filter((c) => c.effective_status === statusFilter);
        }
        return mapped;
      });

      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async issueCertificate(req, res, next) {
    try {
      const b = req.body;
      const created = await withTenantContext(req.organizationId, async (t) => {
        const member = await OrganizationMembership.findOne({
          where: { id: b.membershipId, organization_id: req.organizationId },
          include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }],
          transaction: t
        });
        if (!member) throw new NotFoundError('Organization member');

        const course = await Course.findOne({
          where: { id: b.courseId, organization_id: req.organizationId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        const tpl = b.templateId
          ? await CertificateTemplate.findOne({
              where: { id: b.templateId, organization_id: req.organizationId },
              transaction: t
            })
          : await CertificateTemplate.findOne({
              where: { organization_id: req.organizationId },
              order: [
                ['is_default', 'DESC'],
                ['created_at', 'ASC']
              ],
              transaction: t
            });

        const enrollment = await Enrollment.findOne({
          where: { organization_id: req.organizationId, membership_id: member.id, course_id: course.id },
          order: [['created_at', 'DESC']],
          transaction: t
        });

        const expiresAt = computeExpiresAt(b.expiresAt, b.validityDays, tpl?.validity_days || null);
        const certNum = `CERT-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const verifyCode = crypto.randomBytes(12).toString('hex');

        const cert = await Certificate.create(
          {
            organization_id: req.organizationId,
            template_id: tpl?.id || null,
            membership_id: member.id,
            course_id: course.id,
            enrollment_id: enrollment?.id || null,
            certificate_number: certNum,
            verification_code: verifyCode,
            recipient_name: cleanRecipientName(member.user?.full_name),
            course_title: course.title,
            expires_at: expiresAt,
            metadata: { issued_by_membership_id: req.membership.id, manual_issue: true }
          },
          { transaction: t }
        );

        await NotificationService.notifyMemberships({
          organizationId: req.organizationId,
          membershipIds: [member.id],
          title: `Certificate Issued: ${course.title}`,
          body: `Certificate ${certNum} has been issued to your credential wallet.`,
          actionUrl: '/certificates',
          metadata: { type: 'certificate_issued', certificateId: cert.id, courseId: course.id },
          transaction: t
        });

        return cert;
      });

      await auditFromReq(req, 'certificate.issued', 'certificate', created.id, {
        certificateNumber: created.certificate_number,
        courseId: created.course_id
      });
      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async revokeCertificate(req, res, next) {
    try {
      const reason = String(req.body?.reason || '').trim() || 'Revoked by administrator';
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const cert = await Certificate.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!cert) throw new NotFoundError('Certificate');
        if (cert.revoked_at) throw new BadRequestError('Certificate is already revoked.');

        await cert.update(
          {
            revoked_at: new Date(),
            revocation_reason: reason,
            metadata: {
              ...(cert.metadata || {}),
              revoked_by_membership_id: req.membership.id
            }
          },
          { transaction: t }
        );

        await NotificationService.notifyMemberships({
          organizationId: req.organizationId,
          membershipIds: [cert.membership_id],
          title: `Certificate Revoked: ${cert.course_title}`,
          body: `Certificate ${cert.certificate_number} was revoked. Reason: ${reason}`,
          actionUrl: '/certificates',
          metadata: { type: 'certificate_revoked', certificateId: cert.id },
          transaction: t
        });

        return cert;
      });

      await auditFromReq(req, 'certificate.revoked', 'certificate', updated.id, {
        certificateNumber: updated.certificate_number,
        reason
      });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async renewCertificate(req, res, next) {
    try {
      const b = req.body || {};
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const cert = await Certificate.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          include: [{ model: CertificateTemplate, as: 'template' }],
          transaction: t
        });
        if (!cert) throw new NotFoundError('Certificate');
        if (cert.revoked_at) {
          throw new BadRequestError('Revoked certificates cannot be renewed; please issue a new certificate instead.');
        }

        const now = new Date();
        const baseDate = cert.expires_at && new Date(cert.expires_at) > now ? new Date(cert.expires_at) : now;
        const fallbackDays = b.expiresAt ? null : (b.validityDays || cert.template?.validity_days || 365);
        const newExpiresAt = computeExpiresAt(b.expiresAt, fallbackDays, null, baseDate);

        const existingRenewals = Array.isArray(cert.metadata?.renewals) ? cert.metadata.renewals : [];
        const renewalEntry = {
          renewed_at: now.toISOString(),
          previous_expires_at: cert.expires_at,
          new_expires_at: newExpiresAt?.toISOString() || null,
          renewed_by_membership_id: req.membership.id,
          notes: b.notes || null
        };

        await cert.update(
          {
            expires_at: newExpiresAt,
            metadata: {
              ...(cert.metadata || {}),
              renewed_at: now.toISOString(),
              renewals: [...existingRenewals, renewalEntry]
            }
          },
          { transaction: t }
        );

        await NotificationService.notifyMemberships({
          organizationId: req.organizationId,
          membershipIds: [cert.membership_id],
          title: `Certificate Renewed: ${cert.course_title}`,
          body: `Certificate ${cert.certificate_number} has been renewed${newExpiresAt ? ` until ${newExpiresAt.toLocaleDateString('en-US')}` : ''}.`,
          actionUrl: '/certificates',
          metadata: { type: 'certificate_renewed', certificateId: cert.id },
          transaction: t
        });

        return cert;
      });

      await auditFromReq(req, 'certificate.renewed', 'certificate', updated.id, {
        certificateNumber: updated.certificate_number,
        expiresAt: updated.expires_at
      });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async listTemplates(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return CertificateTemplate.findAll({
          where: { organization_id: req.organizationId },
          order: [
            ['is_default', 'DESC'],
            ['created_at', 'DESC']
          ],
          transaction: t
        });
      });
      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createTemplate(req, res, next) {
    try {
      const b = req.body;
      const row = await withTenantContext(req.organizationId, async (t) => {
        if (b.isDefault) {
          await CertificateTemplate.update(
            { is_default: false },
            { where: { organization_id: req.organizationId }, transaction: t }
          );
        }

        return CertificateTemplate.create(
          {
            organization_id: req.organizationId,
            name: b.name,
            title_text: b.titleText || 'Certificate of Completion',
            subtitle_text: b.subtitleText || 'This certifies that',
            body_template: b.bodyTemplate || 'has successfully completed {{course_title}} on {{issued_date}}.',
            signature_name: b.signatureName || null,
            signature_title: b.signatureTitle || null,
            accent_color: b.accentColor || '#2563eb',
            validity_days: b.validityDays || null,
            is_default: Boolean(b.isDefault)
          },
          { transaction: t }
        );
      });

      return res.status(201).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async updateTemplate(req, res, next) {
    try {
      const b = req.body;
      const row = await withTenantContext(req.organizationId, async (t) => {
        const tpl = await CertificateTemplate.findOne({
          where: { id: req.params.templateId, organization_id: req.organizationId },
          transaction: t
        });
        if (!tpl) throw new NotFoundError('Certificate Template');

        if (b.isDefault) {
          await CertificateTemplate.update(
            { is_default: false },
            { where: { organization_id: req.organizationId }, transaction: t }
          );
        }

        const updates = {};
        if (b.name !== undefined) updates.name = b.name;
        if (b.titleText !== undefined) updates.title_text = b.titleText;
        if (b.subtitleText !== undefined) updates.subtitle_text = b.subtitleText;
        if (b.bodyTemplate !== undefined) updates.body_template = b.bodyTemplate;
        if (b.signatureName !== undefined) updates.signature_name = b.signatureName || null;
        if (b.signatureTitle !== undefined) updates.signature_title = b.signatureTitle || null;
        if (b.accentColor !== undefined) updates.accent_color = b.accentColor;
        if (b.validityDays !== undefined) updates.validity_days = b.validityDays || null;
        if (b.isDefault !== undefined) updates.is_default = Boolean(b.isDefault);

        await tpl.update(updates, { transaction: t });
        return tpl;
      });

      return res.status(200).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async deleteTemplate(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        const tpl = await CertificateTemplate.findOne({
          where: { id: req.params.templateId, organization_id: req.organizationId },
          transaction: t
        });
        if (!tpl) throw new NotFoundError('Certificate Template');

        const wasDefault = Boolean(tpl.is_default);
        const tplInfo = { id: tpl.id, name: tpl.name };
        await tpl.destroy({ transaction: t });

        if (wasDefault) {
          const fallback = await CertificateTemplate.findOne({
            where: { organization_id: req.organizationId },
            order: [['created_at', 'DESC']],
            transaction: t
          });
          if (fallback) {
            await fallback.update({ is_default: true }, { transaction: t });
          }
        }
        return tplInfo;
      });

      await auditFromReq(req, 'certificate_template.deleted', 'certificate_template', deleted.id, {
        name: deleted.name
      });
      return res.status(200).json({ success: true, message: 'Certificate template removed' });
    } catch (err) {
      next(err);
    }
  }

  static async downloadPdf(req, res, next) {
    try {
      const cert = await withTenantContext(req.organizationId, async (t) => {
        const record = await Certificate.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          include: [{ model: CertificateTemplate, as: 'template' }],
          transaction: t
        });
        if (!record) throw new NotFoundError('Certificate');
        return record;
      });

      const qrUrl = `${env.APP_BASE_URL}/verify/${cert.verification_code}`;
      const qrDataUrl = await QRCode.toDataURL(qrUrl, { margin: 1, width: 140 });
      const qrBuffer = Buffer.from(qrDataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');

      const doc = new PDFDocument({ layout: 'landscape', size: 'A4', margin: 40 });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${cert.certificate_number}.pdf"`);
      doc.pipe(res);

      const tpl = cert.template;
      const accent = tpl?.accent_color || '#2563eb';
      const isExpired = Boolean(!cert.revoked_at && cert.expires_at && new Date(cert.expires_at) < new Date());

      // Border
      doc.rect(20, 20, 782, 535).lineWidth(3).stroke(cert.revoked_at ? '#dc2626' : accent);
      doc.rect(26, 26, 770, 523).lineWidth(1).stroke('#cbd5e1');

      if (cert.revoked_at) {
        doc.save();
        doc.rect(610, 44, 155, 34).lineWidth(2).stroke('#dc2626');
        doc.fontSize(14).font('Helvetica-Bold').fillColor('#dc2626').text('REVOKED', 610, 54, { width: 155, align: 'center' });
        doc.restore();
      }

      doc.moveDown(2);
      doc.fontSize(14).fillColor('#64748b').text((req.organization?.name || 'Enterprise LMS').toUpperCase(), { align: 'center', characterSpacing: 2 });
      doc.moveDown(0.5);
      doc.fontSize(28).fillColor('#0f172a').font('Helvetica-Bold').text(tpl?.title_text || 'Certificate of Completion', { align: 'center' });
      doc.moveDown(1);
      doc.fontSize(12).font('Helvetica').fillColor('#64748b').text(tpl?.subtitle_text || 'This certifies that', { align: 'center' });
      doc.moveDown(0.8);
      doc.fontSize(24).font('Helvetica-Bold').fillColor(cert.revoked_at ? '#64748b' : accent).text(cleanRecipientName(cert.recipient_name), { align: 'center' });
      doc.moveDown(0.8);

      const issuedDateStr = new Date(cert.issued_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
      const bodyText = (tpl?.body_template || 'has successfully completed {{course_title}} on {{issued_date}}.')
        .replace('{{course_title}}', cert.course_title)
        .replace('{{issued_date}}', issuedDateStr);

      doc.fontSize(13).font('Helvetica').fillColor('#334155').text(bodyText, { align: 'center', width: 600, indent: 90 });
      doc.moveDown(3);

      doc.image(qrBuffer, 80, 405, { width: 88 });
      doc.fontSize(8).font('Helvetica').fillColor('#64748b').text('Scan to Verify Credential', 75, 497);
      doc.fontSize(8).text(`ID: ${cert.certificate_number}`, 75, 509);
      doc.fontSize(8).text(`Code: ${cert.verification_code}`, 75, 521);

      const expiryText = cert.expires_at
        ? `Expires: ${new Date(cert.expires_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })}${isExpired ? ' (EXPIRED)' : ''}`
        : 'Validity: Non-expiring';
      doc.fontSize(8).fillColor(isExpired ? '#dc2626' : '#64748b').text(`Issued: ${issuedDateStr}  |  ${expiryText}`, 220, 515, {
        width: 320,
        align: 'center'
      });
      if (cert.revoked_at) {
        doc.fontSize(8).fillColor('#dc2626').text(
          `Revoked on ${new Date(cert.revoked_at).toLocaleDateString('en-US')}: ${cert.revocation_reason || 'Revoked'}`,
          220,
          527,
          { width: 320, align: 'center' }
        );
      }

      doc.fontSize(12).font('Helvetica-Bold').fillColor('#0f172a').text(tpl?.signature_name || 'Authorized Signatory', 540, 470, { align: 'center', width: 200 });
      doc.fontSize(9).font('Helvetica').fillColor('#64748b').text(tpl?.signature_title || 'Chief Learning Officer', 540, 485, { align: 'center', width: 200 });
      doc.moveTo(540, 465).lineTo(740, 465).stroke('#cbd5e1');

      doc.end();
    } catch (err) {
      next(err);
    }
  }
}
