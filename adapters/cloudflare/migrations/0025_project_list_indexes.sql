CREATE INDEX IF NOT EXISTS idx_projects_workspace_created ON projects(workspace_id, created_at DESC, id DESC)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_projects_owner_created ON projects(owner_id, created_at DESC, id DESC);
