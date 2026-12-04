import express from 'express';
import { z } from 'zod';
import { EngagementController } from '../controllers/engagement.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveTenant } from '../middleware/tenant.js';
import { requirePermissionOrInstructor } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';

export const engagementRouter = express.Router();
engagementRouter.use(requireAuth, resolveTenant);

// Discussions & Replies
engagementRouter.get('/forums', EngagementController.listForums);
engagementRouter.post('/forums', validate(z.object({
  courseId: z.string().uuid().nullable().optional(),
  title: z.string().min(2).max(220),
  body: z.string().min(2)
})), EngagementController.createForumThread);
engagementRouter.get('/forums/:threadId/posts', EngagementController.listForumPosts);
engagementRouter.post('/forums/:threadId/posts', validate(z.object({
  body: z.string().min(1).max(4000)
})), EngagementController.createForumPost);
engagementRouter.patch('/forums/:threadId/pin', requirePermissionOrInstructor('courses', 'edit'), EngagementController.togglePinThread);
engagementRouter.delete('/forums/:threadId', EngagementController.deleteForumThread);

// Tenant & Course Announcements
engagementRouter.get('/announcements', EngagementController.listAnnouncements);
engagementRouter.post('/announcements', requirePermissionOrInstructor('courses', 'edit'), validate(z.object({
  courseId: z.string().uuid().nullable().optional(),
  title: z.string().min(2).max(220),
  body: z.string().min(2),
  severity: z.enum(['info', 'warning', 'important']).default('info'),
  isPinned: z.boolean().default(false),
  expiresAt: z.string().nullable().optional()
})), EngagementController.createAnnouncement);
engagementRouter.delete('/announcements/:id', requirePermissionOrInstructor('courses', 'edit'), EngagementController.deleteAnnouncement);

// Surveys & Feedback
engagementRouter.get('/surveys', EngagementController.listSurveys);
engagementRouter.post('/surveys', requirePermissionOrInstructor('courses', 'edit'), validate(z.object({
  courseId: z.string().uuid().nullable().optional(),
  title: z.string().min(2).max(200),
  questions: z.array(z.object({
    id: z.string().min(1),
    prompt: z.string().min(2),
    type: z.enum(['rating', 'text', 'choice']).default('text'),
    options: z.array(z.string()).optional()
  })).default([])
})), EngagementController.createSurvey);
engagementRouter.delete('/surveys/:id', requirePermissionOrInstructor('courses', 'edit'), EngagementController.deleteSurvey);
engagementRouter.get('/surveys/:id/results', requirePermissionOrInstructor('courses', 'edit'), EngagementController.getSurveyResults);
engagementRouter.post('/surveys/:id/respond', validate(z.object({
  answers: z.record(z.any()).default({}),
  rating: z.coerce.number().int().min(1).max(5).optional()
})), EngagementController.submitSurvey);

// Automated Reminders On-Demand Trigger
engagementRouter.post('/reminders/dispatch', requirePermissionOrInstructor('courses', 'edit'), EngagementController.dispatchReminders);

export const notificationsRouter = express.Router();
notificationsRouter.use(requireAuth, resolveTenant);
notificationsRouter.get('/', EngagementController.listNotifications);
notificationsRouter.patch('/:id/read', EngagementController.markNotificationRead);
notificationsRouter.delete('/', EngagementController.clearNotifications);
