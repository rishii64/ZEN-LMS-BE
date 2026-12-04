-- 002_tenant_announcements.sql
-- Tenant & course-scoped announcements created by Tenant Admins and Instructors

CREATE TABLE IF NOT EXISTS tenant_announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id UUID,
  author_membership_id UUID NOT NULL,
  title VARCHAR(220) NOT NULL,
  body TEXT NOT NULL,
  severity VARCHAR(20) NOT NULL DEFAULT 'info', -- info | warning | important
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, course_id) REFERENCES courses(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, author_membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tenant_announcements_org ON tenant_announcements (organization_id, is_pinned DESC, created_at DESC);

DROP TRIGGER IF EXISTS trg_tenant_announcements_updated ON tenant_announcements;
CREATE TRIGGER trg_tenant_announcements_updated
  BEFORE UPDATE ON tenant_announcements
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE tenant_announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_announcements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON tenant_announcements;
CREATE POLICY tenant_isolation_policy ON tenant_announcements
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true'
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  );
