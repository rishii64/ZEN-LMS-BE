import express from 'express';
import { z } from 'zod';
import { ComplianceController } from '../controllers/compliance.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveTenant } from '../middleware/tenant.js';
import { requireEntitlement, requirePermission } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';

export const complianceRouter = express.Router();
complianceRouter.use(requireAuth, resolveTenant);

complianceRouter.get('/overview', requireEntitlement('compliance'), ComplianceController.getOverview);
complianceRouter.get('/policies', requireEntitlement('compliance'), ComplianceController.listPolicies);
complianceRouter.post('/policies', requirePermission('compliance', 'create'), validate(z.object({
  title: z.string().min(2).max(220),
  version: z.string().default('1.0'),
  content: z.string().min(5),
  isMandatory: z.boolean().default(true),
  renewalDays: z.coerce.number().int().positive().nullable().optional()
})), ComplianceController.createPolicy);
complianceRouter.delete('/policies/:id', requirePermission('compliance', 'manage'), ComplianceController.deletePolicy);
complianceRouter.post('/policies/:id/acknowledge', requireEntitlement('compliance'), ComplianceController.acknowledgePolicy);

complianceRouter.post('/evidence', requireEntitlement('compliance'), validate(z.object({
  title: z.string().min(2).max(220),
  description: z.string().optional(),
  courseId: z.string().uuid().nullable().optional(),
  assetId: z.string().uuid().nullable().optional()
})), ComplianceController.submitEvidence);
complianceRouter.patch('/evidence/:id/review', requirePermission('compliance', 'approve'), validate(z.object({
  status: z.enum(['verified', 'rejected']),
  notes: z.string().max(1000).optional()
})), ComplianceController.reviewEvidence);

complianceRouter.post('/escalations/run', requirePermission('compliance', 'approve'), ComplianceController.runEscalations);
complianceRouter.post('/retention/run', requirePermission('compliance', 'manage'), ComplianceController.runRetention);
