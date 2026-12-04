import { Op } from 'sequelize';
import {
  OrganizationMembership,
  Department,
  Course,
  CourseOffering,
  CourseVersion,
  Module,
  Lesson,
  LearningProgress,
  LearningSession,
  Attendance,
  Enrollment,
  Assessment,
  AssessmentAttempt,
  Grade,
  Certificate,
  LearningEvent,
  ForumThread,
  ForumPost,
  Survey,
  SurveyResponse,
  TenantAnnouncement,
  AuditLog,
  User,
  CompletionRecord,
  SavedReport,
  ScheduledReport,
  withTenantContext
} from '../models/index.js';
import { NotFoundError } from '../utils/errors.js';
import { auditFromReq } from '../services/audit.service.js';
import {
  buildReportRows,
  generateReportBuffer,
  ReportDeliveryService
} from '../services/reportDelivery.service.js';

async function buildEngagementMetrics(organizationId, t) {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400 * 1000);
  const [
    eventsCount,
    completionRows,
    activeRecentEvents,
    threadsCount,
    repliesCount,
    surveysCount,
    surveyResponses,
    sessionsCount,
    attendanceRows,
    announcementsCount
  ] = await Promise.all([
    LearningEvent.count({ where: { organization_id: organizationId }, transaction: t }),
    CompletionRecord.findAll({
      where: { organization_id: organizationId },
      attributes: ['total_learning_seconds'],
      transaction: t
    }),
    LearningEvent.findAll({
      where: { organization_id: organizationId, created_at: { [Op.gte]: thirtyDaysAgo } },
      attributes: ['membership_id'],
      transaction: t
    }),
    ForumThread.count({ where: { organization_id: organizationId }, transaction: t }),
    ForumPost.count({ where: { organization_id: organizationId }, transaction: t }),
    Survey.count({ where: { organization_id: organizationId, is_active: true }, transaction: t }),
    SurveyResponse.findAll({
      where: { organization_id: organizationId },
      attributes: ['rating'],
      transaction: t
    }),
    LearningSession.count({ where: { organization_id: organizationId }, transaction: t }),
    Attendance.findAll({
      where: { organization_id: organizationId },
      attributes: ['status'],
      transaction: t
    }),
    TenantAnnouncement.count({ where: { organization_id: organizationId }, transaction: t })
  ]);

  const totalSeconds = completionRows.reduce((s, r) => s + Number(r.total_learning_seconds || 0), 0);
  const activeLearners30d = new Set(activeRecentEvents.map((e) => e.membership_id).filter(Boolean)).size;
  const rated = surveyResponses.filter((r) => r.rating !== null && r.rating !== undefined);
  const avgRating = rated.length
    ? Math.round((rated.reduce((s, r) => s + Number(r.rating), 0) / rated.length) * 100) / 100
    : null;
  const attendedCount = attendanceRows.filter((a) => a.status === 'present' || a.status === 'late').length;
  const attendanceRate = attendanceRows.length
    ? Math.round((attendedCount / attendanceRows.length) * 100)
    : 0;

  return {
    learning_events_count: eventsCount,
    total_learning_hours: Math.round((totalSeconds / 3600) * 100) / 100,
    active_learners_30d: activeLearners30d,
    forum_threads_count: threadsCount,
    forum_replies_count: repliesCount,
    surveys_count: surveysCount,
    survey_responses_count: surveyResponses.length,
    average_survey_rating: avgRating,
    sessions_count: sessionsCount,
    attendance_records_count: attendanceRows.length,
    attendance_rate_percent: attendanceRate,
    announcements_count: announcementsCount
  };
}

function extractReportFilters(query) {
  const cols = query.columns
    ? String(query.columns).split(',').map((c) => c.trim()).filter(Boolean)
    : undefined;
  return {
    dateFrom: query.dateFrom || undefined,
    dateTo: query.dateTo || undefined,
    departmentId: query.departmentId || undefined,
    courseId: query.courseId || undefined,
    status: query.status || undefined,
    isMandatory: query.isMandatory === 'true' ? true : undefined,
    columns: cols
  };
}

export class ReportController {
  static async getDashboard(req, res, next) {
    try {
      const orgId = req.organizationId;
      const membershipId = req.membership?.id;

      const data = await withTenantContext(orgId, async (t) => {
        const now = new Date();
        const [
          totalUsers,
          activeLearners,
          departments,
          totalCourses,
          publishedCourses,
          totalEnrollments,
          completedEnrollments,
          pendingApprovals,
          overdueEnrollments,
          issuedCertificates,
          myCreatedCourses,
          upcomingSessionsCount,
          recentActivity,
          upcomingSessions,
          myEnrollments,
          myCertificates
        ] = await Promise.all([
          OrganizationMembership.count({ where: { organization_id: orgId, status: 'active' }, transaction: t }),
          Enrollment.count({ where: { organization_id: orgId, status: 'active' }, distinct: true, col: 'membership_id', transaction: t }),
          Department.findAll({
            where: { organization_id: orgId, is_active: true },
            attributes: ['id', 'name'],
            transaction: t
          }),
          Course.count({ where: { organization_id: orgId }, transaction: t }),
          Course.count({ where: { organization_id: orgId, status: 'published' }, transaction: t }),
          Enrollment.count({ where: { organization_id: orgId }, transaction: t }),
          Enrollment.count({ where: { organization_id: orgId, status: 'completed' }, transaction: t }),
          Enrollment.count({ where: { organization_id: orgId, status: 'pending_approval' }, transaction: t }),
          Enrollment.count({
            where: { organization_id: orgId, status: 'active', due_date: { [Op.lt]: now } },
            transaction: t
          }),
          Certificate.count({ where: { organization_id: orgId, revoked_at: null }, transaction: t }),
          membershipId
            ? Course.count({ where: { organization_id: orgId, created_by_membership_id: membershipId }, transaction: t })
            : 0,
          LearningSession.count({
            where: { organization_id: orgId, status: { [Op.in]: ['scheduled', 'rescheduled'] }, starts_at: { [Op.gte]: now } },
            transaction: t
          }),
          AuditLog.findAll({ where: { organization_id: orgId }, order: [['created_at', 'DESC']], limit: 8, transaction: t }),
          LearningSession.findAll({
            where: { organization_id: orgId, status: { [Op.in]: ['scheduled', 'rescheduled'] }, starts_at: { [Op.gte]: now } },
            include: [{ model: Course, as: 'course', attributes: ['id', 'title'] }],
            order: [['starts_at', 'ASC']],
            limit: 5,
            transaction: t
          }),
          membershipId
            ? Enrollment.findAll({
                where: {
                  organization_id: orgId,
                  membership_id: membershipId,
                  status: { [Op.notIn]: ['dropped', 'rejected'] }
                },
                include: [
                  { model: Course, as: 'course', attributes: ['id', 'title', 'short_code', 'delivery_mode'] },
                  { model: CourseOffering, as: 'offering', attributes: ['id', 'cohort_name'], required: false },
                  { model: CompletionRecord, as: 'completion', required: false }
                ],
                order: [['last_activity_at', 'DESC'], ['updated_at', 'DESC']],
                transaction: t
              })
            : [],
          membershipId
            ? Certificate.count({ where: { organization_id: orgId, membership_id: membershipId, revoked_at: null }, transaction: t })
            : 0
        ]);

        // Department member breakdown
        const deptMembers = await OrganizationMembership.findAll({
          where: { organization_id: orgId, status: 'active', primary_department_id: { [Op.ne]: null } },
          attributes: ['primary_department_id'],
          transaction: t
        });
        const deptCounts = new Map();
        for (const m of deptMembers) {
          deptCounts.set(m.primary_department_id, (deptCounts.get(m.primary_department_id) || 0) + 1);
        }
        const departmentPerformance = departments.map((d) => ({
          id: d.id,
          name: d.name,
          members_count: deptCounts.get(d.id) || 0
        }));

        // Build learner continuation items for active enrollments
        const activeMine = myEnrollments.filter((e) => e.status === 'active').slice(0, 6);
        const continueLearning = [];
        for (const enr of activeMine) {
          const curVer = await CourseVersion.findOne({
            where: { organization_id: orgId, course_id: enr.course_id, is_current: true },
            transaction: t
          });
          const modWhere = { organization_id: orgId, course_id: enr.course_id };
          if (curVer) modWhere[Op.or] = [{ course_version_id: curVer.id }, { course_version_id: null }];
          const mods = await Module.findAll({
            where: modWhere,
            attributes: ['id', 'sort_order'],
            order: [['sort_order', 'ASC']],
            transaction: t
          });
          const modIds = mods.map((m) => m.id);
          const lessons = modIds.length
            ? await Lesson.findAll({
                where: { organization_id: orgId, course_id: enr.course_id, module_id: { [Op.in]: modIds } },
                order: [['sort_order', 'ASC']],
                transaction: t
              })
            : [];
          const progRows = await LearningProgress.findAll({
            where: { organization_id: orgId, enrollment_id: enr.id },
            order: [['updated_at', 'DESC']],
            transaction: t
          });
          const completedSet = new Set(progRows.filter((p) => p.is_completed).map((p) => p.lesson_id));
          const lastTouched = progRows.find((p) => !p.is_completed) || null;
          const nextLesson =
            (lastTouched ? lessons.find((l) => l.id === lastTouched.lesson_id) : null) ||
            lessons.find((l) => !completedSet.has(l.id)) ||
            lessons[0] ||
            null;

          continueLearning.push({
            enrollment_id: enr.id,
            course_id: enr.course_id,
            short_code: enr.course?.short_code || null,
            course_title: enr.course?.title || 'Course',
            cohort_name: enr.offering?.cohort_name || null,
            completion_percent: Number(enr.completion?.completion_percent || 0),
            due_date: enr.due_date,
            is_mandatory: enr.is_mandatory,
            next_lesson_id: nextLesson?.id || null,
            next_lesson_title: nextLesson?.title || null,
            last_position_seconds: lastTouched?.last_position_seconds || 0
          });
        }

        const myOverdue = myEnrollments.filter(
          (e) => e.status === 'active' && e.due_date && new Date(e.due_date) < now
        ).length;
        const myCompleted = myEnrollments.filter((e) => e.status === 'completed').length;

        return {
          organizationMetrics: {
            total_users: totalUsers,
            active_learners: activeLearners,
            departments_count: departments.length,
            total_courses: totalCourses,
            published_courses: publishedCourses,
            total_enrollments: totalEnrollments,
            completed_enrollments: completedEnrollments,
            pending_approvals: pendingApprovals,
            overdue_enrollments: overdueEnrollments,
            issued_certificates: issuedCertificates,
            completion_rate_percent: totalEnrollments > 0 ? Math.round((completedEnrollments / totalEnrollments) * 100) : 0
          },
          learnerMetrics: {
            assigned_courses: myEnrollments.length,
            completed_courses: myCompleted,
            overdue_courses: myOverdue,
            my_certificates: myCertificates
          },
          instructorMetrics: {
            my_created_courses: myCreatedCourses,
            upcoming_sessions_count: upcomingSessionsCount
          },
          departmentPerformance,
          continueLearning,
          upcomingSessions: upcomingSessions.map((s) => ({
            ...s.toJSON(),
            course_title: s.course?.title || null
          })),
          recentActivities: recentActivity
        };
      });

      return res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  }

  static async getEngagementSummary(req, res, next) {
    try {
      const summary = await withTenantContext(req.organizationId, (t) =>
        buildEngagementMetrics(req.organizationId, t)
      );
      return res.status(200).json({ data: summary });
    } catch (err) {
      next(err);
    }
  }

  static async runReport(req, res, next) {
    try {
      const reportType = String(req.query.type || 'enrollments');
      const filters = extractReportFilters(req.query);
      const rows = await buildReportRows(req.organizationId, reportType, filters);
      return res.status(200).json({ type: reportType, data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async exportReport(req, res, next) {
    try {
      const reportType = String(req.query.type || 'enrollments');
      const format = String(req.query.format || 'csv').toLowerCase();
      const filters = extractReportFilters(req.query);

      const rows = await buildReportRows(req.organizationId, reportType, filters);
      await auditFromReq(req, 'report.exported', 'report', reportType, { format, rowCount: rows.length });

      const { contentType, filename, buffer } = await generateReportBuffer({
        organizationName: req.organization?.name || 'Enterprise LMS',
        reportTitle: `${reportType.toUpperCase()} REPORT`,
        reportType,
        rows,
        format
      });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(buffer);
    } catch (err) {
      next(err);
    }
  }

  // Saved Reports
  static async listSavedReports(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return SavedReport.findAll({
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

  static async createSavedReport(req, res, next) {
    try {
      const b = req.body;
      const created = await withTenantContext(req.organizationId, async (t) => {
        return SavedReport.create(
          {
            organization_id: req.organizationId,
            created_by_membership_id: req.membership.id,
            name: b.name,
            report_type: b.reportType,
            definition: b.definition || {}
          },
          { transaction: t }
        );
      });
      await auditFromReq(req, 'report.saved', 'saved_report', created.id, { name: created.name });
      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async deleteSavedReport(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const sr = await SavedReport.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!sr) throw new NotFoundError('Saved Report');
        await sr.destroy({ transaction: t });
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async runSavedReport(req, res, next) {
    try {
      const result = await withTenantContext(req.organizationId, async (t) => {
        const sr = await SavedReport.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!sr) throw new NotFoundError('Saved Report');
        const rows = await buildReportRows(req.organizationId, sr.report_type, sr.definition || {}, t);
        return { savedReport: sr, rows };
      });
      return res.status(200).json({ data: result.rows, savedReport: result.savedReport });
    } catch (err) {
      next(err);
    }
  }

  static async exportSavedReport(req, res, next) {
    try {
      const format = String(req.query.format || 'csv').toLowerCase();
      const { saved, rows } = await withTenantContext(req.organizationId, async (t) => {
        const sr = await SavedReport.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!sr) throw new NotFoundError('Saved Report');
        const rows = await buildReportRows(req.organizationId, sr.report_type, sr.definition || {}, t);
        return { saved: sr, rows };
      });

      const { contentType, filename, buffer } = await generateReportBuffer({
        organizationName: req.organization?.name || 'Enterprise LMS',
        reportTitle: saved.name,
        reportType: saved.report_type,
        rows,
        format
      });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(buffer);
    } catch (err) {
      next(err);
    }
  }

  // Scheduled Reports
  static async listSchedules(req, res, next) {
    try {
      const rows = await withTenantContext(req.organizationId, async (t) => {
        return ScheduledReport.findAll({
          where: { organization_id: req.organizationId },
          include: [{ model: SavedReport, as: 'savedReport', attributes: ['id', 'name', 'report_type'] }],
          order: [['created_at', 'DESC']],
          transaction: t
        });
      });
      return res.status(200).json({
        data: rows.map((s) => ({
          ...s.toJSON(),
          report_name: s.savedReport?.name || 'Saved Report',
          report_type: s.savedReport?.report_type || 'enrollments'
        }))
      });
    } catch (err) {
      next(err);
    }
  }

  static async createSchedule(req, res, next) {
    try {
      const b = req.body;
      const freqCronMap = {
        daily: '0 8 * * *',
        weekly: '0 8 * * 1',
        monthly: '0 8 1 * *'
      };
      const cronExpression = b.cronExpression || freqCronMap[b.frequency || 'weekly'] || '0 8 * * 1';

      const created = await withTenantContext(req.organizationId, async (t) => {
        const saved = await SavedReport.findOne({
          where: { id: b.savedReportId, organization_id: req.organizationId },
          transaction: t
        });
        if (!saved) throw new NotFoundError('Saved Report');

        return ScheduledReport.create(
          {
            organization_id: req.organizationId,
            saved_report_id: saved.id,
            cron_expression: cronExpression,
            recipients: b.recipients,
            export_format: b.exportFormat || 'csv',
            is_active: b.isActive !== false
          },
          { transaction: t }
        );
      });

      await auditFromReq(req, 'report.scheduled', 'scheduled_report', created.id, {
        cron: created.cron_expression,
        recipientsCount: created.recipients?.length || 0
      });
      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async updateSchedule(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const sch = await ScheduledReport.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!sch) throw new NotFoundError('Scheduled Report');
        const updates = {};
        if (b.isActive !== undefined) updates.is_active = Boolean(b.isActive);
        if (b.exportFormat !== undefined) updates.export_format = b.exportFormat;
        if (Array.isArray(b.recipients)) updates.recipients = b.recipients;
        await sch.update(updates, { transaction: t });
        return sch;
      });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteSchedule(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const sch = await ScheduledReport.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!sch) throw new NotFoundError('Scheduled Report');
        await sch.destroy({ transaction: t });
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async runScheduleNow(req, res, next) {
    try {
      const result = await ReportDeliveryService.deliverSchedule(req.organizationId, req.params.id);
      await auditFromReq(req, 'report.schedule_executed', 'scheduled_report', req.params.id, result);
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }
}
