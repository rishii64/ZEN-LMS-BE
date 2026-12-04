import { Op } from 'sequelize';
import {
  Enrollment,
  Course,
  CourseOffering,
  OrganizationMembership,
  User,
  Department,
  Location,
  GroupMembership,
  CompletionRecord,
  LearningSession,
  Attendance,
  withTenantContext
} from '../models/index.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../utils/errors.js';
import { hasInstructorRole } from '../middleware/rbac.js';
import { parsePagination, paginatedResponse } from '../utils/pagination.js';
import { auditFromReq } from '../services/audit.service.js';
import { NotificationService } from '../services/notification.service.js';

function isPastDate(d) {
  return Boolean(d && new Date(d).getTime() < Date.now());
}

export class EnrollmentController {
  static async listEnrollments(req, res, next) {
    try {
      const pg = parsePagination(req.query);
      const scope = req.permissionScope;
      const courseId = req.query.courseId || null;
      const offeringId = req.query.offeringId || null;
      const statusFilter = req.query.status || null;
      const mine = req.query.mine === 'true';

      const data = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = { organization_id: req.organizationId };

        if (mine || scope?.scope === 'self') {
          whereClause.membership_id = req.membership.id;
        } else if (scope?.scope === 'department') {
          const depts = [...new Set([...(scope.scopeEntities?.department || []), req.membership.primary_department_id].filter(Boolean))];
          if (depts.length === 0) return paginatedResponse([], 0, pg);
        }

        if (courseId) whereClause.course_id = courseId;
        if (offeringId) whereClause.offering_id = offeringId;
        if (statusFilter) whereClause.status = statusFilter;

        const { count, rows } = await Enrollment.findAndCountAll({
          where: whereClause,
          include: [
            { model: Course, as: 'course', attributes: ['id', 'title', 'delivery_mode', 'estimated_minutes'] },
            { model: CourseOffering, as: 'offering', attributes: ['id', 'cohort_name', 'delivery_mode'], required: false },
            {
              model: OrganizationMembership,
              as: 'membership',
              include: [
                { model: User, as: 'user', attributes: ['full_name', 'email'] },
                { model: Department, as: 'department', attributes: ['name'], required: false },
                { model: Location, as: 'location', attributes: ['name'], required: false }
              ]
            },
            { model: CompletionRecord, as: 'completion', required: false }
          ],
          limit: pg.limit,
          offset: pg.offset,
          order: [['created_at', 'DESC']],
          transaction: t
        });

        const formatted = rows.map((e) => {
          const isExpired =
            e.status === 'expired' ||
            (Boolean(e.due_date) && isPastDate(e.due_date) && e.status !== 'completed');
          return {
            ...e.toJSON(),
            is_expired: isExpired,
            course_title: e.course?.title,
            cohort_name: e.offering?.cohort_name || null,
            delivery_mode: e.offering?.delivery_mode || e.course?.delivery_mode,
            estimated_minutes: e.course?.estimated_minutes,
            learner_name: e.membership?.user?.full_name,
            learner_email: e.membership?.user?.email,
            department_name: e.membership?.department?.name || null,
            location_name: e.membership?.location?.name || null,
            completion_percent: e.completion?.completion_percent || 0,
            completed_units: e.completion?.completed_units || 0,
            total_required_units: e.completion?.total_required_units || 0,
            assessment_passed: e.completion?.assessment_passed
          };
        });

        return paginatedResponse(formatted, count, pg);
      });

      return res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  }

  static async listOfferings(req, res, next) {
    try {
      const courseId = req.query.courseId || null;
      const rows = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = { organization_id: req.organizationId };
        if (courseId) whereClause.course_id = courseId;

        const offerings = await CourseOffering.findAll({
          where: whereClause,
          include: [
            { model: Course, as: 'course', attributes: ['id', 'title', 'code', 'delivery_mode'] },
            {
              model: OrganizationMembership,
              as: 'instructor',
              required: false,
              include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
            }
          ],
          order: [['created_at', 'DESC']],
          transaction: t
        });

        const offeringIds = offerings.map((o) => o.id);
        const enrRows = offeringIds.length
          ? await Enrollment.findAll({
              where: {
                organization_id: req.organizationId,
                offering_id: { [Op.in]: offeringIds },
                status: { [Op.in]: ['active', 'completed', 'waitlisted', 'pending_approval'] }
              },
              attributes: ['offering_id', 'status'],
              transaction: t
            })
          : [];

        const statsMap = new Map();
        for (const r of enrRows) {
          const cur = statsMap.get(r.offering_id) || { active: 0, waitlisted: 0, pending: 0 };
          if (r.status === 'active' || r.status === 'completed') cur.active += 1;
          else if (r.status === 'waitlisted') cur.waitlisted += 1;
          else if (r.status === 'pending_approval') cur.pending += 1;
          statsMap.set(r.offering_id, cur);
        }

        return offerings.map((o) => {
          const st = statsMap.get(o.id) || { active: 0, waitlisted: 0, pending: 0 };
          const isExpired = !o.is_active || isPastDate(o.due_date) || isPastDate(o.ends_at);
          return {
            ...o.toJSON(),
            is_expired: isExpired,
            course_title: o.course?.title || null,
            instructor_name: o.instructor?.user?.full_name || null,
            active_count: st.active,
            waitlisted_count: st.waitlisted,
            pending_count: st.pending
          };
        });
      });

      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createOffering(req, res, next) {
    try {
      const b = req.body;
      const row = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { id: b.courseId, organization_id: req.organizationId },
          attributes: ['id', 'title'],
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        const offering = await CourseOffering.create(
          {
            organization_id: req.organizationId,
            course_id: b.courseId,
            cohort_name: b.cohortName,
            delivery_mode: b.deliveryMode || 'self_paced',
            instructor_membership_id: b.instructorMembershipId || null,
            capacity: b.capacity ? Number(b.capacity) : null,
            waitlist_enabled: b.waitlistEnabled !== false,
            requires_approval: Boolean(b.requiresApproval),
            starts_at: b.startsAt || null,
            ends_at: b.endsAt || null,
            due_date: b.dueDate || null,
            is_active: b.isActive !== false
          },
          { transaction: t }
        );

        await NotificationService.notifyCourseAudience({
          organizationId: req.organizationId,
          courseId: b.courseId,
          extraMembershipIds: [b.instructorMembershipId, req.membership.id],
          extraUserIds: [req.user.id],
          includeAdmins: true,
          title: `New Cohort: ${offering.cohort_name}`,
          body: `A new ${offering.delivery_mode.replace('_', ' ')} cohort was created for ${course.title}.`,
          actionUrl: `/courses/${b.courseId}`,
          metadata: { type: 'cohort_created', offeringId: offering.id, courseId: b.courseId },
          transaction: t
        });

        return offering;
      });
      await auditFromReq(req, 'offerings.created', 'course_offering', row.id, { cohortName: row.cohort_name });
      return res.status(201).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async updateOffering(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const offering = await CourseOffering.findOne({
          where: { id: req.params.offeringId, organization_id: req.organizationId },
          transaction: t
        });
        if (!offering) throw new NotFoundError('Course Offering');

        const updates = {};
        if (b.cohortName !== undefined) updates.cohort_name = b.cohortName;
        if (b.deliveryMode !== undefined) updates.delivery_mode = b.deliveryMode;
        if (b.instructorMembershipId !== undefined) updates.instructor_membership_id = b.instructorMembershipId || null;
        if (b.capacity !== undefined) updates.capacity = b.capacity ? Number(b.capacity) : null;
        if (b.waitlistEnabled !== undefined) updates.waitlist_enabled = Boolean(b.waitlistEnabled);
        if (b.requiresApproval !== undefined) updates.requires_approval = Boolean(b.requiresApproval);
        if (b.startsAt !== undefined) updates.starts_at = b.startsAt || null;
        if (b.endsAt !== undefined) updates.ends_at = b.endsAt || null;
        if (b.dueDate !== undefined) updates.due_date = b.dueDate || null;
        if (b.isActive !== undefined) updates.is_active = Boolean(b.isActive);

        await offering.update(updates, { transaction: t });
        return offering;
      });

      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async deleteOffering(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const offering = await CourseOffering.findOne({
          where: { id: req.params.offeringId, organization_id: req.organizationId },
          transaction: t
        });
        if (!offering) throw new NotFoundError('Course Offering');
        await offering.destroy({ transaction: t });
      });
      return res.status(200).json({ success: true, message: 'Course offering deleted' });
    } catch (err) {
      next(err);
    }
  }

  static async enroll(req, res, next) {
    try {
      const b = req.body;
      const isAdminOrInstructor = Boolean(req.membership?.is_org_admin || hasInstructorRole(req.roles || []));
      const isAdminAssignment = Boolean(
        b.membershipIds?.length || b.departmentId || b.groupId || b.locationId || b.isMandatory || b.dueDate
      );
      if (isAdminAssignment && !isAdminOrInstructor) {
        throw new ForbiddenError('Only tenant admins and instructors can assign learning.');
      }

      const created = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { organization_id: req.organizationId, id: b.courseId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        let offering = null;
        if (b.offeringId) {
          offering = await CourseOffering.findOne({
            where: { organization_id: req.organizationId, id: b.offeringId },
            transaction: t
          });
          if (!offering) throw new NotFoundError('Course Offering');
          if (!offering.is_active || isPastDate(offering.due_date) || isPastDate(offering.ends_at)) {
            throw new BadRequestError('This cohort has expired or passed its due date and no longer accepts enrollments.');
          }
        }

        if (b.dueDate && isPastDate(b.dueDate)) {
          throw new BadRequestError('Enrollment due date cannot be in the past.');
        }

        let targets = b.membershipIds ? [...b.membershipIds] : [];
        let source = targets.length > 0 ? 'admin' : 'self';

        if (b.departmentId) {
          source = 'department';
          const mems = await OrganizationMembership.findAll({
            where: {
              organization_id: req.organizationId,
              primary_department_id: b.departmentId,
              status: 'active'
            },
            attributes: ['id'],
            transaction: t
          });
          targets.push(...mems.map((m) => m.id));
        }

        if (b.groupId) {
          source = 'group';
          const gmRows = await GroupMembership.findAll({
            where: {
              organization_id: req.organizationId,
              group_id: b.groupId
            },
            attributes: ['membership_id'],
            transaction: t
          });
          const gmIds = gmRows.map((r) => r.membership_id);
          if (gmIds.length) {
            const activeMems = await OrganizationMembership.findAll({
              where: { organization_id: req.organizationId, id: { [Op.in]: gmIds }, status: 'active' },
              attributes: ['id'],
              transaction: t
            });
            targets.push(...activeMems.map((m) => m.id));
          }
        }

        if (b.locationId) {
          source = 'location';
          const locMems = await OrganizationMembership.findAll({
            where: {
              organization_id: req.organizationId,
              primary_location_id: b.locationId,
              status: 'active'
            },
            attributes: ['id'],
            transaction: t
          });
          targets.push(...locMems.map((m) => m.id));
        }

        targets = [...new Set(targets)];
        const isBulkTarget = Boolean(b.membershipIds?.length || b.departmentId || b.groupId || b.locationId);
        if (!isBulkTarget && targets.length === 0) targets = [req.membership.id];
        if (isBulkTarget && targets.length === 0) {
          throw new BadRequestError('No active members found matching the selected assignment target.');
        }

        const isSelfOnly = !isBulkTarget;
        const inserted = [];
        for (const mId of targets) {
          const expiredPrior = await Enrollment.findOne({
            where: {
              organization_id: req.organizationId,
              course_id: b.courseId,
              membership_id: mId,
              ...(b.offeringId ? { offering_id: b.offeringId } : {}),
              [Op.or]: [
                { status: 'expired' },
                {
                  due_date: { [Op.lt]: new Date() },
                  status: { [Op.notIn]: ['completed', 'rejected'] }
                }
              ]
            },
            transaction: t
          });
          if (expiredPrior) {
            throw new BadRequestError('Enrollment has passed its due date or expired and cannot be re-enrolled.');
          }

          const existingActive = await Enrollment.findOne({
            where: {
              organization_id: req.organizationId,
              course_id: b.courseId,
              offering_id: b.offeringId || null,
              membership_id: mId,
              status: { [Op.notIn]: ['dropped', 'rejected'] }
            },
            transaction: t
          });
          if (existingActive) {
            inserted.push(existingActive);
            continue;
          }

          if (
            Array.isArray(course.prerequisite_course_ids) &&
            course.prerequisite_course_ids.length > 0 &&
            (isSelfOnly ? mId === req.membership.id : !req.membership.is_org_admin)
          ) {
            const completedPrereqs = await CompletionRecord.findAll({
              where: {
                organization_id: req.organizationId,
                membership_id: mId,
                course_id: { [Op.in]: course.prerequisite_course_ids },
                is_course_completed: true
              },
              attributes: ['course_id'],
              transaction: t
            });
            const completedIds = new Set(completedPrereqs.map((r) => r.course_id));
            const missingIds = course.prerequisite_course_ids.filter((pid) => !completedIds.has(pid));
            if (missingIds.length > 0) {
              const missingCourses = await Course.findAll({
                where: { organization_id: req.organizationId, id: { [Op.in]: missingIds } },
                attributes: ['title'],
                transaction: t
              });
              const names = missingCourses.map((c) => c.title).join(', ') || 'required prerequisite course(s)';
              throw new BadRequestError(`Complete prerequisite course(s) first: ${names}`);
            }
          }

          let status = 'active';
          let waitlistPos = null;

          if (offering?.requires_approval && isSelfOnly && mId === req.membership.id && !req.membership.is_org_admin) {
            status = 'pending_approval';
          } else if (offering?.capacity) {
            const activeCount = await Enrollment.count({
              where: {
                organization_id: req.organizationId,
                offering_id: offering.id,
                status: { [Op.in]: ['active', 'completed'] }
              },
              transaction: t
            });
            if (activeCount >= offering.capacity) {
              if (!offering.waitlist_enabled) {
                throw new BadRequestError('Course offering capacity reached');
              }
              status = 'waitlisted';
              const wlCount = await Enrollment.count({
                where: { organization_id: req.organizationId, offering_id: offering.id, status: 'waitlisted' },
                transaction: t
              });
              waitlistPos = wlCount + 1;
            }
          }

          const enr = await Enrollment.create(
            {
              organization_id: req.organizationId,
              course_id: b.courseId,
              offering_id: b.offeringId || null,
              membership_id: mId,
              assigned_by_membership_id: req.membership.id,
              assignment_source: source,
              is_mandatory: Boolean(b.isMandatory || course.is_mandatory),
              status,
              waitlist_position: waitlistPos,
              due_date: b.dueDate || offering?.due_date || null,
              last_activity_at: new Date()
            },
            { transaction: t }
          );

          await CompletionRecord.findOrCreate({
            where: { organization_id: req.organizationId, enrollment_id: enr.id },
            defaults: {
              organization_id: req.organizationId,
              enrollment_id: enr.id,
              membership_id: mId,
              course_id: b.courseId
            },
            transaction: t
          });

          inserted.push(enr);

          const notifTitle =
            status === 'waitlisted'
              ? `Waitlisted: ${course.title}`
              : status === 'pending_approval'
              ? `Enrollment Pending Approval: ${course.title}`
              : `New Enrollment: ${course.title}`;
          const notifBody =
            status === 'waitlisted'
              ? `You are #${waitlistPos} on the waitlist for ${offering?.cohort_name || course.title}.`
              : status === 'pending_approval'
              ? `Your enrollment request for ${course.title} was submitted for approval.`
              : `You have been enrolled in ${course.title}${offering ? ` (${offering.cohort_name})` : ''}.`;

          await NotificationService.notifyMemberships({
            organizationId: req.organizationId,
            membershipIds: [mId],
            title: notifTitle,
            body: notifBody,
            actionUrl: `/courses/${b.courseId}`,
            metadata: { type: 'enrollment_created', enrollmentId: enr.id, courseId: b.courseId, status },
            transaction: t
          });

          if (status === 'pending_approval') {
            const admins = await OrganizationMembership.findAll({
              where: { organization_id: req.organizationId, is_org_admin: true, status: 'active' },
              attributes: ['user_id'],
              transaction: t
            });
            await NotificationService.notifyUsers({
              organizationId: req.organizationId,
              userIds: admins.map((a) => a.user_id),
              title: `Approval Needed: ${course.title}`,
              body: `A learner requested enrollment in ${offering?.cohort_name || course.title}.`,
              actionUrl: '/enrollments',
              metadata: { type: 'enrollment_pending_approval', enrollmentId: enr.id, courseId: b.courseId },
              transaction: t
            });
          }
        }

        return inserted;
      });

      await auditFromReq(req, 'enrollments.created', 'course', b.courseId, { enrolledCount: created.length });
      return res.status(201).json({ data: created });
    } catch (err) {
      next(err);
    }
  }

  static async updateEnrollment(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const enr = await Enrollment.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!enr) throw new NotFoundError('Enrollment');

        const updates = {};
        if (b.isMandatory !== undefined) updates.is_mandatory = Boolean(b.isMandatory);
        if (b.dueDate !== undefined) updates.due_date = b.dueDate || null;
        if (b.offeringId !== undefined) updates.offering_id = b.offeringId || null;
        if (b.status !== undefined) {
          updates.status = b.status;
          if (b.status !== 'waitlisted') updates.waitlist_position = null;
        }

        await enr.update(updates, { transaction: t });
        return enr;
      });

      await auditFromReq(req, 'enrollments.updated', 'enrollment', updated.id);
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async approveEnrollment(req, res, next) {
    try {
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const enr = await Enrollment.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          include: [{ model: Course, as: 'course', attributes: ['id', 'title'] }],
          transaction: t
        });
        if (!enr) throw new NotFoundError('Enrollment');
        if (enr.status === 'expired' || (enr.due_date && isPastDate(enr.due_date))) {
          throw new BadRequestError('Cannot approve an expired or past-due enrollment.');
        }

        let nextStatus = 'active';
        let waitlistPos = null;

        if (enr.offering_id) {
          const offering = await CourseOffering.findOne({
            where: { id: enr.offering_id, organization_id: req.organizationId },
            transaction: t
          });
          if (offering && (!offering.is_active || isPastDate(offering.due_date) || isPastDate(offering.ends_at))) {
            throw new BadRequestError('This cohort has expired or passed its due date.');
          }
          if (offering?.capacity) {
            const activeCount = await Enrollment.count({
              where: {
                organization_id: req.organizationId,
                offering_id: offering.id,
                status: { [Op.in]: ['active', 'completed'] }
              },
              transaction: t
            });
            if (activeCount >= offering.capacity) {
              if (!offering.waitlist_enabled) {
                throw new BadRequestError('Course offering capacity reached');
              }
              nextStatus = 'waitlisted';
              const wlCount = await Enrollment.count({
                where: { organization_id: req.organizationId, offering_id: offering.id, status: 'waitlisted' },
                transaction: t
              });
              waitlistPos = wlCount + 1;
            }
          }
        }

        await enr.update(
          {
            status: nextStatus,
            waitlist_position: waitlistPos,
            approved_at: new Date(),
            approved_by_membership_id: req.membership.id
          },
          { transaction: t }
        );

        await NotificationService.notifyMemberships({
          organizationId: req.organizationId,
          membershipIds: [enr.membership_id],
          title: `Enrollment ${nextStatus === 'waitlisted' ? 'Waitlisted' : 'Approved'}`,
          body: `Your enrollment in ${enr.course?.title || 'the course'} is now ${nextStatus.replace('_', ' ')}.`,
          actionUrl: `/courses/${enr.course_id}`,
          metadata: { type: 'enrollment_approved', enrollmentId: enr.id, status: nextStatus },
          transaction: t
        });

        return enr;
      });

      await auditFromReq(req, 'enrollments.approved', 'enrollment', updated.id, { status: updated.status });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async rejectEnrollment(req, res, next) {
    try {
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const enr = await Enrollment.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!enr) throw new NotFoundError('Enrollment');
        await enr.update({ status: 'rejected', waitlist_position: null }, { transaction: t });
        return enr;
      });
      await auditFromReq(req, 'enrollments.rejected', 'enrollment', updated.id);
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async dropEnrollment(req, res, next) {
    try {
      const promoted = await withTenantContext(req.organizationId, async (t) => {
        const enr = await Enrollment.findOne({
          where: { id: req.params.id, organization_id: req.organizationId },
          transaction: t
        });
        if (!enr) throw new NotFoundError('Enrollment');

        const wasActive = enr.status === 'active' || enr.status === 'completed';
        await enr.update({ status: 'dropped', waitlist_position: null }, { transaction: t });

        let promotedRow = null;
        if (enr.offering_id && wasActive) {
          const offering = await CourseOffering.findOne({
            where: { id: enr.offering_id, organization_id: req.organizationId },
            transaction: t
          });
          if (offering) {
            const activeCount = await Enrollment.count({
              where: {
                organization_id: req.organizationId,
                offering_id: offering.id,
                status: { [Op.in]: ['active', 'completed'] }
              },
              transaction: t
            });
            if (!offering.capacity || activeCount < offering.capacity) {
              const nextWaitlisted = await Enrollment.findOne({
                where: {
                  organization_id: req.organizationId,
                  offering_id: offering.id,
                  status: 'waitlisted'
                },
                order: [
                  ['waitlist_position', 'ASC'],
                  ['created_at', 'ASC']
                ],
                transaction: t
              });
              if (nextWaitlisted) {
                await nextWaitlisted.update(
                  { status: 'active', waitlist_position: null, approved_at: new Date() },
                  { transaction: t }
                );
                promotedRow = nextWaitlisted;

                const remainingWl = await Enrollment.findAll({
                  where: {
                    organization_id: req.organizationId,
                    offering_id: offering.id,
                    status: 'waitlisted'
                  },
                  order: [
                    ['waitlist_position', 'ASC'],
                    ['created_at', 'ASC']
                  ],
                  transaction: t
                });
                let pos = 1;
                for (const r of remainingWl) {
                  await r.update({ waitlist_position: pos++ }, { transaction: t });
                }

                await NotificationService.notifyMemberships({
                  organizationId: req.organizationId,
                  membershipIds: [nextWaitlisted.membership_id],
                  title: 'Promoted from Waitlist',
                  body: `A seat opened up in ${offering.cohort_name}. Your enrollment is now active.`,
                  actionUrl: `/courses/${offering.course_id}`,
                  metadata: { type: 'enrollment_promoted', enrollmentId: nextWaitlisted.id, offeringId: offering.id },
                  transaction: t
                });
              }
            }
          }
        }
        return promotedRow;
      });

      await auditFromReq(req, 'enrollments.dropped', 'enrollment', req.params.id, { promotedEnrollmentId: promoted?.id || null });
      return res.status(200).json({ success: true, message: 'Enrollment dropped', promotedEnrollmentId: promoted?.id || null });
    } catch (err) {
      next(err);
    }
  }

  // Live / Classroom Training Sessions & Attendance
  static async listSessions(req, res, next) {
    try {
      const courseId = req.query.courseId || null;
      const offeringId = req.query.offeringId || null;
      const instructorId = req.query.instructorId || null;
      const rows = await withTenantContext(req.organizationId, async (t) => {
        const whereClause = { organization_id: req.organizationId };
        if (courseId) whereClause.course_id = courseId;
        if (offeringId) whereClause.offering_id = offeringId;
        if (instructorId) whereClause.instructor_membership_id = instructorId;

        const sessions = await LearningSession.findAll({
          where: whereClause,
          include: [
            { model: Course, as: 'course', attributes: ['id', 'title'] },
            { model: CourseOffering, as: 'offering', attributes: ['id', 'cohort_name'], required: false },
            {
              model: OrganizationMembership,
              as: 'instructor',
              required: false,
              include: [{ model: User, as: 'user', attributes: ['full_name'] }]
            }
          ],
          order: [['starts_at', 'ASC']],
          transaction: t
        });

        const sessionIds = sessions.map((s) => s.id);
        const attRows = sessionIds.length
          ? await Attendance.findAll({
              where: { organization_id: req.organizationId, session_id: { [Op.in]: sessionIds } },
              attributes: ['session_id', 'status'],
              transaction: t
            })
          : [];
        const attCountMap = new Map();
        for (const a of attRows) {
          const cur = attCountMap.get(a.session_id) || { total: 0, present: 0 };
          cur.total += 1;
          if (a.status === 'present' || a.status === 'late') cur.present += 1;
          attCountMap.set(a.session_id, cur);
        }

        return sessions.map((s) => {
          const cnt = attCountMap.get(s.id) || { total: 0, present: 0 };
          return {
            ...s.toJSON(),
            is_expired: s.status === 'cancelled' || isPastDate(s.ends_at),
            course_title: s.course?.title || null,
            cohort_name: s.offering?.cohort_name || null,
            instructor_name: s.instructor?.user?.full_name || null,
            attendance_recorded: cnt.total,
            attendance_present: cnt.present
          };
        });
      });

      return res.status(200).json({ data: rows });
    } catch (err) {
      next(err);
    }
  }

  static async createSession(req, res, next) {
    try {
      const b = req.body;
      if (new Date(b.endsAt).getTime() <= new Date(b.startsAt).getTime()) {
        throw new BadRequestError('Session end time must be after start time.');
      }
      const row = await withTenantContext(req.organizationId, async (t) => {
        const course = await Course.findOne({
          where: { id: b.courseId, organization_id: req.organizationId },
          transaction: t
        });
        if (!course) throw new NotFoundError('Course');

        const session = await LearningSession.create(
          {
            organization_id: req.organizationId,
            course_id: b.courseId,
            offering_id: b.offeringId || null,
            instructor_membership_id: b.instructorMembershipId || req.membership.id,
            title: b.title,
            description: b.description || null,
            session_type: b.sessionType || 'virtual_live',
            meeting_url: b.meetingUrl || null,
            location_name: b.locationName || null,
            starts_at: b.startsAt,
            ends_at: b.endsAt,
            status: 'scheduled'
          },
          { transaction: t }
        );

        await NotificationService.notifyCourseAudience({
          organizationId: req.organizationId,
          courseId: b.courseId,
          offeringId: b.offeringId || null,
          extraMembershipIds: [session.instructor_membership_id, req.membership.id],
          extraUserIds: [req.user.id],
          includeAdmins: true,
          sendEmail: true,
          title: `New Live Class: ${session.title}`,
          body: `Scheduled ${session.session_type.replace('_', ' ')} session for ${course.title} (${new Date(session.starts_at).toLocaleString()}).`,
          actionUrl: '/enrollments',
          metadata: { type: 'live_session_created', sessionId: session.id, courseId: b.courseId },
          transaction: t
        });

        return session;
      });
      await auditFromReq(req, 'sessions.created', 'learning_session', row.id, { title: row.title });
      return res.status(201).json({ data: row });
    } catch (err) {
      next(err);
    }
  }

  static async updateSession(req, res, next) {
    try {
      const b = req.body;
      const updated = await withTenantContext(req.organizationId, async (t) => {
        const session = await LearningSession.findOne({
          where: { id: req.params.sessionId, organization_id: req.organizationId },
          include: [{ model: Course, as: 'course', attributes: ['id', 'title'] }],
          transaction: t
        });
        if (!session) throw new NotFoundError('Learning Session');

        const nextStart = b.startsAt !== undefined ? new Date(b.startsAt) : new Date(session.starts_at);
        const nextEnd = b.endsAt !== undefined ? new Date(b.endsAt) : new Date(session.ends_at);
        if (Number.isNaN(nextStart.getTime()) || Number.isNaN(nextEnd.getTime()) || nextEnd.getTime() <= nextStart.getTime()) {
          throw new BadRequestError('Session end time must be after start time.');
        }

        const timeChanged =
          (b.startsAt !== undefined && Math.abs(nextStart.getTime() - new Date(session.starts_at).getTime()) > 1000) ||
          (b.endsAt !== undefined && Math.abs(nextEnd.getTime() - new Date(session.ends_at).getTime()) > 1000);

        const updates = {};
        if (b.title !== undefined) updates.title = b.title;
        if (b.description !== undefined) updates.description = b.description;
        if (b.offeringId !== undefined) updates.offering_id = b.offeringId || null;
        if (b.instructorMembershipId !== undefined) updates.instructor_membership_id = b.instructorMembershipId || null;
        if (b.sessionType !== undefined) updates.session_type = b.sessionType;
        if (b.meetingUrl !== undefined) updates.meeting_url = b.meetingUrl;
        if (b.locationName !== undefined) updates.location_name = b.locationName;
        if (b.startsAt !== undefined) updates.starts_at = nextStart;
        if (b.endsAt !== undefined) updates.ends_at = nextEnd;
        if (b.status !== undefined) {
          updates.status = b.status;
        } else if (timeChanged && session.status === 'scheduled') {
          updates.status = 'rescheduled';
        }
        if (b.rescheduledReason !== undefined) updates.rescheduled_reason = b.rescheduledReason;

        await session.update(updates, { transaction: t });

        const becameRescheduledOrCancelled =
          timeChanged || updates.status === 'rescheduled' || updates.status === 'cancelled';

        if (becameRescheduledOrCancelled) {
          const isCancelled = updates.status === 'cancelled';
          const reasonSuffix = session.rescheduled_reason ? ` Reason: ${session.rescheduled_reason}` : '';
          await NotificationService.notifyCourseAudience({
            organizationId: req.organizationId,
            courseId: session.course_id,
            offeringId: session.offering_id || null,
            extraMembershipIds: [session.instructor_membership_id, req.membership.id],
            includeAdmins: true,
            sendEmail: true,
            title: isCancelled
              ? `Session Cancelled: ${session.title}`
              : `Session Rescheduled: ${session.title}`,
            body: isCancelled
              ? `${session.title} (${session.course?.title || 'Course'}) was cancelled.${reasonSuffix}`
              : `${session.title} (${session.course?.title || 'Course'}) is now scheduled for ${nextStart.toLocaleString()}.${reasonSuffix}`,
            actionUrl: '/enrollments',
            metadata: { type: isCancelled ? 'live_session_cancelled' : 'live_session_rescheduled', sessionId: session.id, courseId: session.course_id },
            transaction: t
          });
        }

        return session;
      });
      await auditFromReq(req, 'sessions.updated', 'learning_session', updated.id, { status: updated.status });
      return res.status(200).json({ data: updated });
    } catch (err) {
      next(err);
    }
  }

  static async exportSessionIcs(req, res, next) {
    try {
      const session = await withTenantContext(req.organizationId, async (t) => {
        const record = await LearningSession.findOne({
          where: { id: req.params.sessionId, organization_id: req.organizationId },
          include: [{ model: Course, as: 'course', attributes: ['title'] }],
          transaction: t
        });
        if (!record) throw new NotFoundError('Learning Session');
        return record;
      });

      const formatIcsDate = (d) =>
        new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      const escapeIcs = (str) =>
        String(str || '')
          .replace(/\\/g, '\\\\')
          .replace(/\n/g, '\\n')
          .replace(/,/g, '\\,')
          .replace(/;/g, '\\;');

      const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Enterprise LMS//Live Sessions//EN',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        'BEGIN:VEVENT',
        `UID:${session.id}@lms.local`,
        `DTSTAMP:${formatIcsDate(new Date())}`,
        `DTSTART:${formatIcsDate(session.starts_at)}`,
        `DTEND:${formatIcsDate(session.ends_at)}`,
        `SUMMARY:${escapeIcs(`${session.title}${session.course?.title ? ` — ${session.course.title}` : ''}`)}`,
        `DESCRIPTION:${escapeIcs([session.description, session.meeting_url ? `Join URL: ${session.meeting_url}` : null].filter(Boolean).join('\\n'))}`,
        `LOCATION:${escapeIcs(session.location_name || session.meeting_url || 'Virtual')}`,
        session.meeting_url ? `URL:${session.meeting_url}` : null,
        `STATUS:${session.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'}`,
        'END:VEVENT',
        'END:VCALENDAR'
      ].filter(Boolean);

      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="session-${session.id.slice(0, 8)}.ics"`);
      return res.status(200).send(`${lines.join('\r\n')}\r\n`);
    } catch (err) {
      next(err);
    }
  }

  static async deleteSession(req, res, next) {
    try {
      await withTenantContext(req.organizationId, async (t) => {
        const session = await LearningSession.findOne({
          where: { id: req.params.sessionId, organization_id: req.organizationId },
          transaction: t
        });
        if (!session) throw new NotFoundError('Learning Session');
        await session.destroy({ transaction: t });
      });
      return res.status(200).json({ success: true, message: 'Session deleted' });
    } catch (err) {
      next(err);
    }
  }

  static async getSessionAttendance(req, res, next) {
    try {
      const data = await withTenantContext(req.organizationId, async (t) => {
        const session = await LearningSession.findOne({
          where: { id: req.params.sessionId, organization_id: req.organizationId },
          include: [{ model: Course, as: 'course', attributes: ['id', 'title'] }],
          transaction: t
        });
        if (!session) throw new NotFoundError('Learning Session');

        const canManageAttendance = Boolean(
          req.membership?.is_org_admin ||
            hasInstructorRole(req.roles || []) ||
            req.effectivePermissions?.['courses:edit'] ||
            req.effectivePermissions?.['courses:manage']
        );

        const enrWhere = {
          organization_id: req.organizationId,
          course_id: session.course_id,
          status: { [Op.in]: ['active', 'completed'] }
        };
        if (session.offering_id) enrWhere.offering_id = session.offering_id;
        if (!canManageAttendance) enrWhere.membership_id = req.membership.id;

        const enrollments = await Enrollment.findAll({
          where: enrWhere,
          include: [
            {
              model: OrganizationMembership,
              as: 'membership',
              include: [{ model: User, as: 'user', attributes: ['full_name', 'email'] }]
            }
          ],
          transaction: t
        });

        const existingAttendance = await Attendance.findAll({
          where: { organization_id: req.organizationId, session_id: session.id },
          transaction: t
        });
        const attMap = new Map(existingAttendance.map((a) => [a.membership_id, a]));

        const roster = enrollments.map((e) => {
          const att = attMap.get(e.membership_id);
          return {
            membership_id: e.membership_id,
            learner_name: e.membership?.user?.full_name || 'Learner',
            learner_email: e.membership?.user?.email || '',
            status: att?.status || 'unmarked',
            check_in_at: att?.check_in_at || null,
            notes: att?.notes || ''
          };
        });

        return { session, roster };
      });

      return res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  }

  static async recordAttendance(req, res, next) {
    try {
      const records = Array.isArray(req.body.records)
        ? req.body.records
        : req.body.membershipId
        ? [{ membershipId: req.body.membershipId, status: req.body.status, notes: req.body.notes }]
        : [];
      if (records.length === 0) {
        throw new BadRequestError('Provide attendance records to save');
      }

      const saved = await withTenantContext(req.organizationId, async (t) => {
        const session = await LearningSession.findOne({
          where: { id: req.params.sessionId, organization_id: req.organizationId },
          transaction: t
        });
        if (!session) throw new NotFoundError('Learning Session');

        const results = [];
        for (const r of records) {
          if (!r.status || r.status === 'unmarked') continue;
          const existing = await Attendance.findOne({
            where: {
              organization_id: req.organizationId,
              session_id: session.id,
              membership_id: r.membershipId
            },
            transaction: t
          });
          const checkInAt = r.status === 'present' || r.status === 'late' ? new Date() : null;
          if (existing) {
            await existing.update(
              {
                status: r.status,
                notes: r.notes || null,
                check_in_at: existing.check_in_at || checkInAt,
                recorded_by_membership_id: req.membership.id
              },
              { transaction: t }
            );
            results.push(existing);
          } else {
            const created = await Attendance.create(
              {
                organization_id: req.organizationId,
                session_id: session.id,
                membership_id: r.membershipId,
                status: r.status,
                notes: r.notes || null,
                check_in_at: checkInAt,
                recorded_by_membership_id: req.membership.id
              },
              { transaction: t }
            );
            results.push(created);
          }
        }
        return results;
      });

      await auditFromReq(req, 'attendance.recorded', 'learning_session', req.params.sessionId, { count: saved.length });
      return res.status(200).json({ success: true, data: saved });
    } catch (err) {
      next(err);
    }
  }
}
