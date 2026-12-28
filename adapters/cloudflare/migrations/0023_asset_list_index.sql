-- The lists of assets, newest first. A page of a project's list starts at its
-- place in this index instead of reading and sorting every asset of the project.
-- The old index goes: while it exists, the planner prefers it for the lists of a
-- workspace and of a user, and sorts all their assets.
CREATE INDEX IF NOT EXISTS idx_assets_project_created ON assets(project_id, created_at DESC, id DESC)
  WHERE project_id IS NOT NULL;

DROP INDEX IF EXISTS idx_assets_project;
