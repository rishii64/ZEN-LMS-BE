import { sequelize, withTenantContext, withPlatformContext, testConnection } from '../db/sequelize.js';

import {
  SubscriptionPlan,
  PlanFeature,
  Organization,
  OrganizationSetting,
  OrganizationDomain,
  OrganizationModule,
  OrganizationSubscription,
  SubscriptionInvoice,
  PaymentTransaction,
  SubscriptionEvent
} from './TenancyModels.js';

import {
  User,
  OrganizationMembership,
  Permission,
  Role,
  RolePermission,
  MembershipRole,
  UserInvitation,
  Session
} from './IdentityModels.js';

import {
  OrgUnit,
  Location,
  Department,
  Team,
  Group,
  GroupMembership
} from './OrgStructureModels.js';

import {
  Category,
  Tag,
  ContentAsset,
  Course,
  CourseTag,
  CourseVersion,
  Module,
  Lesson
} from './CourseModels.js';

import {
  LearningPath,
  LearningPathItem,
  CourseOffering,
  Enrollment,
  LearningSession,
  Attendance
} from './DeliveryModels.js';

import {
  Rubric,
  Assessment,
  Question,
  QuestionOption,
  AssessmentAttempt,
  Answer,
  Grade
} from './AssessmentModels.js';

import {
  LearningProgress,
  LearningEvent,
  CompletionRecord,
  Competency,
  CertificateTemplate,
  Certificate,
  DigitalBadge,
  BadgeAward
} from './TrackingModels.js';

import {
  CustomFieldDefinition,
  CustomFieldValue,
  WorkflowDefinition,
  WorkflowInstance,
  FeatureFlag,
  Policy,
  PolicyAcknowledgement,
  EvidenceRecord,
  ForumThread,
  ForumPost,
  Survey,
  SurveyResponse,
  GamificationPoint,
  SavedReport,
  ScheduledReport,
  Notification,
  PlatformAnnouncement,
  PlatformSetting,
  AuditLog,
  IntegrationConnection,
  WebhookDelivery,
  BackgroundJobRecord,
  ShortLink,
  TenantAnnouncement
} from './EngagementOpsModels.js';

// --- Associations ---

// Tenancy & Subscriptions
Organization.belongsTo(Organization, { foreignKey: 'parent_organization_id', as: 'parentOrganization' });
Organization.hasMany(Organization, { foreignKey: 'parent_organization_id', as: 'subsidiaries' });

Organization.hasOne(OrganizationSetting, { foreignKey: 'organization_id', as: 'settings' });
OrganizationSetting.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

Organization.hasMany(OrganizationDomain, { foreignKey: 'organization_id', as: 'domains' });
OrganizationDomain.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

Organization.hasMany(OrganizationModule, { foreignKey: 'organization_id', as: 'modules' });
OrganizationModule.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

SubscriptionPlan.hasMany(PlanFeature, { foreignKey: 'plan_id', as: 'features' });
PlanFeature.belongsTo(SubscriptionPlan, { foreignKey: 'plan_id', as: 'plan' });

Organization.hasMany(OrganizationSubscription, { foreignKey: 'organization_id', as: 'subscriptions' });
OrganizationSubscription.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });
SubscriptionPlan.hasMany(OrganizationSubscription, { foreignKey: 'plan_id', as: 'subscriptions' });
OrganizationSubscription.belongsTo(SubscriptionPlan, { foreignKey: 'plan_id', as: 'plan' });

OrganizationSubscription.hasMany(SubscriptionInvoice, { foreignKey: 'subscription_id', as: 'invoices' });
SubscriptionInvoice.belongsTo(OrganizationSubscription, { foreignKey: 'subscription_id', as: 'subscription' });

// Identity & Memberships
User.hasMany(OrganizationMembership, { foreignKey: 'user_id', as: 'memberships' });
OrganizationMembership.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

Organization.hasMany(OrganizationMembership, { foreignKey: 'organization_id', as: 'memberships' });
OrganizationMembership.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

User.hasMany(Session, { foreignKey: 'user_id', as: 'sessions' });
Session.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

Organization.hasMany(Role, { foreignKey: 'organization_id', as: 'roles' });
Role.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

Role.hasMany(RolePermission, { foreignKey: 'role_id', as: 'rolePermissions' });
RolePermission.belongsTo(Role, { foreignKey: 'role_id', as: 'role' });
RolePermission.belongsTo(Permission, { foreignKey: 'permission_id', as: 'permission' });

OrganizationMembership.hasMany(MembershipRole, { foreignKey: 'membership_id', as: 'membershipRoles' });
MembershipRole.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });
MembershipRole.belongsTo(Role, { foreignKey: 'role_id', as: 'role' });

Organization.hasMany(UserInvitation, { foreignKey: 'organization_id', as: 'invitations' });
UserInvitation.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

// Org Structure
Organization.hasMany(Department, { foreignKey: 'organization_id', as: 'departments' });
Department.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

Department.hasMany(Team, { foreignKey: 'department_id', as: 'teams' });
Team.belongsTo(Department, { foreignKey: 'department_id', as: 'department' });

OrganizationMembership.belongsTo(Department, { foreignKey: 'primary_department_id', as: 'department' });
Department.hasMany(OrganizationMembership, { foreignKey: 'primary_department_id', as: 'members' });
OrganizationMembership.belongsTo(Location, { foreignKey: 'primary_location_id', as: 'location' });
Location.hasMany(OrganizationMembership, { foreignKey: 'primary_location_id', as: 'members' });
OrganizationMembership.belongsTo(OrganizationMembership, { foreignKey: 'manager_membership_id', as: 'manager' });

// Courses & Content
Organization.hasMany(Course, { foreignKey: 'organization_id', as: 'courses' });
Course.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });
Course.belongsTo(Category, { foreignKey: 'category_id', as: 'category' });
Course.belongsTo(ContentAsset, { foreignKey: 'thumbnail_asset_id', as: 'thumbnailAsset' });

Course.hasMany(CourseVersion, { foreignKey: 'course_id', as: 'versions' });
CourseVersion.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });

Course.hasMany(Module, { foreignKey: 'course_id', as: 'modules' });
Module.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });

Module.hasMany(Lesson, { foreignKey: 'module_id', as: 'lessons' });
Lesson.belongsTo(Module, { foreignKey: 'module_id', as: 'module' });
Lesson.belongsTo(ContentAsset, { foreignKey: 'asset_id', as: 'mediaAsset' });
Lesson.belongsTo(ContentAsset, { foreignKey: 'caption_asset_id', as: 'captionAsset' });

// Delivery & Enrollments
Course.hasMany(Enrollment, { foreignKey: 'course_id', as: 'enrollments' });
Enrollment.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
Enrollment.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });
Enrollment.belongsTo(CourseOffering, { foreignKey: 'offering_id', as: 'offering' });

LearningPath.hasMany(LearningPathItem, { foreignKey: 'learning_path_id', as: 'items' });
LearningPathItem.belongsTo(LearningPath, { foreignKey: 'learning_path_id', as: 'learningPath' });
LearningPathItem.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });

Course.hasMany(CourseOffering, { foreignKey: 'course_id', as: 'offerings' });
CourseOffering.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
CourseOffering.hasMany(Enrollment, { foreignKey: 'offering_id', as: 'enrollments' });
CourseOffering.belongsTo(OrganizationMembership, { foreignKey: 'instructor_membership_id', as: 'instructor' });

Course.hasMany(LearningSession, { foreignKey: 'course_id', as: 'sessions' });
LearningSession.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
LearningSession.belongsTo(CourseOffering, { foreignKey: 'offering_id', as: 'offering' });
LearningSession.belongsTo(OrganizationMembership, { foreignKey: 'instructor_membership_id', as: 'instructor' });
LearningSession.hasMany(Attendance, { foreignKey: 'session_id', as: 'attendances' });
Attendance.belongsTo(LearningSession, { foreignKey: 'session_id', as: 'session' });
Attendance.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });

// Assessments
Course.hasMany(Assessment, { foreignKey: 'course_id', as: 'assessments' });
Assessment.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
Assessment.belongsTo(Module, { foreignKey: 'module_id', as: 'module' });
Assessment.belongsTo(Rubric, { foreignKey: 'rubric_id', as: 'rubric' });
Rubric.hasMany(Assessment, { foreignKey: 'rubric_id', as: 'assessments' });

Assessment.hasMany(Question, { foreignKey: 'assessment_id', as: 'questions' });
Question.belongsTo(Assessment, { foreignKey: 'assessment_id', as: 'assessment' });
Question.belongsTo(Category, { foreignKey: 'category_id', as: 'category' });

Question.hasMany(QuestionOption, { foreignKey: 'question_id', as: 'options' });
QuestionOption.belongsTo(Question, { foreignKey: 'question_id', as: 'question' });

Assessment.hasMany(AssessmentAttempt, { foreignKey: 'assessment_id', as: 'attempts' });
AssessmentAttempt.belongsTo(Assessment, { foreignKey: 'assessment_id', as: 'assessment' });
AssessmentAttempt.belongsTo(Enrollment, { foreignKey: 'enrollment_id', as: 'enrollment' });
AssessmentAttempt.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });

AssessmentAttempt.hasMany(Answer, { foreignKey: 'attempt_id', as: 'answers' });
Answer.belongsTo(AssessmentAttempt, { foreignKey: 'attempt_id', as: 'attempt' });
Answer.belongsTo(Question, { foreignKey: 'question_id', as: 'question' });
Answer.belongsTo(ContentAsset, { foreignKey: 'file_asset_id', as: 'fileAsset' });

AssessmentAttempt.hasOne(Grade, { foreignKey: 'attempt_id', as: 'grade' });
Grade.belongsTo(AssessmentAttempt, { foreignKey: 'attempt_id', as: 'attempt' });
Grade.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });
Grade.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });

// Tracking & Credentials
Enrollment.hasMany(LearningProgress, { foreignKey: 'enrollment_id', as: 'progress' });
LearningProgress.belongsTo(Enrollment, { foreignKey: 'enrollment_id', as: 'enrollment' });

Enrollment.hasOne(CompletionRecord, { foreignKey: 'enrollment_id', as: 'completion' });
CompletionRecord.belongsTo(Enrollment, { foreignKey: 'enrollment_id', as: 'enrollment' });

Course.hasMany(Certificate, { foreignKey: 'course_id', as: 'certificates' });
Certificate.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
Certificate.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });
Certificate.belongsTo(CertificateTemplate, { foreignKey: 'template_id', as: 'template' });
Certificate.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

// Ops & Engagement
Organization.hasMany(AuditLog, { foreignKey: 'organization_id', as: 'auditLogs' });
AuditLog.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

Organization.hasMany(Notification, { foreignKey: 'organization_id', as: 'notifications' });
Notification.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });

TenantAnnouncement.belongsTo(Organization, { foreignKey: 'organization_id', as: 'organization' });
TenantAnnouncement.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
TenantAnnouncement.belongsTo(OrganizationMembership, { foreignKey: 'author_membership_id', as: 'author' });

ForumThread.belongsTo(OrganizationMembership, { foreignKey: 'author_membership_id', as: 'author' });
ForumThread.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
ForumThread.hasMany(ForumPost, { foreignKey: 'thread_id', as: 'posts' });
ForumPost.belongsTo(ForumThread, { foreignKey: 'thread_id', as: 'thread' });
ForumPost.belongsTo(OrganizationMembership, { foreignKey: 'author_membership_id', as: 'author' });

Survey.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
Survey.hasMany(SurveyResponse, { foreignKey: 'survey_id', as: 'responses' });
SurveyResponse.belongsTo(Survey, { foreignKey: 'survey_id', as: 'survey' });
SurveyResponse.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });

Policy.hasMany(PolicyAcknowledgement, { foreignKey: 'policy_id', as: 'acknowledgements' });
PolicyAcknowledgement.belongsTo(Policy, { foreignKey: 'policy_id', as: 'policy' });
PolicyAcknowledgement.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });

EvidenceRecord.belongsTo(OrganizationMembership, { foreignKey: 'membership_id', as: 'membership' });
EvidenceRecord.belongsTo(OrganizationMembership, { foreignKey: 'verified_by_membership_id', as: 'verifier' });
EvidenceRecord.belongsTo(Course, { foreignKey: 'course_id', as: 'course' });
EvidenceRecord.belongsTo(ContentAsset, { foreignKey: 'asset_id', as: 'asset' });

SavedReport.hasMany(ScheduledReport, { foreignKey: 'saved_report_id', as: 'schedules' });
ScheduledReport.belongsTo(SavedReport, { foreignKey: 'saved_report_id', as: 'savedReport' });

export {
  sequelize,
  withTenantContext,
  withPlatformContext,
  testConnection,
  // Models
  SubscriptionPlan,
  PlanFeature,
  Organization,
  OrganizationSetting,
  OrganizationDomain,
  OrganizationModule,
  OrganizationSubscription,
  SubscriptionInvoice,
  PaymentTransaction,
  SubscriptionEvent,
  User,
  OrganizationMembership,
  Permission,
  Role,
  RolePermission,
  MembershipRole,
  UserInvitation,
  Session,
  OrgUnit,
  Location,
  Department,
  Team,
  Group,
  GroupMembership,
  Category,
  Tag,
  ContentAsset,
  Course,
  CourseTag,
  CourseVersion,
  Module,
  Lesson,
  LearningPath,
  LearningPathItem,
  CourseOffering,
  Enrollment,
  LearningSession,
  Attendance,
  Rubric,
  Assessment,
  Question,
  QuestionOption,
  AssessmentAttempt,
  Answer,
  Grade,
  LearningProgress,
  LearningEvent,
  CompletionRecord,
  Competency,
  CertificateTemplate,
  Certificate,
  DigitalBadge,
  BadgeAward,
  CustomFieldDefinition,
  CustomFieldValue,
  WorkflowDefinition,
  WorkflowInstance,
  FeatureFlag,
  Policy,
  PolicyAcknowledgement,
  EvidenceRecord,
  ForumThread,
  ForumPost,
  Survey,
  SurveyResponse,
  GamificationPoint,
  SavedReport,
  ScheduledReport,
  Notification,
  PlatformAnnouncement,
  PlatformSetting,
  AuditLog,
  IntegrationConnection,
  WebhookDelivery,
  BackgroundJobRecord,
  ShortLink,
  TenantAnnouncement
};
