import express from 'express';
import { z } from 'zod';
import { ReportController } from '../controllers/report.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveTenant } from '../middleware/tenant.js';
import { requirePermission } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import { ForbiddenError } from '../utils/errors.js';

export const reportsRouter = express.Router();
reportsRouter.use(requireAuth, resolveTenant);

const requireReportAuthorOrExport = (req, res, next) => {
  requirePermission('reports', 'view')(req, res, (err) => {
    if (err) return next(err);
    const allowed =
      req.membership?.is_org_admin ||
      Boolean(
        req.effectivePermissions?.['reports:create'] ||
          req.effectivePermissions?.['reports:export'] ||
          req.effectivePermissions?.['reports:manage']
      );
    if (!allowed) {
      return next(new ForbiddenError('Missing report creation or export permission'));
    }
    return next();
  });
};

reportsRouter.get('/dashboard', ReportController.getDashboard);
reportsRouter.get('/engagement', requirePermission('reports', 'view'), ReportController.getEngagementSummary);
reportsRouter.get('/run', requirePermission('reports', 'view'), ReportController.runReport);
reportsRouter.get('/export', requirePermission('reports', 'export'), ReportController.exportReport);

// Saved Reports
reportsRouter.get('/saved', requirePermission('reports', 'view'), ReportController.listSavedReports);
reportsRouter.post('/saved', requireReportAuthorOrExport, validate(z.object({
  name: z.string().min(2).max(180),
  reportType: z.enum(['enrollments', 'completions', 'assessments', 'certificates', 'attendance', 'engagement']),
  definition: z.record(z.any()).default({})
})), ReportController.createSavedReport);
reportsRouter.delete('/saved/:id', requireReportAuthorOrExport, ReportController.deleteSavedReport);
reportsRouter.get('/saved/:id/run', requirePermission('reports', 'view'), ReportController.runSavedReport);
reportsRouter.get('/saved/:id/export', requirePermission('reports', 'export'), ReportController.exportSavedReport);

// Scheduled Delivery
reportsRouter.get('/schedules', requirePermission('reports', 'view'), ReportController.listSchedules);
reportsRouter.post('/schedules', requireReportAuthorOrExport, validate(z.object({
  savedReportId: z.string().uuid(),
  frequency: z.enum(['daily', 'weekly', 'monthly']).optional(),
  cronExpression: z.string().max(64).optional(),
  recipients: z.array(z.string().email()).min(1),
  exportFormat: z.enum(['csv', 'xlsx', 'pdf']).default('csv'),
  isActive: z.boolean().default(true)
})), ReportController.createSchedule);
reportsRouter.patch('/schedules/:id', requireReportAuthorOrExport, validate(z.object({
  isActive: z.boolean().optional(),
  exportFormat: z.enum(['csv', 'xlsx', 'pdf']).optional(),
  recipients: z.array(z.string().email()).min(1).optional()
})), ReportController.updateSchedule);
reportsRouter.delete('/schedules/:id', requireReportAuthorOrExport, ReportController.deleteSchedule);
reportsRouter.post('/schedules/:id/run-now', requireReportAuthorOrExport, ReportController.runScheduleNow);
