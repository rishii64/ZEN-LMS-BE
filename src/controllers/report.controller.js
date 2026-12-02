import PDFDocument from 'pdfkit';
import XLSX from 'xlsx';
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
  Enrollment,
  Grade,
  Certificate,
  AuditLog,
  User,
  CompletionRecord,
  withTenantContext
} from '../models/index.js';
import { auditFromReq } from '../services/audit.service.js';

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

  static async exportReport(req, res, next) {
    try {
      const reportType = String(req.query.type || 'enrollments');
      const format = String(req.query.format || 'csv').toLowerCase();

      const rows = await withTenantContext(req.organizationId, async (t) => {
        if (reportType === 'completions' || reportType === 'enrollments') {
          const enrollments = await Enrollment.findAll({
            where: { organization_id: req.organizationId },
            include: [
              {
                model: OrganizationMembership,
                as: 'membership',
                include: [
                  { model: User, as: 'user', attributes: ['full_name', 'email'] },
                  { model: Department, as: 'department', attributes: ['name'] }
                ]
              },
              { model: Course, as: 'course', attributes: ['title'] },
              { model: CompletionRecord, as: 'completion', attributes: ['completion_percent'] }
            ],
            order: [['created_at', 'DESC']],
            limit: 500,
            transaction: t
          });

          return enrollments.map((e) => ({
            learner_name: e.membership?.user?.full_name || '',
            email: e.membership?.user?.email || '',
            department: e.membership?.department?.name || '',
            course: e.course?.title || '',
            status: e.status,
            is_mandatory: e.is_mandatory,
            completion_percent: e.completion?.completion_percent || 0,
            due_date: e.due_date,
            enrolled_at: e.enrolled_at,
            completed_at: e.completed_at
          }));
        }

        if (reportType === 'certificates') {
          const certs = await Certificate.findAll({
            where: { organization_id: req.organizationId },
            order: [['issued_at', 'DESC']],
            limit: 500,
            transaction: t
          });
          return certs.map((c) => ({
            certificate_number: c.certificate_number,
            recipient_name: c.recipient_name,
            course_title: c.course_title,
            issued_at: c.issued_at,
            expires_at: c.expires_at,
            revoked_at: c.revoked_at
          }));
        }

        return [];
      });

      await auditFromReq(req, 'report.exported', 'report', reportType, { format, rowCount: rows.length });

      if (format === 'xlsx') {
        const ws = XLSX.utils.json_to_sheet(rows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, reportType);
        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${reportType}-report.xlsx"`);
        return res.send(buf);
      }

      if (format === 'pdf') {
        const doc = new PDFDocument({ margin: 36, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${reportType}-report.pdf"`);
        doc.pipe(res);
        doc.fontSize(18).text(`${req.organization?.name || 'Enterprise LMS'} — ${reportType.toUpperCase()} REPORT`);
        doc.fontSize(10).fillColor('#64748b').text(`Generated: ${new Date().toISOString()} | Rows: ${rows.length}`);
        doc.moveDown();
        doc.fillColor('#0f172a').fontSize(9);
        for (const row of rows.slice(0, 80)) {
          doc.text(Object.entries(row).map(([k, v]) => `${k}: ${v ?? '-'}`).join(' | '));
          doc.moveDown(0.3);
        }
        doc.end();
        return;
      }

      // Default CSV
      const headers = rows.length ? Object.keys(rows[0]) : ['empty'];
      const csvLines = [
        headers.join(','),
        ...rows.map((r) => headers.map((h) => `"${String(r[h] ?? '').replace(/"/g, '""')}"`).join(','))
      ];
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${reportType}-report.csv"`);
      return res.send(csvLines.join('\n'));
    } catch (err) {
      next(err);
    }
  }
}
