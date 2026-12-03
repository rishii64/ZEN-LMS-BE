import express from 'express';
import { z } from 'zod';
import { CertificateController } from '../controllers/certificate.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveTenant } from '../middleware/tenant.js';
import { requirePermission } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';

export const certificatesRouter = express.Router();

// Public QR / verification endpoint (no auth required)
certificatesRouter.get('/verify/:code', CertificateController.verifyCertificate);

certificatesRouter.use(requireAuth, resolveTenant);

const templateSchema = z.object({
  name: z.string().min(2).max(180),
  titleText: z.string().default('Certificate of Completion'),
  subtitleText: z.string().default('This certifies that'),
  bodyTemplate: z.string().default('has successfully completed {{course_title}} on {{issued_date}}.'),
  signatureName: z.string().optional(),
  signatureTitle: z.string().optional(),
  accentColor: z.string().default('#2563eb'),
  validityDays: z.coerce.number().int().positive().nullable().optional(),
  isDefault: z.boolean().default(false)
});

const issueSchema = z.object({
  membershipId: z.string().uuid(),
  courseId: z.string().uuid(),
  templateId: z.string().uuid().nullable().optional(),
  validityDays: z.coerce.number().int().positive().nullable().optional(),
  expiresAt: z.string().nullable().optional()
});

const revokeSchema = z.object({
  reason: z.string().max(1000).optional()
});

const renewSchema = z.object({
  validityDays: z.coerce.number().int().positive().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  notes: z.string().max(500).optional()
});

certificatesRouter.get('/', requirePermission('certificates', 'view'), CertificateController.listCertificates);
certificatesRouter.post('/issue', requirePermission('certificates', 'create'), validate(issueSchema), CertificateController.issueCertificate);
certificatesRouter.get('/templates', requirePermission('certificates', 'view'), CertificateController.listTemplates);
certificatesRouter.post('/templates', requirePermission('certificates', 'create'), validate(templateSchema), CertificateController.createTemplate);
certificatesRouter.patch('/templates/:templateId', requirePermission('certificates', 'create'), validate(templateSchema.partial()), CertificateController.updateTemplate);
certificatesRouter.delete('/templates/:templateId', requirePermission('certificates', 'delete'), CertificateController.deleteTemplate);
certificatesRouter.post('/:id/revoke', requirePermission('certificates', 'delete'), validate(revokeSchema), CertificateController.revokeCertificate);
certificatesRouter.post('/:id/renew', requirePermission('certificates', 'create'), validate(renewSchema), CertificateController.renewCertificate);
certificatesRouter.get('/:id/download', requirePermission('certificates', 'view'), CertificateController.downloadPdf);
certificatesRouter.get('/:id/pdf', requirePermission('certificates', 'view'), CertificateController.downloadPdf);
