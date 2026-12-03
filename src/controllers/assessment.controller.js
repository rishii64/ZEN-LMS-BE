import { Op, fn, col } from 'sequelize';
import {
  Assessment,
  Rubric,
  Question,
  QuestionOption,
  AssessmentAttempt,
  Answer,
  Grade,
  Course,
  Module,
  Category,
  ContentAsset,
  Enrollment,
  OrganizationMembership,
  User,
  withTenantContext
} from '../models/index.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../utils/errors.js';
import { ProgressService } from '../services/progress.service.js';
import { auditFromReq } from '../services/audit.service.js';
import { NotificationService } from '../services/notification.service.js';
import { emitOrgEvent } from '../services/socket.service.js';

function shuffleArray(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function canEditAssessments(req) {
  if (req.membership?.is_org_admin) return true;
  return Boolean(
    req.effectivePermissions?.['assessments:edit'] ||
      req.effectivePermissions?.['assessments:approve'] ||
      req.effectivePermissions?.['assessments:manage']
  );
}

function extractShortAnswerKeys(correctAnswer) {
  if (correctAnswer === null || correctAnswer === undefined) return [];
  if (Array.isArray(correctAnswer)) {
    return correctAnswer.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof correctAnswer === 'object') {
    const list = correctAnswer.acceptedAnswers || correctAnswer.keywords || [];
    return (Array.isArray(list) ? list : [list]).map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  }
  return String(correctAnswer)
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function gradeQuestionResponse(q, submitted) {
  const pts = Number(q.points) || 0;
  const qOpts = q.options || [];

  if (q.question_type === 'mcq_single') {
    const correctOpt = qOpts.find((o) => o.is_correct);
    const userChoice = submitted?.selectedOptionIds?.[0];
    const isCorrect = Boolean(correctOpt && userChoice === correctOpt.id);
    return { isCorrect, awarded: isCorrect ? pts : 0, requiresManualReview: false };
  }

  if (q.question_type === 'mcq_multi') {
    const correctIds = new Set(qOpts.filter((o) => o.is_correct).map((o) => o.id));
    const userIds = new Set(submitted?.selectedOptionIds || []);
    const isCorrect = correctIds.size > 0 && correctIds.size === userIds.size && [...correctIds].every((id) => userIds.has(id));
    return { isCorrect, awarded: isCorrect ? pts : 0, requiresManualReview: false };
  }

  if (q.question_type === 'true_false') {
    const correctOpt = qOpts.find((o) => o.is_correct);
    if (correctOpt) {
      const userChoice = submitted?.selectedOptionIds?.[0];
      const isCorrect = userChoice === correctOpt.id;
      return { isCorrect, awarded: isCorrect ? pts : 0, requiresManualReview: false };
    }
    const expected = String(q.correct_answer ?? '').trim().toLowerCase();
    const actual = String(submitted?.textResponse ?? '').trim().toLowerCase();
    const isCorrect = Boolean(expected && actual === expected);
    return { isCorrect, awarded: isCorrect ? pts : 0, requiresManualReview: false };
  }

  if (q.question_type === 'short_answer') {
    const accepted = extractShortAnswerKeys(q.correct_answer);
    if (accepted.length === 0) {
      return { isCorrect: null, awarded: 0, requiresManualReview: true };
    }
    const actual = String(submitted?.textResponse || '').trim().toLowerCase();
    const isCorrect = Boolean(actual && accepted.some((key) => actual === key || actual.includes(key)));
    return { isCorrect, awarded: isCorrect ? pts : 0, requiresManualReview: false };
  }

  if (q.question_type === 'matching') {
    const pairs = qOpts.filter((o) => o.match_target !== null && o.match_target !== undefined && String(o.match_target).trim() !== '');
    if (pairs.length === 0) {
      return { isCorrect: null, awarded: 0, requiresManualReview: true };
    }
    const resp = submitted?.matchingResponse || {};
    let matched = 0;
    for (const pair of pairs) {
      const provided = resp[pair.id] ?? resp[pair.option_text] ?? '';
      if (String(provided).trim().toLowerCase() === String(pair.match_target).trim().toLowerCase()) {
        matched += 1;
      }
    }
    const awarded = Math.round((matched / pairs.length) * pts * 100) / 100;
    const isCorrect = matched === pairs.length;
    return { isCorrect, awarded, requiresManualReview: false };
  }

  // essay & file_upload always require manual instructor review
  return { isCorrect: null, awarded: 0, requiresManualReview: true };
}

async function syncGradeForAttempt({
  organizationId,
  attempt,
  courseId,
  earned,
  possible,
  percentage,
  passed,
  feedback,
  rubricScores,
  gradedByMembershipId = null,
  transaction
}) {
  const existingGrade = await Grade.findOne({
    where: { organization_id: organizationId, attempt_id: attempt.id },
    transaction
  });

  const payload = {
    total_score: earned,
    max_score: possible,
    percentage: percentage ?? 0,
    passed: Boolean(passed),
    graded_at: new Date()
  };
  if (feedback !== undefined) payload.feedback = feedback;
  if (rubricScores !== undefined) payload.rubric_scores = rubricScores;
  if (gradedByMembershipId !== undefined) payload.graded_by_membership_id = gradedByMembershipId;

  if (existingGrade) {
    return existingGrade.update(payload, { transaction });
  }

  return Grade.create(
    {
      organization_id: organizationId,
      attempt_id: attempt.id,
      membership_id: attempt.membership_id,
      course_id: courseId,
      rubric_scores: rubricScores || {},
      total_score: earned,
      max_score: possible,
      percentage: percentage ?? 0,
      passed: Boolean(passed),
      feedback: feedback ?? null,
      graded_by_membership_id: gradedByMembershipId,
      graded_at: new Date()
    },
    { transaction }
  );
}

/**
 * Automatically closes any in-progress attempts past expires_at as timed_out and syncs Gradebook rows.
 */
async function expireTimedOutAttempts({ organizationId, assessmentId = null, membershipId = null, transaction }) {
  const whereClause = {
    organization_id: organizationId,
    status: 'in_progress',
    expires_at: { [Op.lt]: new Date() }
  };
  if (assessmentId) whereClause.assessment_id = assessmentId;
  if (membershipId) whereClause.membership_id = membershipId;

  const expiredAttempts = await AssessmentAttempt.findAll({
    where: whereClause,
    include: [{ model: Assessment, as: 'assessment', attributes: ['id', 'course_id'] }],
    transaction
  });

  for (const att of expiredAttempts) {
    const questions = await Question.findAll({
      where: { organization_id: organizationId, assessment_id: att.assessment_id },
      transaction
    });
    const orderSet = att.question_order?.length ? new Set(att.question_order) : null;
    const possible = questions
      .filter((q) => !orderSet || orderSet.has(q.id))
      .reduce((sum, q) => sum + (Number(q.points) || 0), 0);

    await att.update(
      {
        status: 'timed_out',
        submitted_at: att.expires_at || new Date(),
        graded_at: new Date(),
        score_earned: 0,
        score_possible: possible,
        percentage: 0,
        passed: false
      },
      { transaction }
    );

    if (att.assessment) {
      await syncGradeForAttempt({
        organizationId,
        attempt: att,
        courseId: att.assessment.course_id,
        earned: 0,
        possible,
        percentage: 0,
        passed: false,
        feedback: 'Time failure — assessment time limit expired.',
        transaction
      });
    }
    await ProgressService.recalculateEnrollmentCompletion(organizationId, att.enrollment_id, transaction);
  }
}

/**
 * Marks a closed/expired attempt (and latest finished attempt for the same learner) as reopened
 * (`resubmission_requested`) so the learner can start a fresh attempt, syncing Gradebook and notifying.
 */
async function markAttemptReopened({
  organizationId,
  attempt,
  graderMembershipId,
  feedback,
  titlePrefix,
  eventType,
  transaction
}) {
  await attempt.update(
    {
      status: 'resubmission_requested',
      passed: false,
      graded_at: new Date(),
      graded_by_membership_id: graderMembershipId
    },
    { transaction }
  );

  // Also ensure the learner's latest non-in_progress attempt reflects the reopened flag for startAttempt gating
  const latestFinished = await AssessmentAttempt.findOne({
    where: {
      organization_id: organizationId,
      assessment_id: attempt.assessment_id,
      membership_id: attempt.membership_id,
      status: { [Op.ne]: 'in_progress' }
    },
    order: [['attempt_number', 'DESC']],
    transaction
  });

  if (latestFinished && latestFinished.id !== attempt.id) {
    await latestFinished.update(
      {
        status: 'resubmission_requested',
        passed: false,
        graded_at: new Date(),
        graded_by_membership_id: graderMembershipId
      },
      { transaction }
    );
  }

  const targetForGrade = latestFinished || attempt;
  await syncGradeForAttempt({
    organizationId,
    attempt: targetForGrade,
    courseId: attempt.assessment.course_id,
    earned: Number(targetForGrade.score_earned) || 0,
    possible: Number(targetForGrade.score_possible) || 0,
    percentage: Number(targetForGrade.percentage) || 0,
    passed: false,
    feedback,
    gradedByMembershipId: graderMembershipId,
    transaction
  });

  await ProgressService.recalculateEnrollmentCompletion(organizationId, attempt.enrollment_id, transaction);

  await NotificationService.notifyMemberships({
    organizationId,
    membershipIds: [attempt.membership_id],
    title: `${titlePrefix}: ${attempt.assessment?.title || 'Assessment'}`,
    body: feedback,
    actionUrl: '/assessments',
    metadata: { type: eventType, attemptId: attempt.id, assessmentId: attempt.assessment_id },
    transaction
  });
}

async function createQuestionWithOptions({ organizationId, assessmentId, body, isBankItem, transaction }) {
  const maxSortOrder = assessmentId
    ? ((await Question.max('sort_order', {
        where: { organization_id: organizationId, assessment_id: assessmentId },
        transaction
      })) || 0)
    : 0;

  const q = await Question.create(
    {
      organization_id: organizationId,
      assessment_id: assessmentId || null,
      category_id: body.categoryId || null,
      question_type: body.questionType,
      prompt: body.prompt,
      explanation: body.explanation || null,
      points: body.points ?? 1,
      correct_answer: body.correctAnswer !== undefined ? body.correctAnswer : null,
      sort_order: body.sortOrder ?? maxSortOrder + 1,
      is_bank_item: Boolean(isBankItem)
    },
    { transaction }
  );

  const options = [];
  if (Array.isArray(body.options)) {
    let optOrder = 1;
    for (const opt of body.options) {
      const createdOpt = await QuestionOption.create(
        {
          organization_id: organizationId,
          question_id: q.id,
          option_text: opt.optionText,
          match_target: opt.matchTarget || null,
          is_correct: Boolean(opt.isCorrect),
          sort_order: optOrder++
        },
        { transaction }
      );
      options.push(createdOpt.toJSON());
    }
  }

  return { ...q.toJSON(), options };
}

function sanitizeQuestionForLearner(q) {
  const json = typeof q.toJSON === 'function' ? q.toJSON() : { ...q };
  delete json.correct_answer;
  delete json.explanation;
  const cleanOpts = (json.options || []).map((o) => {
    const copy = { ...o };
    delete copy.is_correct;
    return copy;
  });
  if (json.question_type === 'matching') {
    json.match_targets = shuffleArray(cleanOpts.map((o) => o.match_target).filter(Boolean));
    json.options = cleanOpts.map(({ match_target: _mt, ...rest }) => rest);
  } else {
    json.options = cleanOpts;
  }
  return json;
}

export class AssessmentController {
  // Rubrics
  static async listRubrics(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return Rubric.findAll({
          where: { organization_id: req.organizationId },
          order: [['created_at', 'DESC']],
          transaction: t
        });
      });
      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createRubric(req, res, next) {
    try {
      const b = req.body;
      const criteria = (b.criteria || []).map((c, idx) => ({
        id: c.id || `crit_${idx + 1}_${Date.now().toString(36)}`,
        title: c.title,
        maxPoints: Number(c.maxPoints) || 10,
        levels: c.levels || []
      }));

      const rubric = await withTenantContext(req.organizationId, async (t) => {
        return Rubric.create(
          {
            organization_id: req.organizationId,
            title: b.title,
            description: b.description || null,
            criteria
          },
          { transaction: t }
        );
      });

      await auditFromReq(req, 'rubric.created', 'rubric', rubric.id, { title: rubric.title });
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'rubric_created', rubricId: rubric.id });
      return res.status(201).json({ data: rubric });
    } catch (err) {
      next(err);
    }
  }

  static async deleteRubric(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        return Rubric.destroy({
          where: { organization_id: req.organizationId, id: req.params.rubricId },
          transaction: t
        });
      });
      if (!deleted) throw new NotFoundError('Rubric');
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'rubric_deleted', rubricId: req.params.rubricId });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  // Question Bank
  static async listQuestionBank(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = { organization_id: req.organizationId, is_bank_item: true };
        if (req.query.questionType) whereClause.question_type = req.query.questionType;
        if (req.query.categoryId) whereClause.category_id = req.query.categoryId;

        return Question.findAll({
          where: whereClause,
          include: [
            { model: QuestionOption, as: 'options' },
            { model: Category, as: 'category', attributes: ['id', 'name'] }
          ],
          order: [
            ['created_at', 'DESC'],
            [{ model: QuestionOption, as: 'options' }, 'sort_order', 'ASC']
          ],
          transaction: t
        });
      });
      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createBankQuestion(req, res, next) {
    try {
      const question = await withTenantContext(req.organizationId, async (t) => {
        return createQuestionWithOptions({
          organizationId: req.organizationId,
          assessmentId: null,
          body: req.body,
          isBankItem: true,
          transaction: t
        });
      });
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'question_created', assessmentId: req.params.id });
      return res.status(201).json({ data: question });
    } catch (err) {
      next(err);
    }
  }

  static async deleteBankQuestion(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        const q = await Question.findOne({
          where: { organization_id: req.organizationId, id: req.params.questionId, is_bank_item: true },
          transaction: t
        });
        if (!q) throw new NotFoundError('Bank Question');
        if (q.assessment_id) {
          await q.update({ is_bank_item: false }, { transaction: t });
        } else {
          await q.destroy({ transaction: t });
        }
        return true;
      });
      return res.status(200).json({ success: deleted });
    } catch (err) {
      next(err);
    }
  }

  static async importBankQuestions(req, res, next) {
    try {
      const questionIds = Array.isArray(req.body?.questionIds) ? req.body.questionIds : [];
      if (questionIds.length === 0) {
        throw new BadRequestError('Provide at least one questionId to import.');
      }

      const imported = await withTenantContext(req.organizationId, async (t) => {
        const assessment = await Assessment.findOne({
          where: { organization_id: req.organizationId, id: req.params.id },
          transaction: t
        });
        if (!assessment) throw new NotFoundError('Assessment');

        const bankItems = await Question.findAll({
          where: { organization_id: req.organizationId, id: { [Op.in]: questionIds }, is_bank_item: true },
          include: [{ model: QuestionOption, as: 'options' }],
          order: [[{ model: QuestionOption, as: 'options' }, 'sort_order', 'ASC']],
          transaction: t
        });

        let maxSort = (await Question.max('sort_order', {
          where: { organization_id: req.organizationId, assessment_id: assessment.id },
          transaction: t
        })) || 0;

        const created = [];
        for (const item of bankItems) {
          maxSort += 1;
          const cloned = await createQuestionWithOptions({
            organizationId: req.organizationId,
            assessmentId: assessment.id,
            isBankItem: false,
            body: {
              questionType: item.question_type,
              prompt: item.prompt,
              explanation: item.explanation,
              points: item.points,
              correctAnswer: item.correct_answer,
              categoryId: item.category_id,
              sortOrder: maxSort,
              options: (item.options || []).map((o) => ({
                optionText: o.option_text,
                matchTarget: o.match_target,
                isCorrect: o.is_correct
              }))
            },
            transaction: t
          });
          created.push(cloned);
        }
        return created;
      });

      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'questions_imported', assessmentId: req.params.id });
      return res.status(201).json({ data: imported, count: imported.length });
    } catch (err) {
      next(err);
    }
  }

  // Assessments
  static async listAssessments(req, res, next) {
    try {
      const courseId = req.query.courseId || null;
      const rows = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = { organization_id: req.organizationId };
        if (courseId) whereClause.course_id = courseId;

        const records = await Assessment.findAll({
          where: whereClause,
          include: [
            { model: Course, as: 'course', attributes: ['id', 'title'] },
            { model: Module, as: 'module', attributes: ['id', 'title'] },
            { model: Rubric, as: 'rubric', attributes: ['id', 'title', 'criteria'] }
          ],
          order: [['created_at', 'DESC']],
          transaction: t
        });

        const assessIds = records.map((r) => r.id);
        const countMap = new Map();
        const myAttemptsMap = new Map();

        if (assessIds.length > 0) {
          const countRows = await Question.findAll({
            where: { organization_id: req.organizationId, assessment_id: { [Op.in]: assessIds } },
            attributes: ['assessment_id', [fn('COUNT', col('id')), 'cnt']],
            group: ['assessment_id'],
            raw: true,
            transaction: t
          });
          for (const cr of countRows) {
            countMap.set(cr.assessment_id, Number(cr.cnt) || 0);
          }

          await expireTimedOutAttempts({
            organizationId: req.organizationId,
            membershipId: req.membership.id,
            transaction: t
          });

          const myAttempts = await AssessmentAttempt.findAll({
            where: {
              organization_id: req.organizationId,
              membership_id: req.membership.id,
              assessment_id: { [Op.in]: assessIds }
            },
            order: [['attempt_number', 'DESC']],
            transaction: t
          });
          for (const att of myAttempts) {
            const list = myAttemptsMap.get(att.assessment_id) || [];
            list.push(att.toJSON());
            myAttemptsMap.set(att.assessment_id, list);
          }
        }

        return records.map((a) => {
          const attempts = myAttemptsMap.get(a.id) || [];
          return {
            ...a.toJSON(),
            course_title: a.course?.title,
            module_title: a.module?.title || null,
            rubric_title: a.rubric?.title || null,
            question_count: countMap.get(a.id) || 0,
            my_attempts_count: attempts.length,
            my_latest_attempt: attempts[0] || null
          };
        });
      });

      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createAssessment(req, res, next) {
    try {
      const b = req.body;
      const row = await withTenantContext(req.organizationId, async (t) => {
        const created = await Assessment.create(
          {
            organization_id: req.organizationId,
            course_id: b.courseId,
            module_id: b.moduleId || null,
            rubric_id: b.rubricId || null,
            title: b.title,
            description: b.description || null,
            assessment_type: b.assessmentType || 'quiz',
            time_limit_minutes: b.timeLimitMinutes || null,
            max_attempts: b.maxAttempts ?? 3,
            passing_score_percent: b.passingScorePercent ?? 70,
            randomize_questions: Boolean(b.randomizeQuestions),
            question_draw_count: b.questionDrawCount || null,
            allow_resubmission: b.allowResubmission !== false,
            is_published: b.isPublished !== false,
            created_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        const course = await Course.findOne({
          where: { id: b.courseId, organization_id: req.organizationId },
          attributes: ['title'],
          transaction: t
        });

        await NotificationService.notifyCourseAudience({
          organizationId: req.organizationId,
          courseId: b.courseId,
          extraMembershipIds: [req.membership.id],
          extraUserIds: [req.user.id],
          includeAdmins: true,
          title: `New Assessment: ${created.title}`,
          body: `A new ${created.assessment_type.replace('_', ' ')} is available for ${course?.title || 'your course'}.`,
          actionUrl: '/assessments',
          metadata: { type: 'assessment_created', assessmentId: created.id, courseId: b.courseId },
          transaction: t
        });

        return created;
      });

      await auditFromReq(req, 'assessment.created', 'assessment', row.id, { title: row.title });
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'assessment_created', assessmentId: row.id });
      return res.status(201).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async updateAssessment(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const assessment = await Assessment.findOne({
          where: { organization_id: req.organizationId, id: req.params.id },
          transaction: t
        });
        if (!assessment) throw new NotFoundError('Assessment');

        const patch = {};
        if (b.courseId !== undefined) patch.course_id = b.courseId;
        if (b.moduleId !== undefined) patch.module_id = b.moduleId || null;
        if (b.rubricId !== undefined) patch.rubric_id = b.rubricId || null;
        if (b.title !== undefined) patch.title = b.title;
        if (b.description !== undefined) patch.description = b.description || null;
        if (b.assessmentType !== undefined) patch.assessment_type = b.assessmentType;
        if (b.timeLimitMinutes !== undefined) patch.time_limit_minutes = b.timeLimitMinutes || null;
        if (b.maxAttempts !== undefined) patch.max_attempts = b.maxAttempts;
        if (b.passingScorePercent !== undefined) patch.passing_score_percent = b.passingScorePercent;
        if (b.randomizeQuestions !== undefined) patch.randomize_questions = Boolean(b.randomizeQuestions);
        if (b.questionDrawCount !== undefined) patch.question_draw_count = b.questionDrawCount || null;
        if (b.allowResubmission !== undefined) patch.allow_resubmission = Boolean(b.allowResubmission);
        if (b.isPublished !== undefined) patch.is_published = Boolean(b.isPublished);

        await assessment.update(patch, { transaction: t });
        return assessment;
      });

      await auditFromReq(req, 'assessment.updated', 'assessment', updated.id, { title: updated.title });
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'assessment_updated', assessmentId: updated.id });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async reopenAssessment(req, res, next) {
    try {
      const b = req.body || {};
      const extraAttempts = Number(b.extraAttempts ?? 1);
      const reopenAllTimedOut = b.reopenAllTimedOut !== false;
      const reopenAllClosed = Boolean(b.reopenAllClosed);
      const feedback = b.feedback || 'Assessment reopened by trainer — you may re-attempt this test.';

      const result = await withTenantContext(req.organizationId, async (t) => {
        const assessment = await Assessment.findOne({
          where: { organization_id: req.organizationId, id: req.params.id },
          transaction: t
        });
        if (!assessment) throw new NotFoundError('Assessment');

        await expireTimedOutAttempts({
          organizationId: req.organizationId,
          assessmentId: assessment.id,
          transaction: t
        });

        await assessment.update(
          {
            is_published: true,
            allow_resubmission: true,
            max_attempts: (Number(assessment.max_attempts) || 1) + (extraAttempts > 0 ? extraAttempts : 0)
          },
          { transaction: t }
        );

        let reopenedLearners = 0;
        if (reopenAllTimedOut || reopenAllClosed) {
          const attempts = await AssessmentAttempt.findAll({
            where: {
              organization_id: req.organizationId,
              assessment_id: assessment.id,
              status: { [Op.ne]: 'in_progress' }
            },
            order: [['attempt_number', 'DESC']],
            transaction: t
          });

          const seenMembers = new Set();
          for (const att of attempts) {
            if (seenMembers.has(att.membership_id)) continue;
            seenMembers.add(att.membership_id);

            const shouldReopen =
              (reopenAllClosed && ['timed_out', 'graded', 'submitted'].includes(att.status)) ||
              (reopenAllTimedOut && att.status === 'timed_out');

            if (shouldReopen) {
              att.assessment = assessment;
              await markAttemptReopened({
                organizationId: req.organizationId,
                attempt: att,
                graderMembershipId: req.membership.id,
                feedback,
                titlePrefix: 'Assessment Reopened',
                eventType: 'assessment_reopened',
                transaction: t
              });
              reopenedLearners += 1;
            }
          }
        }

        await NotificationService.notifyCourseAudience({
          organizationId: req.organizationId,
          courseId: assessment.course_id,
          extraMembershipIds: [req.membership.id],
          extraUserIds: [req.user.id],
          title: `Assessment Reopened: ${assessment.title}`,
          body: feedback,
          actionUrl: '/assessments',
          metadata: { type: 'assessment_reopened', assessmentId: assessment.id, courseId: assessment.course_id },
          transaction: t
        });

        return { assessment, reopenedLearners };
      });

      await auditFromReq(req, 'assessment.reopened', 'assessment', req.params.id, {
        reopenedLearners: result.reopenedLearners
      });
      emitOrgEvent(req.organizationId, 'assessments:updated', {
        action: 'assessment_reopened',
        assessmentId: req.params.id
      });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }

  static async deleteAssessment(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        return Assessment.destroy({
          where: { organization_id: req.organizationId, id: req.params.id },
          transaction: t
        });
      });
      if (!deleted) throw new NotFoundError('Assessment');
      await auditFromReq(req, 'assessment.deleted', 'assessment', req.params.id);
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'assessment_deleted', assessmentId: req.params.id });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async getAssessment(req, res, next) {
    try {
      const editorView = canEditAssessments(req);
      const data = await withTenantContext(req.organizationId, async (t) => {
        const assessment = await Assessment.findOne({
          where: { organization_id: req.organizationId, id: req.params.id },
          include: [
            { model: Course, as: 'course', attributes: ['id', 'title'] },
            { model: Rubric, as: 'rubric' },
            {
              model: Question,
              as: 'questions',
              include: [{ model: QuestionOption, as: 'options' }]
            }
          ],
          order: [
            [{ model: Question, as: 'questions' }, 'sort_order', 'ASC'],
            [{ model: Question, as: 'questions' }, { model: QuestionOption, as: 'options' }, 'sort_order', 'ASC']
          ],
          transaction: t
        });
        if (!assessment) throw new NotFoundError('Assessment');
        const json = assessment.toJSON();
        if (!editorView) {
          json.questions = (json.questions || []).map(sanitizeQuestionForLearner);
        }
        return json;
      });

      return res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  }

  static async addQuestion(req, res, next) {
    try {
      const question = await withTenantContext(req.organizationId, async (t) => {
        const assessment = await Assessment.findOne({
          where: { organization_id: req.organizationId, id: req.params.id },
          transaction: t
        });
        if (!assessment) throw new NotFoundError('Assessment');

        return createQuestionWithOptions({
          organizationId: req.organizationId,
          assessmentId: assessment.id,
          body: req.body,
          isBankItem: req.body.isBankItem,
          transaction: t
        });
      });

      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'question_created', assessmentId: req.params.id });
      return res.status(201).json({ data: question });
    } catch (err) {
      next(err);
    }
  }

  static async updateQuestion(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const q = await Question.findOne({
          where: { organization_id: req.organizationId, id: req.params.questionId, assessment_id: req.params.id },
          transaction: t
        });
        if (!q) throw new NotFoundError('Question');

        const patch = {};
        if (b.questionType !== undefined) patch.question_type = b.questionType;
        if (b.prompt !== undefined) patch.prompt = b.prompt;
        if (b.explanation !== undefined) patch.explanation = b.explanation || null;
        if (b.points !== undefined) patch.points = b.points;
        if (b.correctAnswer !== undefined) patch.correct_answer = b.correctAnswer;
        if (b.isBankItem !== undefined) patch.is_bank_item = Boolean(b.isBankItem);
        if (b.sortOrder !== undefined) patch.sort_order = b.sortOrder;

        await q.update(patch, { transaction: t });

        if (Array.isArray(b.options)) {
          await QuestionOption.destroy({
            where: { organization_id: req.organizationId, question_id: q.id },
            transaction: t
          });
          let optOrder = 1;
          for (const opt of b.options) {
            await QuestionOption.create(
              {
                organization_id: req.organizationId,
                question_id: q.id,
                option_text: opt.optionText,
                match_target: opt.matchTarget || null,
                is_correct: Boolean(opt.isCorrect),
                sort_order: optOrder++
              },
              { transaction: t }
            );
          }
        }

        return Question.findOne({
          where: { id: q.id },
          include: [{ model: QuestionOption, as: 'options' }],
          order: [[{ model: QuestionOption, as: 'options' }, 'sort_order', 'ASC']],
          transaction: t
        });
      });

      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'question_updated', assessmentId: req.params.id });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteQuestion(req, res, next) {
    try {
      const deleted = await withTenantContext(req.organizationId, async (t) => {
        return Question.destroy({
          where: { organization_id: req.organizationId, id: req.params.questionId, assessment_id: req.params.id },
          transaction: t
        });
      });
      if (!deleted) throw new NotFoundError('Question');
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'question_deleted', assessmentId: req.params.id });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  // Attempts, History, Manual Grading & Resubmission
  static async listAttempts(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        const selfScope = req.permissionScope?.scope === 'self' || !canEditAssessments(req);
        await expireTimedOutAttempts({
          organizationId: req.organizationId,
          assessmentId: req.query.assessmentId || null,
          membershipId: selfScope ? req.membership.id : null,
          transaction: t
        });

        const whereClause = { organization_id: req.organizationId };
        if (selfScope) {
          whereClause.membership_id = req.membership.id;
        }
        if (req.query.status) whereClause.status = req.query.status;
        if (req.query.assessmentId) whereClause.assessment_id = req.query.assessmentId;

        const records = await AssessmentAttempt.findAll({
          where: whereClause,
          include: [
            {
              model: Assessment,
              as: 'assessment',
              attributes: ['id', 'title', 'assessment_type', 'passing_score_percent', 'allow_resubmission', 'course_id', 'rubric_id'],
              include: [{ model: Course, as: 'course', attributes: ['id', 'title'] }]
            },
            {
              model: OrganizationMembership,
              as: 'membership',
              include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
            },
            {
              model: Grade,
              as: 'grade',
              attributes: ['id', 'feedback', 'rubric_scores', 'total_score', 'max_score', 'percentage', 'passed', 'graded_at']
            }
          ],
          order: [['created_at', 'DESC']],
          transaction: t
        });

        const filtered = req.query.courseId
          ? records.filter((att) => att.assessment?.course_id === req.query.courseId)
          : records;

        return filtered.map((att) => ({
          ...att.toJSON(),
          assessment_title: att.assessment?.title,
          assessment_type: att.assessment?.assessment_type,
          course_id: att.assessment?.course_id,
          course_title: att.assessment?.course?.title,
          passing_score_percent: att.assessment?.passing_score_percent,
          allow_resubmission: att.assessment?.allow_resubmission,
          rubric_id: att.assessment?.rubric_id,
          learner_name: att.membership?.user?.full_name,
          learner_email: att.membership?.user?.email,
          feedback: att.grade?.feedback || null,
          rubric_scores: att.grade?.rubric_scores || {}
        }));
      });

      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async getAttemptDetail(req, res, next) {
    try {
      const editorView = canEditAssessments(req);
      const data = await withTenantContext(req.organizationId, async (t) => {
        await expireTimedOutAttempts({ organizationId: req.organizationId, transaction: t });

        const attempt = await AssessmentAttempt.findOne({
          where: { organization_id: req.organizationId, id: req.params.attemptId },
          include: [
            {
              model: Assessment,
              as: 'assessment',
              include: [
                { model: Course, as: 'course', attributes: ['id', 'title'] },
                { model: Rubric, as: 'rubric' }
              ]
            },
            {
              model: OrganizationMembership,
              as: 'membership',
              include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
            },
            {
              model: Answer,
              as: 'answers',
              include: [{ model: ContentAsset, as: 'fileAsset', attributes: ['id', 'file_name', 'mime_type', 'metadata'] }]
            },
            { model: Grade, as: 'grade' }
          ],
          transaction: t
        });
        if (!attempt) throw new NotFoundError('Assessment attempt');

        if (!editorView && attempt.membership_id !== req.membership.id) {
          throw new ForbiddenError('You can only view your own assessment attempts');
        }

        const allQuestions = await Question.findAll({
          where: { organization_id: req.organizationId, assessment_id: attempt.assessment_id },
          include: [{ model: QuestionOption, as: 'options' }],
          order: [
            ['sort_order', 'ASC'],
            [{ model: QuestionOption, as: 'options' }, 'sort_order', 'ASC']
          ],
          transaction: t
        });

        const orderMap = new Map((attempt.question_order || []).map((id, idx) => [id, idx]));
        const orderedQuestions = allQuestions
          .filter((q) => orderMap.size === 0 || orderMap.has(q.id))
          .sort((a, b) => (orderMap.get(a.id) ?? a.sort_order) - (orderMap.get(b.id) ?? b.sort_order));

        const showSolutions = editorView || attempt.status !== 'in_progress';
        const formattedQuestions = orderedQuestions.map((q) => {
          if (showSolutions) return q.toJSON();
          return sanitizeQuestionForLearner(q);
        });

        const formattedAnswers = (attempt.answers || []).map((ans) => {
          const json = ans.toJSON();
          return {
            ...json,
            file_name: json.fileAsset?.file_name || null,
            file_url: json.fileAsset?.metadata?.shortUrl || null
          };
        });

        return {
          ...attempt.toJSON(),
          learner_name: attempt.membership?.user?.full_name,
          learner_email: attempt.membership?.user?.email,
          questions: formattedQuestions,
          answers: formattedAnswers
        };
      });

      return res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  }

  static async startAttempt(req, res, next) {
    try {
      const { assessmentId, enrollmentId } = req.body;
      const data = await withTenantContext(req.organizationId, async (t) => {
        const assessment = await Assessment.findOne({
          where: { organization_id: req.organizationId, id: assessmentId },
          include: [{ model: Rubric, as: 'rubric' }],
          transaction: t
        });
        if (!assessment) throw new NotFoundError('Assessment');
        if (assessment.is_published === false) {
          throw new BadRequestError('This assessment is currently closed. Ask your trainer to reopen it.');
        }

        const enr = await Enrollment.findOne({
          where: { organization_id: req.organizationId, id: enrollmentId, membership_id: req.membership.id },
          transaction: t
        });
        if (!enr) throw new NotFoundError('Enrollment');

        await expireTimedOutAttempts({
          organizationId: req.organizationId,
          assessmentId,
          membershipId: req.membership.id,
          transaction: t
        });

        const prevAttempts = await AssessmentAttempt.findAll({
          where: { organization_id: req.organizationId, assessment_id: assessmentId, membership_id: req.membership.id },
          order: [['attempt_number', 'DESC']],
          transaction: t
        });

        const latestAttempt = prevAttempts[0] || null;
        const hasResubmissionRequest = latestAttempt?.status === 'resubmission_requested';

        if (!assessment.allow_resubmission && prevAttempts.length >= 1 && !hasResubmissionRequest) {
          throw new BadRequestError('Resubmission is disabled for this assessment.');
        }

        const attemptNum = prevAttempts.length + 1;
        if (attemptNum > assessment.max_attempts && !hasResubmissionRequest) {
          throw new BadRequestError(`Maximum attempts (${assessment.max_attempts}) reached for this assessment.`);
        }

        const questions = await Question.findAll({
          where: { organization_id: req.organizationId, assessment_id: assessmentId },
          include: [
            {
              model: QuestionOption,
              as: 'options',
              attributes: ['id', 'question_id', 'option_text', 'match_target', 'sort_order']
            }
          ],
          order: [
            ['sort_order', 'ASC'],
            [{ model: QuestionOption, as: 'options' }, 'sort_order', 'ASC']
          ],
          transaction: t
        });

        let qList = [...questions];
        if (assessment.randomize_questions) {
          qList = shuffleArray(qList);
        }
        if (assessment.question_draw_count && assessment.question_draw_count < qList.length) {
          qList = qList.slice(0, assessment.question_draw_count);
        }

        const expiresAt = assessment.time_limit_minutes
          ? new Date(Date.now() + assessment.time_limit_minutes * 60000)
          : null;

        const attempt = await AssessmentAttempt.create(
          {
            organization_id: req.organizationId,
            assessment_id: assessmentId,
            enrollment_id: enrollmentId,
            membership_id: req.membership.id,
            attempt_number: attemptNum,
            status: 'in_progress',
            question_order: qList.map((q) => q.id),
            expires_at: expiresAt
          },
          { transaction: t }
        );

        return {
          attempt,
          assessment: {
            id: assessment.id,
            title: assessment.title,
            description: assessment.description,
            assessment_type: assessment.assessment_type,
            time_limit_minutes: assessment.time_limit_minutes,
            passing_score_percent: assessment.passing_score_percent,
            max_attempts: assessment.max_attempts,
            rubric: assessment.rubric || null
          },
          questions: qList.map(sanitizeQuestionForLearner)
        };
      });

      return res.status(201).json({ data });
    } catch (err) {
      next(err);
    }
  }

  static async submitAttempt(req, res, next) {
    try {
      const result = await withTenantContext(req.organizationId, async (t) => {
        const attempt = await AssessmentAttempt.findOne({
          where: { organization_id: req.organizationId, id: req.params.attemptId },
          include: [
            {
              model: Assessment,
              as: 'assessment',
              include: [{ model: Rubric, as: 'rubric' }]
            }
          ],
          transaction: t
        });

        if (!attempt) throw new NotFoundError('Assessment attempt');
        if (attempt.membership_id !== req.membership.id && !req.membership.is_org_admin) {
          throw new BadRequestError('Cannot submit another user attempt');
        }
        if (attempt.status === 'timed_out') {
          return {
            attemptId: attempt.id,
            status: 'timed_out',
            timedOut: true,
            requiresManualReview: false,
            scoreEarned: Number(attempt.score_earned) || 0,
            scorePossible: Number(attempt.score_possible) || 0,
            percentage: Number(attempt.percentage) || 0,
            passed: false
          };
        }
        if (attempt.status !== 'in_progress') {
          throw new BadRequestError('This assessment attempt has already been submitted');
        }
        const deadlinePassed = Boolean(attempt.expires_at && new Date(attempt.expires_at).getTime() < Date.now());
        const isTimeFailure = Boolean(req.body.timedOut) || deadlinePassed;

        const questions = await Question.findAll({
          where: { organization_id: req.organizationId, assessment_id: attempt.assessment_id },
          include: [{ model: QuestionOption, as: 'options' }],
          transaction: t
        });

        let earned = 0;
        let possible = 0;
        let needsManualReview = false;

        for (const q of questions) {
          if (attempt.question_order?.length && !attempt.question_order.includes(q.id)) continue;
          const pts = Number(q.points) || 0;
          possible += pts;

          const submitted = req.body.answers.find((a) => a.questionId === q.id);
          const { isCorrect, awarded, requiresManualReview } = gradeQuestionResponse(q, submitted);
          if (requiresManualReview) {
            needsManualReview = true;
          }
          earned += awarded;

          if (submitted) {
            const existingAns = await Answer.findOne({
              where: {
                organization_id: req.organizationId,
                attempt_id: attempt.id,
                question_id: q.id
              },
              transaction: t
            });
            const ansData = {
              selected_option_ids: submitted.selectedOptionIds || [],
              text_response: submitted.textResponse || null,
              matching_response: submitted.matchingResponse || null,
              file_asset_id: submitted.fileAssetId || null,
              is_correct: isCorrect,
              points_awarded: awarded
            };
            if (existingAns) {
              await existingAns.update(ansData, { transaction: t });
            } else {
              await Answer.create(
                {
                  organization_id: req.organizationId,
                  attempt_id: attempt.id,
                  question_id: q.id,
                  ...ansData
                },
                { transaction: t }
              );
            }
          }
        }

        // Handle rubric-only assessments (0 question points with linked rubric)
        if (possible === 0 && attempt.assessment?.rubric?.criteria?.length > 0) {
          needsManualReview = true;
          possible = attempt.assessment.rubric.criteria.reduce((sum, c) => sum + (Number(c.maxPoints) || 0), 0);
        }

        const percentage = possible > 0 ? Math.round((earned / possible) * 10000) / 100 : 100;
        const passingScore = Number(attempt.assessment?.passing_score_percent ?? 70);
        const passed = isTimeFailure || needsManualReview ? false : percentage >= passingScore;
        const attemptStatus = isTimeFailure ? 'timed_out' : (needsManualReview ? 'submitted' : 'graded');

        await attempt.update(
          {
            status: attemptStatus,
            submitted_at: new Date(),
            graded_at: (isTimeFailure || !needsManualReview) ? new Date() : null,
            score_earned: earned,
            score_possible: possible,
            percentage: (!isTimeFailure && needsManualReview) ? null : percentage,
            passed
          },
          { transaction: t }
        );

        await syncGradeForAttempt({
          organizationId: req.organizationId,
          attempt,
          courseId: attempt.assessment.course_id,
          earned,
          possible,
          percentage: (!isTimeFailure && needsManualReview) ? 0 : percentage,
          passed,
          feedback: isTimeFailure
            ? 'Time failure — assessment time limit expired.'
            : (needsManualReview ? 'Pending manual instructor grading.' : null),
          transaction: t
        });

        await ProgressService.recalculateEnrollmentCompletion(req.organizationId, attempt.enrollment_id, t);

        return {
          attemptId: attempt.id,
          status: attemptStatus,
          timedOut: isTimeFailure,
          requiresManualReview: !isTimeFailure && needsManualReview,
          scoreEarned: earned,
          scorePossible: possible,
          percentage: (!isTimeFailure && needsManualReview) ? null : percentage,
          passed
        };
      });

      await auditFromReq(req, 'assessment.submitted', 'assessment_attempt', req.params.attemptId, result);
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'attempt_submitted', attemptId: req.params.attemptId });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }

  static async gradeAttempt(req, res, next) {
    try {
      const b = req.body;
      const result = await withTenantContext(req.organizationId, async (t) => {
        const attempt = await AssessmentAttempt.findOne({
          where: { organization_id: req.organizationId, id: req.params.attemptId },
          include: [
            {
              model: Assessment,
              as: 'assessment',
              include: [{ model: Rubric, as: 'rubric' }]
            }
          ],
          transaction: t
        });
        if (!attempt) throw new NotFoundError('Assessment attempt');

        const questions = await Question.findAll({
          where: { organization_id: req.organizationId, assessment_id: attempt.assessment_id },
          transaction: t
        });

        const scoreOverrideMap = new Map((b.questionScores || []).map((qs) => [qs.questionId, qs]));
        let earned = 0;
        let possible = 0;

        for (const q of questions) {
          if (attempt.question_order?.length && !attempt.question_order.includes(q.id)) continue;
          const pts = Number(q.points) || 0;
          possible += pts;

          const existingAns = await Answer.findOne({
            where: { organization_id: req.organizationId, attempt_id: attempt.id, question_id: q.id },
            transaction: t
          });
          const override = scoreOverrideMap.get(q.id);

          if (override) {
            const clampedPts = Math.min(Number(override.pointsAwarded) || 0, pts);
            const derivedCorrect = override.isCorrect !== undefined && override.isCorrect !== null
              ? override.isCorrect
              : clampedPts >= pts;
            if (existingAns) {
              await existingAns.update(
                {
                  points_awarded: clampedPts,
                  is_correct: derivedCorrect,
                  grader_feedback: override.graderFeedback ?? existingAns.grader_feedback
                },
                { transaction: t }
              );
            } else {
              await Answer.create(
                {
                  organization_id: req.organizationId,
                  attempt_id: attempt.id,
                  question_id: q.id,
                  points_awarded: clampedPts,
                  is_correct: derivedCorrect,
                  grader_feedback: override.graderFeedback || null
                },
                { transaction: t }
              );
            }
            earned += clampedPts;
          } else if (existingAns) {
            earned += Number(existingAns.points_awarded) || 0;
          }
        }

        // Incorporate rubric scores when rubric scoring is enabled or assessment is rubric-driven
        const rubricCriteria = attempt.assessment?.rubric?.criteria || [];
        const rubricEntries = Object.values(b.rubricScores || {});
        if ((b.applyRubricAsScore || possible === 0) && rubricCriteria.length > 0) {
          const rubricMax = rubricCriteria.reduce((sum, c) => sum + (Number(c.maxPoints) || 0), 0);
          const rubricEarned = rubricCriteria.reduce((sum, c) => {
            const val = Number(b.rubricScores?.[c.id]?.points ?? 0);
            return sum + Math.min(Math.max(val, 0), Number(c.maxPoints) || 0);
          }, 0);
          if (rubricMax > 0) {
            earned = rubricEarned;
            possible = rubricMax;
          }
        } else if (rubricEntries.length > 0 && possible === 0) {
          earned = rubricEntries.reduce((sum, r) => sum + (Number(r.points) || 0), 0);
          possible = earned > 0 ? earned : 100;
        }

        const percentage = possible > 0 ? Math.round((earned / possible) * 10000) / 100 : 100;
        const passingScore = Number(attempt.assessment?.passing_score_percent ?? 70);
        const passed = percentage >= passingScore;

        await attempt.update(
          {
            status: 'graded',
            score_earned: earned,
            score_possible: possible,
            percentage,
            passed,
            graded_at: new Date(),
            graded_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        const gradeRow = await syncGradeForAttempt({
          organizationId: req.organizationId,
          attempt,
          courseId: attempt.assessment.course_id,
          earned,
          possible,
          percentage,
          passed,
          feedback: b.feedback ?? null,
          rubricScores: b.rubricScores || {},
          gradedByMembershipId: req.membership.id,
          transaction: t
        });

        await ProgressService.recalculateEnrollmentCompletion(req.organizationId, attempt.enrollment_id, t);

        await NotificationService.notifyMemberships({
          organizationId: req.organizationId,
          membershipIds: [attempt.membership_id],
          title: `Assessment Graded: ${attempt.assessment?.title || 'Assessment'}`,
          body: `You scored ${percentage}% (${passed ? 'Passed' : 'Did not pass'}).${b.feedback ? ` Feedback: ${b.feedback}` : ''}`,
          actionUrl: '/assessments',
          metadata: { type: 'assessment_graded', attemptId: attempt.id, assessmentId: attempt.assessment_id, passed },
          transaction: t
        });

        return {
          attemptId: attempt.id,
          status: 'graded',
          scoreEarned: earned,
          scorePossible: possible,
          percentage,
          passed,
          grade: gradeRow
        };
      });

      await auditFromReq(req, 'assessment.graded', 'assessment_attempt', req.params.attemptId, result);
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'attempt_graded', attemptId: req.params.attemptId });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }

  static async requestResubmission(req, res, next) {
    try {
      const feedback = req.body?.feedback || 'Instructor requested resubmission.';
      const result = await withTenantContext(req.organizationId, async (t) => {
        const attempt = await AssessmentAttempt.findOne({
          where: { organization_id: req.organizationId, id: req.params.attemptId },
          include: [{ model: Assessment, as: 'assessment' }],
          transaction: t
        });
        if (!attempt) throw new NotFoundError('Assessment attempt');
        if (attempt.assessment && attempt.assessment.allow_resubmission === false) {
          throw new BadRequestError('Resubmission is disabled for this assessment.');
        }

        await markAttemptReopened({
          organizationId: req.organizationId,
          attempt,
          graderMembershipId: req.membership.id,
          feedback,
          titlePrefix: 'Resubmission Requested',
          eventType: 'assessment_resubmission_requested',
          transaction: t
        });

        return { attemptId: attempt.id, status: 'resubmission_requested', feedback };
      });

      await auditFromReq(req, 'assessment.resubmission_requested', 'assessment_attempt', req.params.attemptId, result);
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'resubmission_requested', attemptId: req.params.attemptId });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }

  static async reopenAttempt(req, res, next) {
    try {
      const feedback = req.body?.feedback || 'Reopened by trainer — you may re-attempt this assessment.';
      const result = await withTenantContext(req.organizationId, async (t) => {
        const attempt = await AssessmentAttempt.findOne({
          where: { organization_id: req.organizationId, id: req.params.attemptId },
          include: [{ model: Assessment, as: 'assessment' }],
          transaction: t
        });
        if (!attempt) throw new NotFoundError('Assessment attempt');
        if (attempt.status === 'in_progress') {
          throw new BadRequestError('This attempt is already in progress.');
        }

        if (attempt.assessment && attempt.assessment.is_published === false) {
          await attempt.assessment.update({ is_published: true }, { transaction: t });
        }

        await markAttemptReopened({
          organizationId: req.organizationId,
          attempt,
          graderMembershipId: req.membership.id,
          feedback,
          titlePrefix: 'Test Reopened',
          eventType: 'assessment_reopened',
          transaction: t
        });

        return { attemptId: attempt.id, status: 'resubmission_requested', feedback };
      });

      await auditFromReq(req, 'assessment.attempt_reopened', 'assessment_attempt', req.params.attemptId, result);
      emitOrgEvent(req.organizationId, 'assessments:updated', { action: 'attempt_reopened', attemptId: req.params.attemptId });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }

  // Automatic Synced Gradebook
  static async getGradebook(req, res, next) {
    try {
      const mode = req.query.mode === 'all' ? 'all' : 'latest';
      const result = await withTenantContext(req.organizationId, async (t) => {
        const selfScope = req.permissionScope?.scope === 'self' || !canEditAssessments(req);
        await expireTimedOutAttempts({
          organizationId: req.organizationId,
          assessmentId: req.query.assessmentId || null,
          membershipId: selfScope ? req.membership.id : null,
          transaction: t
        });

        const attemptWhere = {
          organization_id: req.organizationId,
          status: { [Op.in]: ['submitted', 'grading', 'graded', 'resubmission_requested', 'timed_out'] }
        };
        if (selfScope) {
          attemptWhere.membership_id = req.membership.id;
        }
        if (req.query.assessmentId) {
          attemptWhere.assessment_id = req.query.assessmentId;
        }

        const attempts = await AssessmentAttempt.findAll({
          where: attemptWhere,
          include: [
            {
              model: Assessment,
              as: 'assessment',
              attributes: ['id', 'title', 'assessment_type', 'course_id', 'passing_score_percent'],
              include: [{ model: Course, as: 'course', attributes: ['id', 'title'] }]
            },
            {
              model: OrganizationMembership,
              as: 'membership',
              include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
            },
            { model: Grade, as: 'grade' }
          ],
          order: [
            ['attempt_number', 'DESC'],
            ['submitted_at', 'DESC'],
            ['created_at', 'DESC']
          ],
          transaction: t
        });

        const scopedAttempts = req.query.courseId
          ? attempts.filter((a) => a.assessment?.course_id === req.query.courseId)
          : attempts;

        // Ensure every submitted/graded attempt has a synced Grade row
        const entries = [];
        const seenLatest = new Set();

        for (const att of scopedAttempts) {
          let grade = att.grade;
          if (!grade && att.assessment) {
            const pct = Number(att.percentage) || 0;
            grade = await syncGradeForAttempt({
              organizationId: req.organizationId,
              attempt: att,
              courseId: att.assessment.course_id,
              earned: Number(att.score_earned) || 0,
              possible: Number(att.score_possible) || 0,
              percentage: pct,
              passed: Boolean(att.passed),
              feedback: att.status === 'submitted' ? 'Pending manual instructor grading.' : null,
              transaction: t
            });
          }

          if (mode === 'latest') {
            const key = `${att.membership_id}:${att.assessment_id}`;
            if (seenLatest.has(key)) continue;
            seenLatest.add(key);
          }

          entries.push({
            id: grade?.id || att.id,
            attempt_id: att.id,
            assessment_id: att.assessment_id,
            assessment_title: att.assessment?.title,
            assessment_type: att.assessment?.assessment_type,
            attempt_number: att.attempt_number,
            attempt_status: att.status,
            course_id: att.assessment?.course_id,
            course_title: att.assessment?.course?.title,
            membership_id: att.membership_id,
            learner_name: att.membership?.user?.full_name,
            learner_email: att.membership?.user?.email,
            total_score: Number(grade?.total_score ?? att.score_earned ?? 0),
            max_score: Number(grade?.max_score ?? att.score_possible ?? 0),
            percentage: Number(grade?.percentage ?? att.percentage ?? 0),
            passed: Boolean(att.status === 'graded' ? (grade?.passed ?? att.passed) : false),
            passing_score_percent: Number(att.assessment?.passing_score_percent ?? 70),
            feedback: grade?.feedback || null,
            rubric_scores: grade?.rubric_scores || {},
            submitted_at: att.submitted_at,
            graded_at: grade?.graded_at || att.graded_at
          });
        }

        const finalizedEntries = entries.filter((e) => e.attempt_status === 'graded' || e.attempt_status === 'timed_out');
        const gradedEntries = entries.filter((e) => e.attempt_status === 'graded');
        const pendingReviewCount = entries.filter((e) => e.attempt_status === 'submitted' || e.attempt_status === 'grading').length;
        const resubmissionCount = entries.filter((e) => e.attempt_status === 'resubmission_requested').length;
        const timedOutCount = entries.filter((e) => e.attempt_status === 'timed_out').length;
        const averagePercent = finalizedEntries.length > 0
          ? Math.round((finalizedEntries.reduce((s, e) => s + e.percentage, 0) / finalizedEntries.length) * 100) / 100
          : 0;
        const passRatePercent = finalizedEntries.length > 0
          ? Math.round((finalizedEntries.filter((e) => e.passed).length / finalizedEntries.length) * 10000) / 100
          : 0;

        return {
          entries,
          summary: {
            totalEntries: entries.length,
            gradedCount: gradedEntries.length,
            pendingReviewCount,
            resubmissionCount,
            timedOutCount,
            averagePercent,
            passRatePercent
          }
        };
      });

      return res.status(200).json({ data: result.entries, summary: result.summary });
    } catch (err) {
      next(err);
    }
  }
}
