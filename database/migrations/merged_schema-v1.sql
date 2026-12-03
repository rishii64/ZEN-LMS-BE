-- ============================================================================
-- FILE: 001_extensions_and_enums.sql
-- ============================================================================

-- 001_extensions_and_enums.sql
-- Core extensions, timestamp helper, and domain enums

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$ BEGIN
  CREATE TYPE organization_status AS ENUM ('pending_approval', 'active', 'suspended', 'inactive', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE subscription_status AS ENUM ('trial', 'active', 'past_due', 'expired', 'suspended', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE billing_cycle AS ENUM ('monthly', 'annual');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE membership_status AS ENUM ('invited', 'active', 'suspended', 'deactivated');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE permission_scope AS ENUM ('platform', 'organization', 'department', 'branch', 'course', 'group', 'self');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE course_status AS ENUM ('draft', 'in_review', 'approved', 'published', 'archived');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE delivery_mode AS ENUM ('self_paced', 'instructor_led', 'virtual_live', 'blended');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE enrollment_status AS ENUM ('pending_approval', 'waitlisted', 'active', 'completed', 'dropped', 'expired', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE question_type AS ENUM ('mcq_single', 'mcq_multi', 'true_false', 'short_answer', 'essay', 'matching', 'file_upload');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE attempt_status AS ENUM ('in_progress', 'submitted', 'grading', 'graded', 'resubmission_requested', 'timed_out');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE asset_scan_status AS ENUM ('pending', 'clean', 'infected', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- FILE: 002_tenancy_and_billing.sql
-- ============================================================================

-- 002_tenancy_and_billing.sql
-- Tenancy, Subscription Plans, Invoices, Payments, and Usage Tracking

CREATE TABLE IF NOT EXISTS subscription_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  description TEXT,
  tier_order INT NOT NULL DEFAULT 1,
  monthly_price_cents BIGINT NOT NULL DEFAULT 0,
  annual_price_cents BIGINT NOT NULL DEFAULT 0,
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  trial_days INT NOT NULL DEFAULT 14,
  grace_period_days INT NOT NULL DEFAULT 7,
  max_users INT NOT NULL DEFAULT 50,
  max_courses INT NOT NULL DEFAULT 25,
  max_storage_bytes BIGINT NOT NULL DEFAULT 5368709120, -- 5 GB
  max_custom_roles INT NOT NULL DEFAULT 10,
  is_public BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS plan_features (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id UUID NOT NULL REFERENCES subscription_plans(id) ON DELETE CASCADE,
  module_key VARCHAR(64) NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  limit_value BIGINT,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (plan_id, module_key)
);

CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug VARCHAR(100) NOT NULL UNIQUE,
  name VARCHAR(200) NOT NULL,
  legal_name VARCHAR(200),
  industry VARCHAR(100),
  organization_type VARCHAR(80) NOT NULL DEFAULT 'corporate', -- educational, corporate, government, nonprofit, training_institute, other
  contact_email CITEXT NOT NULL,
  contact_phone VARCHAR(40),
  country VARCHAR(80),
  status organization_status NOT NULL DEFAULT 'pending_approval',
  storage_used_bytes BIGINT NOT NULL DEFAULT 0,
  approved_at TIMESTAMPTZ,
  approved_by UUID,
  suspended_at TIMESTAMPTZ,
  suspension_reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS organization_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  logo_url TEXT,
  favicon_url TEXT,
  primary_color VARCHAR(20) NOT NULL DEFAULT '#2563eb',
  secondary_color VARCHAR(20) NOT NULL DEFAULT '#0f172a',
  default_language VARCHAR(20) NOT NULL DEFAULT 'en',
  timezone VARCHAR(80) NOT NULL DEFAULT 'UTC',
  date_format VARCHAR(40) NOT NULL DEFAULT 'YYYY-MM-DD',
  time_format VARCHAR(40) NOT NULL DEFAULT 'HH:mm',
  terminology JSONB NOT NULL DEFAULT '{"learner":"Learner","learners":"Learners","instructor":"Instructor","instructors":"Instructors","department":"Department","departments":"Departments","course":"Course","courses":"Courses","branch":"Branch","branches":"Branches"}'::jsonb,
  completion_policy JSONB NOT NULL DEFAULT '{"require_assessment_pass":false,"allow_self_enrollment":true,"auto_issue_certificate":true}'::jsonb,
  security_policy JSONB NOT NULL DEFAULT '{"require_mfa_privileged":false,"session_timeout_minutes":1440,"password_min_length":8}'::jsonb,
  dashboard_layout JSONB NOT NULL DEFAULT '{}'::jsonb,
  retention_policy JSONB NOT NULL DEFAULT '{"audit_days":365,"inactive_archive_days":730}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS organization_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  domain VARCHAR(255) NOT NULL UNIQUE,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verification_token VARCHAR(128),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS organization_modules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  module_key VARCHAR(64) NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  source VARCHAR(30) NOT NULL DEFAULT 'plan', -- plan | override
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, module_key),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS organization_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id UUID NOT NULL REFERENCES subscription_plans(id),
  status subscription_status NOT NULL DEFAULT 'trial',
  billing_cycle billing_cycle NOT NULL DEFAULT 'monthly',
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  unit_price_cents BIGINT NOT NULL DEFAULT 0,
  custom_max_users INT,
  custom_max_courses INT,
  custom_max_storage_bytes BIGINT,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  trial_ends_at TIMESTAMPTZ,
  current_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  current_period_end TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
  grace_ends_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  auto_renew BOOLEAN NOT NULL DEFAULT TRUE,
  provider VARCHAR(40) DEFAULT 'stripe',
  provider_customer_id VARCHAR(150),
  provider_subscription_id VARCHAR(150),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS subscription_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  subscription_id UUID NOT NULL,
  invoice_number VARCHAR(64) NOT NULL UNIQUE,
  amount_cents BIGINT NOT NULL,
  tax_cents BIGINT NOT NULL DEFAULT 0,
  total_cents BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  status VARCHAR(30) NOT NULL DEFAULT 'open', -- draft | open | paid | past_due | void
  due_date TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  line_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, subscription_id) REFERENCES organization_subscriptions(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS payment_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  invoice_id UUID,
  provider VARCHAR(40) NOT NULL, -- stripe | razorpay | manual
  provider_payment_id VARCHAR(180),
  provider_event_id VARCHAR(180),
  amount_cents BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  status VARCHAR(30) NOT NULL DEFAULT 'pending', -- pending | succeeded | failed | refunded
  raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  UNIQUE (provider, provider_event_id),
  FOREIGN KEY (organization_id, invoice_id) REFERENCES subscription_invoices(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS subscription_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  subscription_id UUID,
  event_type VARCHAR(80) NOT NULL,
  actor_user_id UUID,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (organization_id, subscription_id) REFERENCES organization_subscriptions(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS usage_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  metric_key VARCHAR(64) NOT NULL, -- active_users | total_users | storage_bytes | courses_count
  metric_value BIGINT NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TRIGGER trg_plans_updated BEFORE UPDATE ON subscription_plans FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_orgs_updated BEFORE UPDATE ON organizations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_org_settings_updated BEFORE UPDATE ON organization_settings FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_org_subs_updated BEFORE UPDATE ON organization_subscriptions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 003_identity_and_rbac.sql
-- ============================================================================

-- 003_identity_and_rbac.sql
-- Global Users, Tenant Memberships, Dynamic Scoped RBAC, Invitations, and Auth Sessions

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email CITEXT UNIQUE,
  phone VARCHAR(40) UNIQUE,
  password_hash TEXT NOT NULL,
  full_name VARCHAR(180) NOT NULL,
  avatar_url TEXT,
  is_platform_admin BOOLEAN NOT NULL DEFAULT FALSE,
  platform_role VARCHAR(64), -- super_admin | platform_support | platform_billing
  email_verified_at TIMESTAMPTZ,
  phone_verified_at TIMESTAMPTZ,
  email_verification_token VARCHAR(128),
  password_reset_token VARCHAR(128),
  password_reset_expires_at TIMESTAMPTZ,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_secret_encrypted TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS organization_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  employee_code VARCHAR(80),
  job_title VARCHAR(120),
  status membership_status NOT NULL DEFAULT 'active',
  is_org_admin BOOLEAN NOT NULL DEFAULT FALSE,
  primary_department_id UUID,
  primary_location_id UUID,
  manager_membership_id UUID,
  joined_at TIMESTAMPTZ DEFAULT NOW(),
  deactivated_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, user_id),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  module VARCHAR(64) NOT NULL,
  action VARCHAR(40) NOT NULL, -- view | create | edit | delete | approve | publish | export | manage
  description TEXT,
  is_platform_only BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (module, action)
);

CREATE TABLE IF NOT EXISTS roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE, -- NULL only for global role templates
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(120) NOT NULL,
  description TEXT,
  is_system_template BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  combination_rule VARCHAR(30) NOT NULL DEFAULT 'union_widest',
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS role_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  scope permission_scope NOT NULL DEFAULT 'organization',
  allow BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (role_id, permission_id, scope)
);

CREATE TABLE IF NOT EXISTS membership_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  membership_id UUID NOT NULL,
  role_id UUID NOT NULL,
  scope_entity_type VARCHAR(40), -- department | branch | course | group | null
  scope_entity_id UUID,
  assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, role_id) REFERENCES roles(organization_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_membership_role_scope
  ON membership_roles (organization_id, membership_id, role_id, COALESCE(scope_entity_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE IF NOT EXISTS user_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email CITEXT NOT NULL,
  full_name VARCHAR(180),
  token VARCHAR(128) NOT NULL UNIQUE,
  role_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  department_id UUID,
  is_org_admin BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(30) NOT NULL DEFAULT 'pending', -- pending | accepted | expired | revoked
  invited_by UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT,
  ip_address VARCHAR(64),
  mfa_verified BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_memberships_updated BEFORE UPDATE ON organization_memberships FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_roles_updated BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 004_org_structure.sql
-- ============================================================================

-- 004_org_structure.sql
-- Configurable Organizational Hierarchy: Units, Departments, Locations, Teams, Groups

CREATE TABLE IF NOT EXISTS org_units (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  parent_unit_id UUID,
  unit_type VARCHAR(50) NOT NULL, -- parent_org | subsidiary | campus | branch | division
  name VARCHAR(180) NOT NULL,
  code VARCHAR(64),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, parent_unit_id) REFERENCES org_units(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  org_unit_id UUID,
  name VARCHAR(180) NOT NULL,
  code VARCHAR(64),
  address TEXT,
  city VARCHAR(100),
  country VARCHAR(80),
  timezone VARCHAR(80),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, org_unit_id) REFERENCES org_units(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS departments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  parent_department_id UUID,
  org_unit_id UUID,
  location_id UUID,
  name VARCHAR(180) NOT NULL,
  code VARCHAR(64),
  description TEXT,
  head_membership_id UUID,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, parent_department_id) REFERENCES departments(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, org_unit_id) REFERENCES org_units(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, head_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL
);

ALTER TABLE organization_memberships
  ADD CONSTRAINT fk_membership_dept FOREIGN KEY (organization_id, primary_department_id) REFERENCES departments(organization_id, id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_membership_loc FOREIGN KEY (organization_id, primary_location_id) REFERENCES locations(organization_id, id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_membership_mgr FOREIGN KEY (organization_id, manager_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  department_id UUID,
  name VARCHAR(180) NOT NULL,
  description TEXT,
  lead_membership_id UUID,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, department_id) REFERENCES departments(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, lead_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  department_id UUID,
  team_id UUID,
  name VARCHAR(180) NOT NULL,
  group_type VARCHAR(40) NOT NULL DEFAULT 'cohort', -- cohort | learning_group | compliance_group | custom
  description TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, department_id) REFERENCES departments(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, team_id) REFERENCES teams(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS group_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  group_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  role_in_group VARCHAR(40) NOT NULL DEFAULT 'member', -- member | lead
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, group_id, membership_id),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, group_id) REFERENCES groups(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TRIGGER trg_org_units_updated BEFORE UPDATE ON org_units FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_locations_updated BEFORE UPDATE ON locations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_departments_updated BEFORE UPDATE ON departments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_teams_updated BEFORE UPDATE ON teams FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_groups_updated BEFORE UPDATE ON groups FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 005_courses_and_content.sql
-- ============================================================================

-- 005_courses_and_content.sql
-- Categories, Tags, Content Assets, Courses, Versions, Modules, Lessons

CREATE TABLE IF NOT EXISTS categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  parent_id UUID,
  name VARCHAR(150) NOT NULL,
  slug VARCHAR(150) NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, parent_id) REFERENCES categories(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(80) NOT NULL,
  slug VARCHAR(80) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS content_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  file_name VARCHAR(255) NOT NULL,
  storage_key TEXT NOT NULL,
  mime_type VARCHAR(150) NOT NULL,
  asset_kind VARCHAR(40) NOT NULL, -- pdf | document | presentation | image | audio | video | caption | attachment
  size_bytes BIGINT NOT NULL DEFAULT 0,
  checksum_sha256 VARCHAR(64),
  scan_status asset_scan_status NOT NULL DEFAULT 'clean',
  is_reusable BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS courses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  category_id UUID,
  code VARCHAR(64),
  title VARCHAR(250) NOT NULL,
  slug VARCHAR(250) NOT NULL,
  summary TEXT,
  description TEXT,
  thumbnail_asset_id UUID,
  delivery_mode delivery_mode NOT NULL DEFAULT 'self_paced',
  status course_status NOT NULL DEFAULT 'draft',
  language VARCHAR(20) NOT NULL DEFAULT 'en',
  estimated_minutes INT NOT NULL DEFAULT 60,
  is_template BOOLEAN NOT NULL DEFAULT FALSE,
  is_mandatory BOOLEAN NOT NULL DEFAULT FALSE,
  prerequisite_course_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  completion_policy JSONB NOT NULL DEFAULT '{"require_all_required_lessons":true,"require_assessment_pass":false}'::jsonb,
  created_by_membership_id UUID,
  approved_by_membership_id UUID,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, category_id) REFERENCES categories(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, thumbnail_asset_id) REFERENCES content_assets(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, created_by_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, approved_by_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS course_tags (
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  tag_id UUID NOT NULL,
  PRIMARY KEY (organization_id, course_id, tag_id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, tag_id) REFERENCES tags(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS course_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  version_number INT NOT NULL DEFAULT 1,
  title VARCHAR(250) NOT NULL,
  changelog TEXT,
  status course_status NOT NULL DEFAULT 'draft',
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_membership_id UUID,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, course_id, version_number),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS modules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  course_version_id UUID NOT NULL,
  title VARCHAR(220) NOT NULL,
  description TEXT,
  sort_order INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, course_version_id) REFERENCES course_versions(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS lessons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  module_id UUID NOT NULL,
  title VARCHAR(220) NOT NULL,
  content_type VARCHAR(40) NOT NULL DEFAULT 'text', -- text | pdf | document | presentation | image | audio | video | external_link
  body_markdown TEXT,
  external_url TEXT,
  asset_id UUID,
  caption_asset_id UUID,
  transcript TEXT,
  language VARCHAR(20) NOT NULL DEFAULT 'en',
  translations JSONB NOT NULL DEFAULT '{}'::jsonb,
  duration_minutes INT NOT NULL DEFAULT 10,
  is_required BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, module_id) REFERENCES modules(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, asset_id) REFERENCES content_assets(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, caption_asset_id) REFERENCES content_assets(organization_id, id) ON DELETE SET NULL
);

CREATE TRIGGER trg_courses_updated BEFORE UPDATE ON courses FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_modules_updated BEFORE UPDATE ON modules FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_lessons_updated BEFORE UPDATE ON lessons FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 006_delivery_and_enrollment.sql
-- ============================================================================

-- 006_delivery_and_enrollment.sql
-- Learning Paths, Course Offerings (Cohorts/Batches), Enrollments, Live Sessions, Attendance

CREATE TABLE IF NOT EXISTS learning_paths (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title VARCHAR(220) NOT NULL,
  slug VARCHAR(220) NOT NULL,
  description TEXT,
  is_mandatory BOOLEAN NOT NULL DEFAULT FALSE,
  status course_status NOT NULL DEFAULT 'draft',
  estimated_hours NUMERIC(8,2) NOT NULL DEFAULT 0,
  created_by_membership_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, created_by_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS learning_path_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  learning_path_id UUID NOT NULL,
  course_id UUID NOT NULL,
  sort_order INT NOT NULL DEFAULT 1,
  is_required BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (organization_id, learning_path_id, course_id),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, learning_path_id) REFERENCES learning_paths(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS course_offerings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  cohort_name VARCHAR(180) NOT NULL,
  delivery_mode delivery_mode NOT NULL DEFAULT 'self_paced',
  instructor_membership_id UUID,
  capacity INT,
  waitlist_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  due_date TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, instructor_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS enrollments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  offering_id UUID,
  membership_id UUID NOT NULL,
  assigned_by_membership_id UUID,
  assignment_source VARCHAR(40) NOT NULL DEFAULT 'self', -- self | admin | department | group | learning_path | mandatory
  is_mandatory BOOLEAN NOT NULL DEFAULT FALSE,
  status enrollment_status NOT NULL DEFAULT 'active',
  waitlist_position INT,
  due_date TIMESTAMPTZ,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  approved_by_membership_id UUID,
  completed_at TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, offering_id) REFERENCES course_offerings(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, assigned_by_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_enrollment
  ON enrollments (organization_id, course_id, membership_id, COALESCE(offering_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status NOT IN ('dropped', 'rejected');

CREATE TABLE IF NOT EXISTS learning_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  offering_id UUID,
  instructor_membership_id UUID,
  title VARCHAR(220) NOT NULL,
  description TEXT,
  session_type VARCHAR(40) NOT NULL DEFAULT 'virtual_live', -- virtual_live | classroom
  meeting_url TEXT,
  location_name VARCHAR(180),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'scheduled', -- scheduled | rescheduled | completed | cancelled
  rescheduled_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, offering_id) REFERENCES course_offerings(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, instructor_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS attendance (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  session_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'present', -- present | absent | late | excused
  check_in_at TIMESTAMPTZ,
  notes TEXT,
  recorded_by_membership_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, session_id, membership_id),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, session_id) REFERENCES learning_sessions(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TRIGGER trg_learning_paths_updated BEFORE UPDATE ON learning_paths FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_offerings_updated BEFORE UPDATE ON course_offerings FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_enrollments_updated BEFORE UPDATE ON enrollments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_learning_sessions_updated BEFORE UPDATE ON learning_sessions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 007_assessments_and_grading.sql
-- ============================================================================

-- 007_assessments_and_grading.sql
-- Assessments, Rubrics, Question Banks, Attempts, Answers, and Grades

CREATE TABLE IF NOT EXISTS rubrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title VARCHAR(180) NOT NULL,
  description TEXT,
  criteria JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{id, title, max_points, levels:[{label, points, description}]}]
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS assessments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID NOT NULL,
  module_id UUID,
  rubric_id UUID,
  title VARCHAR(220) NOT NULL,
  description TEXT,
  assessment_type VARCHAR(40) NOT NULL DEFAULT 'quiz', -- quiz | exam | assignment | survey_eval
  time_limit_minutes INT,
  max_attempts INT NOT NULL DEFAULT 3,
  passing_score_percent NUMERIC(5,2) NOT NULL DEFAULT 70.00,
  randomize_questions BOOLEAN NOT NULL DEFAULT FALSE,
  question_draw_count INT,
  allow_resubmission BOOLEAN NOT NULL DEFAULT TRUE,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_membership_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, module_id) REFERENCES modules(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, rubric_id) REFERENCES rubrics(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assessment_id UUID, -- NULL allows reusable question bank items
  category_id UUID,
  question_type question_type NOT NULL,
  prompt TEXT NOT NULL,
  explanation TEXT,
  points NUMERIC(8,2) NOT NULL DEFAULT 1.00,
  correct_answer JSONB, -- for true_false, short_answer keywords, or matching pairs
  sort_order INT NOT NULL DEFAULT 1,
  is_bank_item BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, assessment_id) REFERENCES assessments(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, category_id) REFERENCES categories(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS question_options (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  question_id UUID NOT NULL,
  option_text TEXT NOT NULL,
  match_target TEXT, -- used for matching questions
  is_correct BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INT NOT NULL DEFAULT 1,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, question_id) REFERENCES questions(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS assessment_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assessment_id UUID NOT NULL,
  enrollment_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  attempt_number INT NOT NULL DEFAULT 1,
  status attempt_status NOT NULL DEFAULT 'in_progress',
  question_order UUID[] NOT NULL DEFAULT '{}'::uuid[],
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  score_earned NUMERIC(8,2),
  score_possible NUMERIC(8,2),
  percentage NUMERIC(5,2),
  passed BOOLEAN,
  graded_at TIMESTAMPTZ,
  graded_by_membership_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, assessment_id, membership_id, attempt_number),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, assessment_id) REFERENCES assessments(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, enrollment_id) REFERENCES enrollments(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS answers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  attempt_id UUID NOT NULL,
  question_id UUID NOT NULL,
  selected_option_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  text_response TEXT,
  matching_response JSONB,
  file_asset_id UUID,
  is_correct BOOLEAN,
  points_awarded NUMERIC(8,2) NOT NULL DEFAULT 0,
  grader_feedback TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, attempt_id, question_id),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, attempt_id) REFERENCES assessment_attempts(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, question_id) REFERENCES questions(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, file_asset_id) REFERENCES content_assets(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS grades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  attempt_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  course_id UUID NOT NULL,
  rubric_scores JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_score NUMERIC(8,2) NOT NULL,
  max_score NUMERIC(8,2) NOT NULL,
  percentage NUMERIC(5,2) NOT NULL,
  passed BOOLEAN NOT NULL,
  feedback TEXT,
  graded_by_membership_id UUID,
  graded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, attempt_id),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, attempt_id) REFERENCES assessment_attempts(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE
);

CREATE TRIGGER trg_rubrics_updated BEFORE UPDATE ON rubrics FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_assessments_updated BEFORE UPDATE ON assessments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_questions_updated BEFORE UPDATE ON questions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_answers_updated BEFORE UPDATE ON answers FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 008_tracking_and_credentials.sql
-- ============================================================================

-- 008_tracking_and_credentials.sql
-- Learning Progress, Learning Events, Completion Records, Competencies, Certificates, Badges

CREATE TABLE IF NOT EXISTS learning_progress (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  enrollment_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  course_id UUID NOT NULL,
  lesson_id UUID NOT NULL,
  is_completed BOOLEAN NOT NULL DEFAULT FALSE,
  progress_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
  time_spent_seconds INT NOT NULL DEFAULT 0,
  last_position_seconds INT NOT NULL DEFAULT 0,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, enrollment_id, lesson_id),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, enrollment_id) REFERENCES enrollments(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, lesson_id) REFERENCES lessons(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS learning_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  membership_id UUID NOT NULL,
  course_id UUID,
  lesson_id UUID,
  event_type VARCHAR(80) NOT NULL, -- lesson_viewed | lesson_completed | quiz_submitted | video_heartbeat | course_completed
  duration_seconds INT NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS completion_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  enrollment_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  course_id UUID NOT NULL,
  completed_units INT NOT NULL DEFAULT 0,
  total_required_units INT NOT NULL DEFAULT 0,
  completion_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
  assessment_passed BOOLEAN,
  is_course_completed BOOLEAN NOT NULL DEFAULT FALSE,
  total_learning_seconds INT NOT NULL DEFAULT 0,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, enrollment_id),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, enrollment_id) REFERENCES enrollments(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS competencies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(180) NOT NULL,
  code VARCHAR(64),
  description TEXT,
  framework VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS certificate_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(180) NOT NULL,
  title_text VARCHAR(220) NOT NULL DEFAULT 'Certificate of Completion',
  subtitle_text VARCHAR(255) NOT NULL DEFAULT 'This certifies that',
  body_template TEXT NOT NULL DEFAULT 'has successfully completed {{course_title}} on {{issued_date}}.',
  signature_name VARCHAR(150),
  signature_title VARCHAR(150),
  accent_color VARCHAR(20) DEFAULT '#2563eb',
  validity_days INT, -- NULL means non-expiring
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS certificates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  template_id UUID,
  membership_id UUID NOT NULL,
  course_id UUID NOT NULL,
  enrollment_id UUID,
  certificate_number VARCHAR(80) NOT NULL UNIQUE,
  verification_code VARCHAR(100) NOT NULL UNIQUE,
  recipient_name VARCHAR(180) NOT NULL,
  course_title VARCHAR(250) NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  pdf_asset_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, template_id) REFERENCES certificate_templates(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, enrollment_id) REFERENCES enrollments(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, pdf_asset_id) REFERENCES content_assets(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS digital_badges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(150) NOT NULL,
  description TEXT,
  criteria TEXT,
  icon_name VARCHAR(80) DEFAULT 'award',
  color VARCHAR(20) DEFAULT '#eab308',
  course_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS badge_awards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  badge_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, badge_id, membership_id),
  FOREIGN KEY (organization_id, badge_id) REFERENCES digital_badges(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TRIGGER trg_learning_progress_updated BEFORE UPDATE ON learning_progress FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_completion_records_updated BEFORE UPDATE ON completion_records FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_cert_templates_updated BEFORE UPDATE ON certificate_templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 009_engagement_compliance_ops.sql
-- ============================================================================

-- 009_engagement_compliance_ops.sql
-- Configuration, Compliance, Engagement, Reporting, Operations, Audit Logs, Platform Settings

CREATE TABLE IF NOT EXISTS custom_field_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  entity_type VARCHAR(50) NOT NULL, -- membership | course | department
  field_key VARCHAR(80) NOT NULL,
  label VARCHAR(150) NOT NULL,
  field_type VARCHAR(40) NOT NULL DEFAULT 'text', -- text | number | date | select | boolean
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_required BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, entity_type, field_key),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS custom_field_values (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  definition_id UUID NOT NULL,
  entity_id UUID NOT NULL,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, definition_id, entity_id),
  FOREIGN KEY (organization_id, definition_id) REFERENCES custom_field_definitions(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS workflow_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workflow_type VARCHAR(60) NOT NULL, -- course_publish | enrollment_approval | compliance_escalation
  name VARCHAR(150) NOT NULL,
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS workflow_instances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workflow_definition_id UUID NOT NULL,
  entity_type VARCHAR(50) NOT NULL,
  entity_id UUID NOT NULL,
  current_step INT NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL DEFAULT 'pending', -- pending | approved | rejected | cancelled
  history JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, workflow_definition_id) REFERENCES workflow_definitions(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS feature_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE, -- NULL = global flag
  flag_key VARCHAR(100) NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, flag_key)
);

CREATE TABLE IF NOT EXISTS policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title VARCHAR(220) NOT NULL,
  version VARCHAR(30) NOT NULL DEFAULT '1.0',
  content TEXT NOT NULL,
  is_mandatory BOOLEAN NOT NULL DEFAULT TRUE,
  renewal_days INT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS policy_acknowledgements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  policy_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  ip_address VARCHAR(64),
  UNIQUE (organization_id, policy_id, membership_id),
  FOREIGN KEY (organization_id, policy_id) REFERENCES policies(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS evidence_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  membership_id UUID,
  course_id UUID,
  title VARCHAR(220) NOT NULL,
  description TEXT,
  asset_id UUID,
  status VARCHAR(30) NOT NULL DEFAULT 'submitted', -- submitted | verified | rejected
  verified_by_membership_id UUID,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, asset_id) REFERENCES content_assets(organization_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS forum_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID,
  author_membership_id UUID NOT NULL,
  title VARCHAR(220) NOT NULL,
  body TEXT NOT NULL,
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, author_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS forum_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  thread_id UUID NOT NULL,
  author_membership_id UUID NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, thread_id) REFERENCES forum_threads(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, author_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS surveys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID,
  title VARCHAR(200) NOT NULL,
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS survey_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  survey_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  rating INT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, survey_id, membership_id),
  FOREIGN KEY (organization_id, survey_id) REFERENCES surveys(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS gamification_points (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  membership_id UUID NOT NULL,
  points INT NOT NULL,
  reason VARCHAR(150) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS saved_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by_membership_id UUID,
  name VARCHAR(180) NOT NULL,
  report_type VARCHAR(60) NOT NULL, -- enrollments | completions | compliance | assessments | certificates | custom
  definition JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS scheduled_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  saved_report_id UUID NOT NULL,
  cron_expression VARCHAR(64) NOT NULL,
  recipients TEXT[] NOT NULL DEFAULT '{}'::text[],
  export_format VARCHAR(16) NOT NULL DEFAULT 'csv',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, saved_report_id) REFERENCES saved_reports(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE, -- NULL for platform announcements
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel VARCHAR(30) NOT NULL DEFAULT 'in_app', -- in_app | email | sms_stub
  title VARCHAR(220) NOT NULL,
  body TEXT NOT NULL,
  action_url TEXT,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform_announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(220) NOT NULL,
  body TEXT NOT NULL,
  severity VARCHAR(20) NOT NULL DEFAULT 'info', -- info | warning | maintenance
  target_audience VARCHAR(40) NOT NULL DEFAULT 'all_tenants',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key VARCHAR(100) PRIMARY KEY,
  value JSONB NOT NULL,
  description TEXT,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE, -- NULL for platform-level events
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_email VARCHAR(255),
  action VARCHAR(120) NOT NULL,
  resource_type VARCHAR(80) NOT NULL,
  resource_id VARCHAR(120),
  request_id VARCHAR(100),
  ip_address VARCHAR(64),
  user_agent TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS integration_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider VARCHAR(60) NOT NULL, -- oidc | saml | webhook | zoom | teams | slack
  name VARCHAR(150) NOT NULL,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_hash TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL,
  event_type VARCHAR(100) NOT NULL,
  idempotency_key VARCHAR(150) NOT NULL,
  payload JSONB NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'pending', -- pending | delivered | failed
  attempts INT NOT NULL DEFAULT 0,
  response_status INT,
  response_body TEXT,
  next_retry_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, idempotency_key),
  FOREIGN KEY (organization_id, integration_id) REFERENCES integration_connections(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS background_job_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  queue_name VARCHAR(80) NOT NULL,
  job_type VARCHAR(80) NOT NULL,
  idempotency_key VARCHAR(160) UNIQUE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(30) NOT NULL DEFAULT 'queued', -- queued | running | completed | failed
  result JSONB,
  error_message TEXT,
  attempts INT NOT NULL DEFAULT 0,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_workflows_updated BEFORE UPDATE ON workflow_definitions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_workflow_inst_updated BEFORE UPDATE ON workflow_instances FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_forum_threads_updated BEFORE UPDATE ON forum_threads FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_integrations_updated BEFORE UPDATE ON integration_connections FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- FILE: 010_rls_policies.sql
-- ============================================================================

-- 010_rls_policies.sql
-- PostgreSQL Row-Level Security (RLS) defense-in-depth for all tenant-owned tables

DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'organization_settings',
    'organization_domains',
    'organization_modules',
    'organization_subscriptions',
    'subscription_invoices',
    'payment_transactions',
    'subscription_events',
    'usage_records',
    'organization_memberships',
    'role_permissions',
    'membership_roles',
    'user_invitations',
    'org_units',
    'locations',
    'departments',
    'teams',
    'groups',
    'group_memberships',
    'categories',
    'tags',
    'content_assets',
    'courses',
    'course_tags',
    'course_versions',
    'modules',
    'lessons',
    'learning_paths',
    'learning_path_items',
    'course_offerings',
    'enrollments',
    'learning_sessions',
    'attendance',
    'rubrics',
    'assessments',
    'questions',
    'question_options',
    'assessment_attempts',
    'answers',
    'grades',
    'learning_progress',
    'learning_events',
    'completion_records',
    'competencies',
    'certificate_templates',
    'certificates',
    'digital_badges',
    'badge_awards',
    'custom_field_definitions',
    'custom_field_values',
    'workflow_definitions',
    'workflow_instances',
    'policies',
    'policy_acknowledgements',
    'evidence_records',
    'forum_threads',
    'forum_posts',
    'surveys',
    'survey_responses',
    'gamification_points',
    'saved_reports',
    'scheduled_reports',
    'integration_connections',
    'webhook_deliveries'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I
       USING (
         current_setting(''app.is_platform_admin'', true) = ''true''
         OR organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::uuid
       )
       WITH CHECK (
         current_setting(''app.is_platform_admin'', true) = ''true''
         OR organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::uuid
       )',
      tbl
    );
  END LOOP;
END $$;

-- Special policy for roles (allows global templates where organization_id IS NULL to be read)
ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE roles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS roles_isolation_policy ON roles;
CREATE POLICY roles_isolation_policy ON roles
  FOR SELECT
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR organization_id IS NULL
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  );

DROP POLICY IF EXISTS roles_write_policy ON roles;
CREATE POLICY roles_write_policy ON roles
  FOR ALL
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  );

-- Optional non-superuser role for strict RLS enforcement tests
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lms_app_user') THEN
    CREATE ROLE lms_app_user NOLOGIN NOBYPASSRLS;
  END IF;
  GRANT USAGE ON SCHEMA public TO lms_app_user;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO lms_app_user;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO lms_app_user;
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END $$;

-- ============================================================================
-- FILE: 011_indexes_and_views.sql
-- ============================================================================

-- 011_indexes_and_views.sql
-- Performance indexes across multi-tenant queries, audit logs, and LMS entities

CREATE INDEX IF NOT EXISTS idx_memberships_org_user ON organization_memberships (organization_id, user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_org_dept ON organization_memberships (organization_id, primary_department_id);
CREATE INDEX IF NOT EXISTS idx_memberships_org_status ON organization_memberships (organization_id, status);

CREATE INDEX IF NOT EXISTS idx_courses_org_status ON courses (organization_id, status);
CREATE INDEX IF NOT EXISTS idx_courses_org_cat ON courses (organization_id, category_id);
CREATE INDEX IF NOT EXISTS idx_modules_org_course ON modules (organization_id, course_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_lessons_org_module ON lessons (organization_id, module_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_enrollments_org_member ON enrollments (organization_id, membership_id, status);
CREATE INDEX IF NOT EXISTS idx_enrollments_org_course ON enrollments (organization_id, course_id, status);
CREATE INDEX IF NOT EXISTS idx_enrollments_due ON enrollments (organization_id, due_date) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_attempts_org_assess ON assessment_attempts (organization_id, assessment_id, membership_id);
CREATE INDEX IF NOT EXISTS idx_progress_org_enroll ON learning_progress (organization_id, enrollment_id);
CREATE INDEX IF NOT EXISTS idx_certs_org_member ON certificates (organization_id, membership_id);
CREATE INDEX IF NOT EXISTS idx_certs_verify ON certificates (verification_code);

CREATE INDEX IF NOT EXISTS idx_audit_org_created ON audit_logs (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications (user_id, is_read, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_subs_status_period ON organization_subscriptions (status, current_period_end);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON background_job_records (status, queue_name, created_at);

-- ============================================================================
-- FILE: 012_parent_organizations.sql
-- ============================================================================

-- 012_parent_organizations.sql
-- Cross-tenant parent organization / subsidiary hierarchy support

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS parent_organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_organizations_parent_id ON organizations(parent_organization_id);

-- ============================================================================
-- FILE: 013_short_urls_and_storage_options.sql
-- ============================================================================

-- 013_short_urls_and_storage_options.sql
-- Short URLs in PostgreSQL for logos/images, storage downloads, and courses

CREATE TABLE IF NOT EXISTS short_links (
  code VARCHAR(24) PRIMARY KEY,
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  target_type VARCHAR(30) NOT NULL,
  target_id UUID,
  asset_id UUID,
  target_path TEXT,
  is_public BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_short_links_org_target ON short_links(organization_id, target_type, target_id);

ALTER TABLE courses ADD COLUMN IF NOT EXISTS short_code VARCHAR(24);
CREATE UNIQUE INDEX IF NOT EXISTS idx_courses_short_code ON courses(short_code) WHERE short_code IS NOT NULL;
