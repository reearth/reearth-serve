-- The list of a project's assets, newest first (ADR-004). Without it, a page
-- reads and sorts every asset of the project.
CREATE INDEX idx_assets_project_created ON assets(project_id, created_at DESC, id DESC)
  WHERE project_id IS NOT NULL;
