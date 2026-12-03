import express from 'express';
import { z } from 'zod';
import { AssessmentController } from '../controllers/assessment.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveTenant } from '../middleware/tenant.js';
import { requireInstructor, requirePermission } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';

export const assessmentsRouter = express.Router();
assessmentsRouter.use(requireAuth, resolveTenant);

const assessmentSchema = z.object({
  courseId: z.string().uuid(),
  moduleId: z.string().uuid().nullable().optional(),
  rubricId: z.string().uuid().nullable().optional(),
  title: z.string().min(2).max(220),
  description: z.string().nullable().optional(),
  assessmentType: z.enum(['quiz', 'exam', 'assignment', 'survey_eval', 'practice']).default('quiz'),
  timeLimitMinutes: z.coerce.number().int().positive().nullable().optional(),
  maxAttempts: z.coerce.number().int().positive().default(3),
  passingScorePercent: z.coerce.number().min(0).max(100).default(70),
  randomizeQuestions: z.boolean().default(false),
  questionDrawCount: z.coerce.number().int().positive().nullable().optional(),
  allowResubmission: z.boolean().default(true),
  isPublished: z.boolean().optional()
});

const updateAssessmentSchema = assessmentSchema.partial();

const questionSchema = z.object({
  questionType: z.enum(['mcq_single', 'mcq_multi', 'true_false', 'short_answer', 'essay', 'matching', 'file_upload']),
  prompt: z.string().min(1),
  explanation: z.string().nullable().optional(),
  points: z.coerce.number().positive().default(1),
  correctAnswer: z.any().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  isBankItem: z.boolean().default(false),
  sortOrder: z.coerce.number().int().positive().optional(),
  options: z.array(z.object({
    optionText: z.string().min(1),
    matchTarget: z.string().nullable().optional(),
    isCorrect: z.boolean().default(false)
  })).default([])
});

const rubricSchema = z.object({
  title: z.string().min(2).max(180),
  description: z.string().nullable().optional(),
  criteria: z.array(z.object({
    id: z.string().min(1).optional(),
    title: z.string().min(1),
    maxPoints: z.coerce.number().positive(),
    levels: z.array(z.object({
      label: z.string().min(1),
      points: z.coerce.number().min(0),
      description: z.string().optional()
    })).default([])
  })).min(1)
});

// Static sub-routes before /:id
const reopenAssessmentSchema = z.object({
  extraAttempts: z.coerce.number().int().min(0).max(20).optional().default(1),
  reopenAllTimedOut: z.boolean().optional().default(true),
  reopenAllClosed: z.boolean().optional().default(false),
  feedback: z.string().nullable().optional()
});

assessmentsRouter.get('/gradebook/entries', requirePermission('assessments', 'view'), AssessmentController.getGradebook);
assessmentsRouter.get('/rubrics', requirePermission('assessments', 'view'), AssessmentController.listRubrics);
assessmentsRouter.post('/rubrics', requirePermission('assessments', 'edit'), validate(rubricSchema), AssessmentController.createRubric);
assessmentsRouter.delete('/rubrics/:rubricId', requirePermission('assessments', 'edit'), AssessmentController.deleteRubric);

assessmentsRouter.get('/question-bank', requirePermission('assessments', 'view'), AssessmentController.listQuestionBank);
assessmentsRouter.post('/question-bank', requirePermission('assessments', 'edit'), validate(questionSchema), AssessmentController.createBankQuestion);
assessmentsRouter.delete('/question-bank/:questionId', requirePermission('assessments', 'edit'), AssessmentController.deleteBankQuestion);

assessmentsRouter.get('/', requirePermission('assessments', 'view'), AssessmentController.listAssessments);
assessmentsRouter.post(
  '/',
  requirePermission('assessments', 'create'),
  requireInstructor,
  validate(assessmentSchema),
  AssessmentController.createAssessment
);
assessmentsRouter.get('/:id', requirePermission('assessments', 'view'), AssessmentController.getAssessment);
assessmentsRouter.patch('/:id', requirePermission('assessments', 'edit'), validate(updateAssessmentSchema), AssessmentController.updateAssessment);
assessmentsRouter.post('/:id/reopen', requirePermission('assessments', 'approve'), validate(reopenAssessmentSchema), AssessmentController.reopenAssessment);
assessmentsRouter.delete('/:id', requirePermission('assessments', 'edit'), AssessmentController.deleteAssessment);
assessmentsRouter.post('/:id/questions', requirePermission('assessments', 'edit'), validate(questionSchema), AssessmentController.addQuestion);
assessmentsRouter.patch('/:id/questions/:questionId', requirePermission('assessments', 'edit'), validate(questionSchema.partial()), AssessmentController.updateQuestion);
assessmentsRouter.delete('/:id/questions/:questionId', requirePermission('assessments', 'edit'), AssessmentController.deleteQuestion);
assessmentsRouter.post('/:id/import-bank', requirePermission('assessments', 'edit'), AssessmentController.importBankQuestions);

export const attemptsRouter = express.Router();
attemptsRouter.use(requireAuth, resolveTenant);

const startAttemptSchema = z.object({
  assessmentId: z.string().uuid(),
  enrollmentId: z.string().uuid()
});

const submitAttemptSchema = z.object({
  timedOut: z.boolean().optional().default(false),
  answers: z.array(z.object({
    questionId: z.string().uuid(),
    selectedOptionIds: z.array(z.string().uuid()).default([]),
    textResponse: z.string().nullable().optional(),
    matchingResponse: z.record(z.string()).nullable().optional(),
    fileAssetId: z.string().uuid().nullable().optional()
  })).default([])
});

const manualGradeSchema = z.object({
  questionScores: z.array(z.object({
    questionId: z.string().uuid(),
    pointsAwarded: z.coerce.number().min(0),
    isCorrect: z.boolean().nullable().optional(),
    graderFeedback: z.string().nullable().optional()
  })).default([]),
  rubricScores: z.record(z.object({
    points: z.coerce.number().min(0),
    levelLabel: z.string().optional(),
    comment: z.string().optional()
  })).default({}),
  applyRubricAsScore: z.boolean().default(false),
  feedback: z.string().nullable().optional()
});

const resubmissionSchema = z.object({
  feedback: z.string().nullable().optional()
});

const reopenAttemptSchema = z.object({
  feedback: z.string().nullable().optional()
});

attemptsRouter.get('/', requirePermission('assessments', 'view'), AssessmentController.listAttempts);
attemptsRouter.post('/start', requirePermission('assessments', 'view'), validate(startAttemptSchema), AssessmentController.startAttempt);
attemptsRouter.get('/:attemptId', requirePermission('assessments', 'view'), AssessmentController.getAttemptDetail);
attemptsRouter.post('/:attemptId/submit', requirePermission('assessments', 'view'), validate(submitAttemptSchema), AssessmentController.submitAttempt);
attemptsRouter.post('/:attemptId/grade', requirePermission('assessments', 'approve'), validate(manualGradeSchema), AssessmentController.gradeAttempt);
attemptsRouter.post('/:attemptId/resubmission', requirePermission('assessments', 'approve'), validate(resubmissionSchema), AssessmentController.requestResubmission);
attemptsRouter.post('/:attemptId/reopen', requirePermission('assessments', 'approve'), validate(reopenAttemptSchema), AssessmentController.reopenAttempt);
