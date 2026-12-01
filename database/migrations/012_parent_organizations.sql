-- 012_parent_organizations.sql
-- Cross-tenant parent organization / subsidiary hierarchy support

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS parent_organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_organizations_parent_id ON organizations(parent_organization_id);
