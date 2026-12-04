import express from 'express';
import { z } from 'zod';
import { EnrollmentController } from '../controllers/enrollment.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveTenant } from '../middleware/tenant.js';
import { requirePermission, requirePermissionOrInstructor } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';

export const enrollmentsRouter = express.Router();
enrollmentsRouter.use(requireAuth, resolveTenant);

const enrollSchema = z.object({
  courseId: z.string().uuid(),
  offeringId: z.string().uuid().nullable().optional(),
  membershipIds: z.array(z.string().uuid()).optional(),
  departmentId: z.string().uuid().optional(),
  groupId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),
  isMandatory: z.boolean().default(false),
  dueDate: z.string().datetime().nullable().optional()
});

enrollmentsRouter.get('/', requirePermission('enrollments', 'view'), EnrollmentController.listEnrollments);
enrollmentsRouter.post('/', requirePermissionOrInstructor('enrollments', 'create'), validate(enrollSchema), EnrollmentController.enroll);

// Cohorts / Course Offerings
enrollmentsRouter.get('/offerings', requirePermission('enrollments', 'view'), EnrollmentController.listOfferings);
enrollmentsRouter.post('/offerings', requirePermission('courses', 'edit'), EnrollmentController.createOffering);
enrollmentsRouter.patch('/offerings/:offeringId', requirePermission('courses', 'edit'), EnrollmentController.updateOffering);
enrollmentsRouter.delete('/offerings/:offeringId', requirePermission('courses', 'edit'), EnrollmentController.deleteOffering);

// Live / Classroom Training Sessions & Attendance
enrollmentsRouter.get('/sessions', requirePermission('enrollments', 'view'), EnrollmentController.listSessions);
enrollmentsRouter.get('/sessions/:sessionId/ics', requirePermission('enrollments', 'view'), EnrollmentController.exportSessionIcs);
enrollmentsRouter.post('/sessions', requirePermission('courses', 'edit'), EnrollmentController.createSession);
enrollmentsRouter.patch('/sessions/:sessionId', requirePermission('courses', 'edit'), EnrollmentController.updateSession);
enrollmentsRouter.delete('/sessions/:sessionId', requirePermission('courses', 'edit'), EnrollmentController.deleteSession);
enrollmentsRouter.get('/sessions/:sessionId/attendance', requirePermission('enrollments', 'view'), EnrollmentController.getSessionAttendance);
enrollmentsRouter.post('/sessions/:sessionId/attendance', requirePermission('courses', 'edit'), EnrollmentController.recordAttendance);

// Enrollment lifecycle (edit, approvals, drops, waitlist promotion)
enrollmentsRouter.patch('/:id', requirePermission('enrollments', 'edit'), EnrollmentController.updateEnrollment);
enrollmentsRouter.post('/:id/approve', requirePermission('enrollments', 'edit'), EnrollmentController.approveEnrollment);
enrollmentsRouter.post('/:id/reject', requirePermission('enrollments', 'edit'), EnrollmentController.rejectEnrollment);
enrollmentsRouter.post('/:id/drop', requirePermission('enrollments', 'edit'), EnrollmentController.dropEnrollment);
