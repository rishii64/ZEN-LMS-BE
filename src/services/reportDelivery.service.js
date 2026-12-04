import PDFDocument from 'pdfkit';
import XLSX from 'xlsx';
import { Op } from 'sequelize';
import {
  Organization,
  OrganizationMembership,
  Department,
  Course,
  LearningSession,
  Attendance,
  Enrollment,
  Assessment,
  AssessmentAttempt,
  Certificate,
  LearningEvent,
  ForumThread,
  Survey,
  CompletionRecord,
  SavedReport,
  ScheduledReport,
  User,
  withPlatformContext,
  withTenantContext
} from '../models/index.js';
import { NotFoundError } from '../utils/errors.js';
import { sendReportEmail } from './mail.service.js';
import { logger } from '../config/logger.js';

function cleanName(name) {
  const cleaned = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || String(name || '').trim() || '';
}

function projectColumns(rows, selectedColumns) {
  if (!Array.isArray(selectedColumns) || selectedColumns.length === 0) return rows;
  return rows.map((row) => {
    const out = {};
    for (const col of selectedColumns) {
      if (Object.prototype.hasOwnProperty.call(row, col)) {
        out[col] = row[col];
      }
    }
    return Object.keys(out).length ? out : row;
  });
}

function parseDateRange(filters = {}) {
  const from = filters.dateFrom ? new Date(filters.dateFrom) : null;
  const to = filters.dateTo ? new Date(filters.dateTo) : null;
  const range = {};
  if (from && !Number.isNaN(from.getTime())) range[Op.gte] = from;
  if (to && !Number.isNaN(to.getTime())) {
    const end = new Date(to);
    if (String(filters.dateTo).length === 10) end.setHours(23, 59, 59, 999);
    range[Op.lte] = end;
  }
  return Object.keys(range).length || Reflect.ownKeys(range).length ? range : null;
}

export async function buildReportRows(organizationId, reportType, filters = {}, transaction = null) {
  const runner = async (t) => {
    const dateRange = parseDateRange(filters);
    let rows = [];

    if (reportType === 'completions' || reportType === 'enrollments') {
      const enrWhere = { organization_id: organizationId };
      if (filters.courseId) enrWhere.course_id = filters.courseId;
      if (filters.status) enrWhere.status = filters.status;
      if (filters.isMandatory === true || filters.isMandatory === 'true') enrWhere.is_mandatory = true;
      if (reportType === 'completions') enrWhere.status = 'completed';
      if (dateRange) enrWhere.created_at = dateRange;

      const enrollments = await Enrollment.findAll({
        where: enrWhere,
        include: [
          {
            model: OrganizationMembership,
            as: 'membership',
            ...(filters.departmentId ? { where: { primary_department_id: filters.departmentId }, required: true } : {}),
            include: [
              { model: User, as: 'user', attributes: ['full_name', 'email'] },
              { model: Department, as: 'department', attributes: ['id', 'name'] }
            ]
          },
          { model: Course, as: 'course', attributes: ['id', 'title'] },
          {
            model: CompletionRecord,
            as: 'completion',
            attributes: ['completion_percent', 'assessment_passed', 'total_learning_seconds']
          }
        ],
        order: [['created_at', 'DESC']],
        limit: 500,
        transaction: t
      });

      rows = enrollments.map((e) => ({
        learner_name: cleanName(e.membership?.user?.full_name),
        email: e.membership?.user?.email || '',
        department: e.membership?.department?.name || '',
        course: e.course?.title || '',
        status: e.status,
        is_mandatory: Boolean(e.is_mandatory),
        completion_percent: Number(e.completion?.completion_percent || 0),
        assessment_passed: e.completion?.assessment_passed ?? '',
        due_date: e.due_date,
        last_activity_at: e.last_activity_at,
        completed_at: e.completed_at
      }));
    } else if (reportType === 'assessments') {
      const attWhere = { organization_id: organizationId };
      if (filters.status) attWhere.status = filters.status;
      if (dateRange) attWhere.created_at = dateRange;

      const attempts = await AssessmentAttempt.findAll({
        where: attWhere,
        include: [
          {
            model: OrganizationMembership,
            as: 'membership',
            ...(filters.departmentId ? { where: { primary_department_id: filters.departmentId }, required: true } : {}),
            include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
          },
          {
            model: Assessment,
            as: 'assessment',
            attributes: ['title', 'course_id', 'passing_score_percent'],
            ...(filters.courseId ? { where: { course_id: filters.courseId }, required: true } : {}),
            include: [{ model: Course, as: 'course', attributes: ['title'], required: false }]
          }
        ],
        order: [['created_at', 'DESC']],
        limit: 500,
        transaction: t
      });

      rows = attempts.map((a) => ({
        learner_name: cleanName(a.membership?.user?.full_name),
        email: a.membership?.user?.email || '',
        course: a.assessment?.course?.title || '',
        assessment: a.assessment?.title || '',
        attempt_number: a.attempt_number,
        status: a.status,
        score_earned: a.score_earned ?? '',
        score_possible: a.score_possible ?? '',
        percentage: a.percentage ?? '',
        passed: a.passed ?? '',
        submitted_at: a.submitted_at
      }));
    } else if (reportType === 'certificates') {
      const certWhere = { organization_id: organizationId };
      if (filters.courseId) certWhere.course_id = filters.courseId;
      if (dateRange) certWhere.issued_at = dateRange;

      const certs = await Certificate.findAll({
        where: certWhere,
        order: [['issued_at', 'DESC']],
        limit: 500,
        transaction: t
      });

      const nowMs = Date.now();
      rows = certs
        .map((c) => {
          const isExpired = Boolean(!c.revoked_at && c.expires_at && new Date(c.expires_at).getTime() < nowMs);
          const effectiveStatus = c.revoked_at ? 'revoked' : isExpired ? 'expired' : 'valid';
          return {
            certificate_number: c.certificate_number,
            recipient_name: cleanName(c.recipient_name),
            course_title: c.course_title,
            status: effectiveStatus,
            issued_at: c.issued_at,
            expires_at: c.expires_at,
            revoked_at: c.revoked_at
          };
        })
        .filter((r) => !filters.status || r.status === filters.status);
    } else if (reportType === 'attendance') {
      const attWhere = { organization_id: organizationId };
      if (filters.status) attWhere.status = filters.status;
      if (dateRange) attWhere.created_at = dateRange;

      const attRows = await Attendance.findAll({
        where: attWhere,
        include: [
          {
            model: LearningSession,
            as: 'session',
            attributes: ['title', 'course_id', 'session_type', 'starts_at'],
            ...(filters.courseId ? { where: { course_id: filters.courseId }, required: true } : {}),
            include: [{ model: Course, as: 'course', attributes: ['title'], required: false }]
          },
          {
            model: OrganizationMembership,
            as: 'membership',
            ...(filters.departmentId ? { where: { primary_department_id: filters.departmentId }, required: true } : {}),
            include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
          }
        ],
        order: [['created_at', 'DESC']],
        limit: 500,
        transaction: t
      });

      rows = attRows.map((a) => ({
        session: a.session?.title || '',
        course: a.session?.course?.title || '',
        session_type: a.session?.session_type || '',
        learner_name: cleanName(a.membership?.user?.full_name),
        email: a.membership?.user?.email || '',
        status: a.status,
        check_in_at: a.check_in_at,
        notes: a.notes || ''
      }));
    } else if (reportType === 'engagement') {
      const courseWhere = { organization_id: organizationId };
      if (filters.courseId) courseWhere.id = filters.courseId;
      if (filters.status) courseWhere.status = filters.status;

      const courses = await Course.findAll({
        where: courseWhere,
        attributes: ['id', 'title', 'status'],
        order: [['created_at', 'DESC']],
        limit: 200,
        transaction: t
      });

      const [events, threads, surveys, sessions, comps] = await Promise.all([
        LearningEvent.findAll({
          where: { organization_id: organizationId, ...(dateRange ? { created_at: dateRange } : {}) },
          attributes: ['course_id', 'duration_seconds'],
          transaction: t
        }),
        ForumThread.findAll({ where: { organization_id: organizationId }, attributes: ['course_id'], transaction: t }),
        Survey.findAll({ where: { organization_id: organizationId }, attributes: ['id', 'course_id'], transaction: t }),
        LearningSession.findAll({ where: { organization_id: organizationId }, attributes: ['course_id'], transaction: t }),
        CompletionRecord.findAll({
          where: { organization_id: organizationId },
          attributes: ['course_id', 'total_learning_seconds', 'is_course_completed'],
          transaction: t
        })
      ]);

      rows = courses.map((c) => {
        const cEvents = events.filter((e) => e.course_id === c.id);
        const cThreads = threads.filter((th) => th.course_id === c.id).length;
        const cSurveys = surveys.filter((sv) => sv.course_id === c.id).length;
        const cSessions = sessions.filter((s) => s.course_id === c.id).length;
        const cComps = comps.filter((cp) => cp.course_id === c.id);
        const learningHours = Math.round(
          (cComps.reduce((sum, cp) => sum + Number(cp.total_learning_seconds || 0), 0) / 3600) * 100
        ) / 100;
        return {
          course: c.title,
          status: c.status,
          learning_events: cEvents.length,
          learning_hours: learningHours,
          completions: cComps.filter((cp) => cp.is_course_completed).length,
          live_sessions: cSessions,
          discussions: cThreads,
          surveys: cSurveys
        };
      });
    }

    return projectColumns(rows, filters.columns);
  };

  return transaction ? runner(transaction) : withTenantContext(organizationId, runner);
}

export async function generateReportBuffer({ organizationName, reportTitle, reportType, rows, format = 'csv' }) {
  const fmt = String(format || 'csv').toLowerCase();
  const safeSlug = String(reportType || 'report').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();

  if (fmt === 'xlsx') {
    const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ message: 'No matching records' }]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, safeSlug.slice(0, 31) || 'report');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    return {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${safeSlug}-report.xlsx`,
      buffer
    };
  }

  if (fmt === 'pdf') {
    const buffer = await new Promise((resolve, reject) => {
      const chunks = [];
      const doc = new PDFDocument({ margin: 36, size: 'A4' });
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).text(`${organizationName || 'Enterprise LMS'} — ${reportTitle || String(reportType).toUpperCase()}`);
      doc.fontSize(9).fillColor('#64748b').text(`Generated: ${new Date().toISOString()} | Rows: ${rows.length}`);
      doc.moveDown();
      doc.fillColor('#0f172a').fontSize(8.5);
      for (const row of rows.slice(0, 100)) {
        doc.text(Object.entries(row).map(([k, v]) => `${k}: ${v ?? '-'}`).join(' | '));
        doc.moveDown(0.3);
      }
      doc.end();
    });

    return {
      contentType: 'application/pdf',
      filename: `${safeSlug}-report.pdf`,
      buffer
    };
  }

  const headers = rows.length ? Object.keys(rows[0]) : ['empty'];
  const csvLines = [
    headers.join(','),
    ...rows.map((r) => headers.map((h) => `"${String(r[h] ?? '').replace(/"/g, '""')}"`).join(','))
  ];
  return {
    contentType: 'text/csv',
    filename: `${safeSlug}-report.csv`,
    buffer: Buffer.from(csvLines.join('\n'), 'utf8')
  };
}

function isScheduleDue(schedule, now = new Date()) {
  if (!schedule.last_run_at) return true;
  const elapsedMs = now.getTime() - new Date(schedule.last_run_at).getTime();
  const cron = String(schedule.cron_expression || '');
  if (cron.includes('* * 1') || cron.includes('monthly')) {
    return elapsedMs >= 28 * 86400 * 1000;
  }
  if (cron.includes('* * *')) {
    // '0 8 * * *' = daily; '0 8 * * 1' = weekly
    if (cron.trim().endsWith('1')) return elapsedMs >= 6.5 * 86400 * 1000;
    return elapsedMs >= 23 * 3600 * 1000;
  }
  return elapsedMs >= 6.5 * 86400 * 1000;
}

export class ReportDeliveryService {
  static async deliverSchedule(organizationId, scheduleId, transaction = null) {
    const runner = async (t) => {
      const schedule = await ScheduledReport.findOne({
        where: { id: scheduleId, organization_id: organizationId },
        include: [{ model: SavedReport, as: 'savedReport' }],
        transaction: t
      });
      if (!schedule || !schedule.savedReport) throw new NotFoundError('Scheduled Report');

      const org = await Organization.findByPk(organizationId, { attributes: ['name'], transaction: t });
      const saved = schedule.savedReport;
      const filters = saved.definition || {};
      const rows = await buildReportRows(organizationId, saved.report_type, filters, t);
      const { filename, buffer } = await generateReportBuffer({
        organizationName: org?.name || 'Enterprise LMS',
        reportTitle: saved.name,
        reportType: saved.report_type,
        rows,
        format: schedule.export_format || 'csv'
      });

      const recipients = (schedule.recipients || []).filter(Boolean);
      for (const email of recipients) {
        await sendReportEmail({
          to: email,
          organizationName: org?.name || 'Enterprise LMS',
          reportName: saved.name,
          format: schedule.export_format || 'csv',
          filename,
          buffer,
          rowCount: rows.length
        });
      }

      await schedule.update({ last_run_at: new Date() }, { transaction: t });
      return { scheduleId: schedule.id, recipientsCount: recipients.length, rowCount: rows.length };
    };

    return transaction ? runner(transaction) : withTenantContext(organizationId, runner);
  }

  static async dispatchDueSchedules() {
    const orgs = await withPlatformContext(async (t) =>
      Organization.findAll({ where: { status: 'active' }, attributes: ['id'], transaction: t })
    );

    let delivered = 0;
    const now = new Date();
    for (const org of orgs) {
      try {
        await withTenantContext(org.id, async (t) => {
          const schedules = await ScheduledReport.findAll({
            where: { organization_id: org.id, is_active: true },
            transaction: t
          });
          for (const sch of schedules) {
            if (isScheduleDue(sch, now)) {
              await this.deliverSchedule(org.id, sch.id, t);
              delivered += 1;
            }
          }
        });
      } catch (err) {
        logger.warn({ orgId: org.id, err: err.message }, 'Scheduled report dispatch warning');
      }
    }
    return { delivered };
  }
}
