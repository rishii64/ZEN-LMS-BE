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
