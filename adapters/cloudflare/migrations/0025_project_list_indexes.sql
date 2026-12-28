-- Each index puts a project's list position after its workspace or owner.
-- The same leading columns cover lookups that do not need the list order.
CREATE INDEX IF NOT EXISTS idx_projects_workspace_created ON projects(workspace_id, created_at DESC, id DESC)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_projects_owner_created ON projects(owner_id, created_at DESC, id DESC);

DROP INDEX IF EXISTS idx_projects_workspace;
DROP INDEX IF EXISTS idx_projects_owner;
