import { Op, Sequelize } from 'sequelize';
import {
  Course,
  Module,
  Lesson,
  Category,
  ContentAsset,
  LearningPath,
  Assessment,
  Rubric,
  Question,
  Certificate,
  CertificateTemplate,
  CourseOffering,
  LearningSession,
  OrganizationMembership,
  User,
  Department,
  Location,
  Team,
  Group,
  OrgUnit,
  Role,
  Policy,
  EvidenceRecord,
  ForumThread,
  Survey,
  Organization,
  SubscriptionPlan,
  PlatformAnnouncement,
  withTenantContext,
  withPlatformContext
} from '../models/index.js';
import { hasInstructorRole } from '../middleware/rbac.js';
import { ForbiddenError } from '../utils/errors.js';

function escapeLike(value) {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

function cleanName(name) {
  const cleaned = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || String(name || '').trim() || 'User';
}

function hasPerm(req, moduleName, action = 'view') {
  if (req.membership?.is_org_admin) return true;
  return Boolean(
    req.effectivePermissions?.[`${moduleName}:${action}`] ||
      req.effectivePermissions?.[`${moduleName}:manage`]
  );
}

function hasEnt(req, entitlementKey) {
  const val = req.entitlements?.modules?.[entitlementKey];
  return val === undefined ? true : Boolean(val);
}

function stripTags(str, maxLen = 110) {
  const clean = String(str || '')
    .replace(/[#*_`>\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export class SearchController {
  static async searchTenant(req, res, next) {
    try {
      const rawQ = String(req.query.q || '').trim();
      const limit = Math.min(Math.max(Number(req.query.limit) || 6, 1), 25);

      if (!rawQ) {
        return res.status(200).json({ query: '', total: 0, groups: [] });
      }

      const pattern = `%${escapeLike(rawQ)}%`;
      const orgId = req.organizationId;
      const isInstructor = hasInstructorRole(req.roles || []);

      const canCourses = hasPerm(req, 'courses', 'view');
      const canEditCourses = hasPerm(req, 'courses', 'edit');
      const canPaths = hasPerm(req, 'learning_paths', 'view');
      const canAssessments = hasPerm(req, 'assessments', 'view');
      const canEditAssessments = hasPerm(req, 'assessments', 'create') || hasPerm(req, 'assessments', 'edit');
      const canCerts = hasPerm(req, 'certificates', 'view') && hasEnt(req, 'certificates');
      const canCertTemplates = canCerts && (hasPerm(req, 'certificates', 'create') || hasPerm(req, 'certificates', 'manage'));
      const canEnrollments = hasPerm(req, 'enrollments', 'view');
      const canUsers = hasPerm(req, 'users', 'view') || isInstructor;
      const canDepts = hasPerm(req, 'departments', 'view') || isInstructor;
      const canRoles = hasPerm(req, 'roles', 'view');
      const canCompliance = hasPerm(req, 'compliance', 'view') && hasEnt(req, 'compliance');

      const groups = await withTenantContext(orgId, async (t) => {
        const tasks = [];

        if (canCourses) {
          tasks.push(
            Course.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  { code: { [Op.iLike]: pattern } },
                  { short_code: { [Op.iLike]: pattern } },
                  { summary: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'title', 'code', 'short_code', 'status', 'delivery_mode', 'summary'],
              order: [['updated_at', 'DESC']],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'courses',
              label: 'Courses',
              items: rows.map((c) => ({
                id: c.id,
                type: 'course',
                title: c.title,
                subtitle: [c.code, c.delivery_mode?.replace('_', ' '), stripTags(c.summary, 65)].filter(Boolean).join(' · '),
                badge: c.status,
                url: c.short_code ? `/c/${c.short_code}` : `/courses/${c.id}`
              }))
            }))
          );

          tasks.push(
            Module.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } }
                ]
              },
              include: [{ model: Course, as: 'course', attributes: ['id', 'title', 'short_code'], required: false }],
              attributes: ['id', 'course_id', 'title', 'description'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'modules',
              label: 'Modules',
              items: rows.map((m) => ({
                id: m.id,
                type: 'module',
                title: m.title,
                subtitle: m.course?.title ? `Course: ${m.course.title}` : 'Course Module',
                url: m.course?.short_code ? `/c/${m.course.short_code}` : `/courses/${m.course_id}`
              }))
            }))
          );

          tasks.push(
            Lesson.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  Sequelize.where(Sequelize.cast(Sequelize.col('Lesson.content_type'), 'text'), { [Op.iLike]: pattern }),
                  { body_markdown: { [Op.iLike]: pattern } },
                  { transcript: { [Op.iLike]: pattern } }
                ]
              },
              include: [
                {
                  model: Module,
                  as: 'module',
                  attributes: ['id', 'title'],
                  required: false,
                  include: [{ model: Course, as: 'course', attributes: ['id', 'title'], required: false }]
                }
              ],
              attributes: ['id', 'course_id', 'title', 'content_type'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'lessons',
              label: 'Lessons',
              items: rows.map((l) => ({
                id: l.id,
                type: 'lesson',
                title: l.title,
                subtitle: [l.module?.course?.title || 'Course', l.content_type?.toUpperCase()].filter(Boolean).join(' · '),
                url: `/courses/${l.course_id}?lessonId=${l.id}`
              }))
            }))
          );

          tasks.push(
            ContentAsset.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { file_name: { [Op.iLike]: pattern } },
                  { mime_type: { [Op.iLike]: pattern } },
                  { asset_kind: { [Op.iLike]: pattern } },
                  Sequelize.where(Sequelize.cast(Sequelize.col('metadata'), 'text'), {
                    [Op.iLike]: pattern
                  })
                ]
              },
              attributes: ['id', 'file_name', 'mime_type', 'asset_kind', 'size_bytes', 'metadata'],
              order: [['created_at', 'DESC']],
              limit: limit * 2,
              transaction: t
            }).then((rows) => {
              const images = [];
              const files = [];
              for (const a of rows) {
                const isImg = String(a.mime_type || '').startsWith('image/') || a.asset_kind === 'image';
                const shortUrl = a.metadata?.shortUrl || null;
                const altText = a.metadata?.altText ? ` · ${stripTags(a.metadata.altText, 50)}` : '';
                const sizeKb = Number(a.size_bytes) > 0 ? `${Math.max(1, Math.round(Number(a.size_bytes) / 1024))} KB` : '';
                const entry = {
                  id: a.id,
                  type: isImg ? 'image' : 'file',
                  title: a.file_name,
                  subtitle: `${a.mime_type || a.asset_kind}${sizeKb ? ` · ${sizeKb}` : ''}${altText}`,
                  previewUrl: isImg ? shortUrl : null,
                  openUrl: shortUrl,
                  url: canEditCourses ? '/resources' : shortUrl,
                  external: !canEditCourses && Boolean(shortUrl)
                };
                if (isImg) images.push(entry);
                else files.push(entry);
              }
              return [
                { key: 'images', label: 'Images', items: images.slice(0, limit) },
                { key: 'files', label: 'Files & Media', items: files.slice(0, limit) }
              ];
            })
          );

          tasks.push(
            Category.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { name: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'name', 'description'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'categories',
              label: 'Course Categories',
              items: rows.map((cat) => ({
                id: cat.id,
                type: 'category',
                title: cat.name,
                subtitle: stripTags(cat.description, 70) || 'Course Category',
                url: '/courses'
              }))
            }))
          );
        }

        if (canPaths) {
          tasks.push(
            LearningPath.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'title', 'status', 'estimated_hours', 'description'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'learning_paths',
              label: 'Learning Paths',
              items: rows.map((lp) => ({
                id: lp.id,
                type: 'learning_path',
                title: lp.title,
                subtitle: `${lp.estimated_hours || 0}h${lp.description ? ` · ${stripTags(lp.description, 60)}` : ''}`,
                badge: lp.status,
                url: '/learning-paths'
              }))
            }))
          );
        }

        if (canAssessments) {
          tasks.push(
            Assessment.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } },
                  { assessment_type: { [Op.iLike]: pattern } }
                ]
              },
              include: [{ model: Course, as: 'course', attributes: ['id', 'title'], required: false }],
              attributes: ['id', 'title', 'assessment_type', 'passing_score_percent', 'is_published'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'assessments',
              label: 'Assessments',
              items: rows.map((a) => ({
                id: a.id,
                type: 'assessment',
                title: a.title,
                subtitle: `${a.course?.title || 'Course'} · ${a.assessment_type} · Pass ${a.passing_score_percent}%`,
                badge: a.is_published ? 'published' : 'draft',
                url: '/assessments'
              }))
            }))
          );
        }

        if (canEditAssessments) {
          tasks.push(
            Rubric.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'title', 'description'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'rubrics',
              label: 'Grading Rubrics',
              items: rows.map((r) => ({
                id: r.id,
                type: 'rubric',
                title: r.title,
                subtitle: stripTags(r.description, 70) || 'Grading Rubric',
                url: '/assessments'
              }))
            }))
          );

          tasks.push(
            Question.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { prompt: { [Op.iLike]: pattern } },
                  { explanation: { [Op.iLike]: pattern } },
                  Sequelize.where(Sequelize.cast(Sequelize.col('Question.question_type'), 'text'), { [Op.iLike]: pattern })
                ]
              },
              include: [{ model: Assessment, as: 'assessment', attributes: ['id', 'title'], required: false }],
              attributes: ['id', 'prompt', 'question_type', 'points', 'is_bank_item'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'questions',
              label: 'Question Bank & Questions',
              items: rows.map((qItem) => ({
                id: qItem.id,
                type: 'question',
                title: stripTags(qItem.prompt, 80),
                subtitle: `${qItem.assessment?.title ? `Assessment: ${qItem.assessment.title}` : 'Question Bank'} · ${qItem.question_type} · ${qItem.points} pts`,
                url: '/assessments'
              }))
            }))
          );
        }

        if (canCerts) {
          const certScopeSelf = !req.membership?.is_org_admin && req.effectivePermissions?.['certificates:view']?.scope === 'self';
          tasks.push(
            Certificate.findAll({
              where: {
                organization_id: orgId,
                ...(certScopeSelf ? { membership_id: req.membership.id } : {}),
                [Op.or]: [
                  { certificate_number: { [Op.iLike]: pattern } },
                  { verification_code: { [Op.iLike]: pattern } },
                  { recipient_name: { [Op.iLike]: pattern } },
                  { course_title: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'certificate_number', 'verification_code', 'recipient_name', 'course_title', 'expires_at', 'revoked_at'],
              order: [['issued_at', 'DESC']],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'certificates',
              label: 'Certificates',
              items: rows.map((c) => {
                const isExp = Boolean(!c.revoked_at && c.expires_at && new Date(c.expires_at).getTime() < Date.now());
                const st = c.revoked_at ? 'revoked' : isExp ? 'expired' : 'valid';
                return {
                  id: c.id,
                  type: 'certificate',
                  title: `${c.certificate_number} — ${cleanName(c.recipient_name)}`,
                  subtitle: c.course_title,
                  badge: st,
                  url: '/certificates',
                  verifyUrl: !c.revoked_at ? `/verify/${c.verification_code}` : null
                };
              })
            }))
          );
        }

        if (canCertTemplates) {
          tasks.push(
            CertificateTemplate.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { name: { [Op.iLike]: pattern } },
                  { title_text: { [Op.iLike]: pattern } },
                  { signature_name: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'name', 'title_text', 'validity_days', 'is_default'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'certificate_templates',
              label: 'Certificate Templates',
              items: rows.map((tpl) => ({
                id: tpl.id,
                type: 'certificate_template',
                title: tpl.name,
                subtitle: `${tpl.title_text} · ${tpl.validity_days ? `${tpl.validity_days}d` : 'Non-expiring'}`,
                badge: tpl.is_default ? 'default' : undefined,
                url: '/certificates'
              }))
            }))
          );
        }

        if (canEnrollments) {
          tasks.push(
            CourseOffering.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { cohort_name: { [Op.iLike]: pattern } },
                  Sequelize.where(Sequelize.cast(Sequelize.col('CourseOffering.delivery_mode'), 'text'), { [Op.iLike]: pattern })
                ]
              },
              include: [{ model: Course, as: 'course', attributes: ['id', 'title'], required: false }],
              attributes: ['id', 'cohort_name', 'delivery_mode', 'is_active'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'cohorts',
              label: 'Cohorts & Batches',
              items: rows.map((o) => ({
                id: o.id,
                type: 'cohort',
                title: o.cohort_name,
                subtitle: `${o.course?.title || 'Course'} · ${o.delivery_mode?.replace('_', ' ')}`,
                badge: o.is_active ? 'active' : 'closed',
                url: '/enrollments'
              }))
            }))
          );

          tasks.push(
            LearningSession.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } },
                  { location_name: { [Op.iLike]: pattern } },
                  { session_type: { [Op.iLike]: pattern } }
                ]
              },
              include: [{ model: Course, as: 'course', attributes: ['id', 'title'], required: false }],
              attributes: ['id', 'title', 'session_type', 'location_name', 'status'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'sessions',
              label: 'Live Sessions',
              items: rows.map((s) => ({
                id: s.id,
                type: 'session',
                title: s.title,
                subtitle: [s.course?.title, s.session_type?.replace('_', ' '), s.location_name].filter(Boolean).join(' · '),
                badge: s.status,
                url: '/enrollments'
              }))
            }))
          );
        }

        if (canUsers) {
          tasks.push(
            OrganizationMembership.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { employee_code: { [Op.iLike]: pattern } },
                  { job_title: { [Op.iLike]: pattern } },
                  { '$user.full_name$': { [Op.iLike]: pattern } },
                  { '$user.email$': { [Op.iLike]: pattern } }
                ]
              },
              include: [
                { model: User, as: 'user', attributes: ['id', 'full_name', 'email'], required: true },
                { model: Department, as: 'department', attributes: ['name'], required: false }
              ],
              attributes: ['id', 'employee_code', 'job_title', 'status'],
              subQuery: false,
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'users',
              label: 'Users & Learners',
              items: rows.map((m) => ({
                id: m.id,
                type: 'user',
                title: m.user?.full_name || 'User',
                subtitle: [m.user?.email, m.job_title, m.department?.name, m.employee_code].filter(Boolean).join(' · '),
                badge: m.status,
                url: hasPerm(req, 'users', 'view') ? '/users' : '/enrollments'
              }))
            }))
          );
        }

        if (canDepts) {
          const deptTargetUrl = hasPerm(req, 'departments', 'view') ? '/org-structure' : '/enrollments';
          tasks.push(
            Promise.all([
              Department.findAll({
                where: {
                  organization_id: orgId,
                  [Op.or]: [
                    { name: { [Op.iLike]: pattern } },
                    { code: { [Op.iLike]: pattern } },
                    { description: { [Op.iLike]: pattern } }
                  ]
                },
                attributes: ['id', 'name', 'code', 'description'],
                limit,
                transaction: t
              }),
              Location.findAll({
                where: {
                  organization_id: orgId,
                  [Op.or]: [
                    { name: { [Op.iLike]: pattern } },
                    { code: { [Op.iLike]: pattern } },
                    { city: { [Op.iLike]: pattern } },
                    { country: { [Op.iLike]: pattern } }
                  ]
                },
                attributes: ['id', 'name', 'code', 'city', 'country'],
                limit,
                transaction: t
              }),
              Team.findAll({
                where: {
                  organization_id: orgId,
                  [Op.or]: [
                    { name: { [Op.iLike]: pattern } },
                    { description: { [Op.iLike]: pattern } }
                  ]
                },
                attributes: ['id', 'name', 'description'],
                limit,
                transaction: t
              }),
              Group.findAll({
                where: {
                  organization_id: orgId,
                  [Op.or]: [
                    { name: { [Op.iLike]: pattern } },
                    { description: { [Op.iLike]: pattern } }
                  ]
                },
                attributes: ['id', 'name', 'group_type', 'description'],
                limit,
                transaction: t
              }),
              OrgUnit.findAll({
                where: {
                  organization_id: orgId,
                  [Op.or]: [
                    { name: { [Op.iLike]: pattern } },
                    { code: { [Op.iLike]: pattern } },
                    { unit_type: { [Op.iLike]: pattern } }
                  ]
                },
                attributes: ['id', 'name', 'code', 'unit_type'],
                limit,
                transaction: t
              })
            ]).then(([depts, locs, teams, groupsRows, units]) => ({
              key: 'departments',
              label: 'Departments & Org Structure',
              items: [
                ...depts.map((d) => ({
                  id: `dept-${d.id}`,
                  type: 'department',
                  title: d.name,
                  subtitle: ['Department', d.code, stripTags(d.description, 50)].filter(Boolean).join(' · '),
                  url: deptTargetUrl
                })),
                ...locs.map((l) => ({
                  id: `loc-${l.id}`,
                  type: 'location',
                  title: l.name,
                  subtitle: ['Location', l.code, l.city, l.country].filter(Boolean).join(' · '),
                  url: deptTargetUrl
                })),
                ...teams.map((tm) => ({
                  id: `team-${tm.id}`,
                  type: 'team',
                  title: tm.name,
                  subtitle: ['Team', stripTags(tm.description, 50)].filter(Boolean).join(' · '),
                  url: deptTargetUrl
                })),
                ...groupsRows.map((g) => ({
                  id: `group-${g.id}`,
                  type: 'group',
                  title: g.name,
                  subtitle: ['Group', g.group_type, stripTags(g.description, 45)].filter(Boolean).join(' · '),
                  url: deptTargetUrl
                })),
                ...units.map((u) => ({
                  id: `unit-${u.id}`,
                  type: 'org_unit',
                  title: u.name,
                  subtitle: ['Org Unit', u.unit_type, u.code].filter(Boolean).join(' · '),
                  url: deptTargetUrl
                }))
              ].slice(0, limit * 2)
            }))
          );
        }

        if (canRoles) {
          tasks.push(
            Role.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { name: { [Op.iLike]: pattern } },
                  { slug: { [Op.iLike]: pattern } },
                  { description: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'name', 'slug', 'description'],
              limit,
              transaction: t
            }).then((rows) => ({
              key: 'roles',
              label: 'Roles & Permissions',
              items: rows.map((r) => ({
                id: r.id,
                type: 'role',
                title: r.name,
                subtitle: [r.slug, stripTags(r.description, 60)].filter(Boolean).join(' · '),
                url: '/roles'
              }))
            }))
          );
        }

        if (canCompliance) {
          tasks.push(
            Promise.all([
              Policy.findAll({
                where: {
                  organization_id: orgId,
                  [Op.or]: [
                    { title: { [Op.iLike]: pattern } },
                    { version: { [Op.iLike]: pattern } },
                    { content: { [Op.iLike]: pattern } }
                  ]
                },
                attributes: ['id', 'title', 'version', 'is_mandatory'],
                limit,
                transaction: t
              }),
              EvidenceRecord.findAll({
                where: {
                  organization_id: orgId,
                  [Op.or]: [
                    { title: { [Op.iLike]: pattern } },
                    { description: { [Op.iLike]: pattern } }
                  ]
                },
                attributes: ['id', 'title', 'status'],
                limit,
                transaction: t
              })
            ]).then(([policies, evidence]) => ({
              key: 'compliance',
              label: 'Compliance & Policies',
              items: [
                ...policies.map((p) => ({
                  id: `pol-${p.id}`,
                  type: 'policy',
                  title: `${p.title} (v${p.version})`,
                  subtitle: p.is_mandatory ? 'Mandatory Policy' : 'Compliance Policy',
                  url: '/compliance'
                })),
                ...evidence.map((ev) => ({
                  id: `ev-${ev.id}`,
                  type: 'evidence',
                  title: ev.title,
                  subtitle: 'Compliance Evidence Record',
                  badge: ev.status,
                  url: '/compliance'
                }))
              ]
            }))
          );
        }

        // Forums & Surveys available across the workspace
        tasks.push(
          Promise.all([
            ForumThread.findAll({
              where: {
                organization_id: orgId,
                [Op.or]: [
                  { title: { [Op.iLike]: pattern } },
                  { body: { [Op.iLike]: pattern } }
                ]
              },
              attributes: ['id', 'title', 'body'],
              order: [['updated_at', 'DESC']],
              limit,
              transaction: t
            }),
            Survey.findAll({
              where: {
                organization_id: orgId,
                title: { [Op.iLike]: pattern }
              },
              attributes: ['id', 'title', 'is_active'],
              limit,
              transaction: t
            })
          ]).then(([threads, surveys]) => ({
            key: 'engagement',
            label: 'Forums & Surveys',
            items: [
              ...threads.map((th) => ({
                id: `thread-${th.id}`,
                type: 'forum',
                title: th.title,
                subtitle: stripTags(th.body, 75) || 'Forum Discussion',
                url: '/engagement'
              })),
              ...surveys.map((sv) => ({
                id: `survey-${sv.id}`,
                type: 'survey',
                title: sv.title,
                subtitle: 'Feedback Survey',
                badge: sv.is_active ? 'active' : 'closed',
                url: '/engagement'
              }))
            ]
          }))
        );

        const rawGroups = await Promise.all(tasks);
        const flatGroups = rawGroups.flat().filter((g) => g && g.items && g.items.length > 0);
        return flatGroups;
      });

      const total = groups.reduce((acc, g) => acc + g.items.length, 0);
      return res.status(200).json({ query: rawQ, total, groups });
    } catch (err) {
      next(err);
    }
  }

  static async searchPlatform(req, res, next) {
    try {
      if (!req.user?.is_platform_admin) {
        throw new ForbiddenError('Platform Super Admin access required');
      }
      const rawQ = String(req.query.q || '').trim();
      const limit = Math.min(Math.max(Number(req.query.limit) || 6, 1), 25);
      if (!rawQ) {
        return res.status(200).json({ query: '', total: 0, groups: [] });
      }

      const pattern = `%${escapeLike(rawQ)}%`;
      const groups = await withPlatformContext(async (t) => {
        const [orgs, plans, users, anns] = await Promise.all([
          Organization.findAll({
            where: {
              [Op.or]: [
                { name: { [Op.iLike]: pattern } },
                { slug: { [Op.iLike]: pattern } },
                { industry: { [Op.iLike]: pattern } },
                { contact_email: { [Op.iLike]: pattern } }
              ]
            },
            attributes: ['id', 'name', 'slug', 'industry', 'status'],
            limit,
            transaction: t
          }),
          SubscriptionPlan.findAll({
            where: {
              [Op.or]: [
                { name: { [Op.iLike]: pattern } },
                { code: { [Op.iLike]: pattern } },
                { description: { [Op.iLike]: pattern } }
              ]
            },
            attributes: ['id', 'name', 'code', 'description'],
            limit,
            transaction: t
          }),
          User.findAll({
            where: {
              [Op.or]: [
                { full_name: { [Op.iLike]: pattern } },
                { email: { [Op.iLike]: pattern } }
              ]
            },
            attributes: ['id', 'full_name', 'email', 'is_platform_admin', 'is_active'],
            limit,
            transaction: t
          }),
          PlatformAnnouncement.findAll({
            where: {
              [Op.or]: [
                { title: { [Op.iLike]: pattern } },
                { body: { [Op.iLike]: pattern } }
              ]
            },
            attributes: ['id', 'title', 'body', 'severity'],
            limit,
            transaction: t
          })
        ]);

        return [
          {
            key: 'tenants',
            label: 'Tenants & Organizations',
            items: orgs.map((o) => ({
              id: o.id,
              type: 'tenant',
              title: o.name,
              subtitle: [o.slug, o.industry].filter(Boolean).join(' · '),
              badge: o.status,
              url: '/platform/tenants'
            }))
          },
          {
            key: 'plans',
            label: 'Subscription Plans',
            items: plans.map((p) => ({
              id: p.id,
              type: 'plan',
              title: p.name,
              subtitle: [p.code, stripTags(p.description, 60)].filter(Boolean).join(' · '),
              url: '/platform/plans'
            }))
          },
          {
            key: 'users',
            label: 'Platform Users',
            items: users.map((u) => ({
              id: u.id,
              type: 'user',
              title: u.full_name,
              subtitle: u.email,
              badge: u.is_platform_admin ? 'super admin' : (u.is_active ? 'active' : 'inactive'),
              url: '/platform/tenants'
            }))
          },
          {
            key: 'announcements',
            label: 'Platform Announcements',
            items: anns.map((a) => ({
              id: a.id,
              type: 'announcement',
              title: a.title,
              subtitle: stripTags(a.body, 70),
              badge: a.severity,
              url: '/platform/settings'
            }))
          }
        ].filter((g) => g.items.length > 0);
      });

      const total = groups.reduce((acc, g) => acc + g.items.length, 0);
      return res.status(200).json({ query: rawQ, total, groups });
    } catch (err) {
      next(err);
    }
  }
}
