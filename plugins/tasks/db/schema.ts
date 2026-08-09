import type { BbPluginApi } from "@bb/plugin-sdk";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

const MIGRATIONS = [
  `
    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL UNIQUE COLLATE NOCASE,
      next_task_number INTEGER NOT NULL DEFAULT 1 CHECK (next_task_number >= 1),
      color TEXT NOT NULL,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      linked_bb_project_id TEXT,
      created_at TEXT NOT NULL,
      CHECK (prefix = upper(prefix)),
      CHECK (linked_bb_project_id IS NULL OR linked_bb_project_id GLOB 'proj_*')
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK (number >= 1),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
      priority TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'medium', 'low', 'none')),
      due_date TEXT,
      parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      position REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, number),
      CHECK (parent_task_id IS NULL OR parent_task_id <> id),
      CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    );

    CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      color TEXT NOT NULL,
      UNIQUE (project_id, name)
    );

    CREATE TABLE IF NOT EXISTS task_labels (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, label_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('user', 'agent', 'system')),
      author_name TEXT NOT NULL,
      preset_name TEXT,
      thread_id TEXT,
      body TEXT NOT NULL,
      notified_count INTEGER NOT NULL DEFAULT 0 CHECK (notified_count >= 0),
      created_at TEXT NOT NULL,
      CHECK (thread_id IS NULL OR thread_id GLOB 'thr_*')
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      blob_path TEXT NOT NULL,
      is_image INTEGER NOT NULL CHECK (is_image IN (0, 1)),
      created_at TEXT NOT NULL,
      CHECK ((task_id IS NOT NULL AND comment_id IS NULL) OR (task_id IS NULL AND comment_id IS NOT NULL))
    );

    CREATE TABLE IF NOT EXISTS task_threads (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      preset_name TEXT NOT NULL,
      title TEXT NOT NULL,
      live_status TEXT NOT NULL CHECK (live_status IN ('starting', 'working', 'idle', 'completed', 'failed')),
      attached_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (task_id, thread_id),
      CHECK (thread_id GLOB 'thr_*')
    );

    CREATE TABLE IF NOT EXISTS presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      reasoning_level TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      instructions TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_folder_id);
    CREATE INDEX IF NOT EXISTS idx_projects_folder ON projects(folder_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_board ON tasks(project_id, status, position);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id, position);
    CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority);
    CREATE INDEX IF NOT EXISTS idx_task_labels_label ON task_labels(label_id, task_id);
    CREATE INDEX IF NOT EXISTS idx_comments_task_order ON comments(task_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_attachments_task ON attachments(task_id);
    CREATE INDEX IF NOT EXISTS idx_attachments_comment ON attachments(comment_id);
    CREATE INDEX IF NOT EXISTS idx_task_threads_task_status ON task_threads(task_id, live_status);
    CREATE INDEX IF NOT EXISTS idx_task_threads_thread ON task_threads(thread_id);
  `,
  `
    UPDATE attachments
    SET is_image = CASE
      WHEN lower(mime) IN (
        'image/png',
        'image/jpeg',
        'image/gif',
        'image/webp',
        'image/avif'
      ) THEN 1
      ELSE 0
    END;
  `,
  `
    ALTER TABLE presets
      ADD COLUMN environment_kind TEXT NOT NULL DEFAULT 'project-default'
      CHECK (environment_kind IN ('project-default', 'new-worktree'));
    ALTER TABLE presets ADD COLUMN base_branch TEXT;
    ALTER TABLE presets ADD COLUMN machine_id TEXT;
  `,
  `
    CREATE TABLE task_list_revision (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL CHECK (revision >= 0)
    );
    INSERT INTO task_list_revision (id, revision) VALUES (1, 0);

    CREATE TRIGGER task_list_revision_tasks_insert
    AFTER INSERT ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_tasks_update
    AFTER UPDATE ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_tasks_delete
    AFTER DELETE ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_labels_insert
    AFTER INSERT ON task_labels BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_labels_delete
    AFTER DELETE ON task_labels BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_label_names
    AFTER UPDATE OF name ON labels
    WHEN OLD.name <> NEW.name BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_threads_insert
    AFTER INSERT ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_threads_update
    AFTER UPDATE ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_threads_delete
    AFTER DELETE ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_project_prefix
    AFTER UPDATE OF prefix ON projects
    WHEN OLD.prefix <> NEW.prefix BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE INDEX idx_tasks_manual_page
      ON tasks(project_id, status, position, id);
    CREATE INDEX idx_tasks_priority_page ON tasks(
      CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'low' THEN 3
        WHEN 'none' THEN 4
        ELSE 5
      END,
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
      due_date,
      project_id,
      status,
      position,
      id
    );
    CREATE INDEX idx_tasks_due_page ON tasks(
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
      due_date,
      CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'low' THEN 3
        WHEN 'none' THEN 4
        ELSE 5
      END,
      project_id,
      status,
      position,
      id
    );
  `,
  `
    UPDATE presets
    SET permission_mode = CASE permission_mode
      WHEN 'workspace-write' THEN 'accept-edits'
      WHEN 'readonly' THEN 'accept-edits'
    END
    WHERE permission_mode IN ('workspace-write', 'readonly');
  `,
  `
    CREATE TABLE linear_team_projects (
      linear_team_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
      team_key TEXT NOT NULL UNIQUE,
      team_name TEXT NOT NULL
    );

    CREATE TABLE linear_issue_tasks (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      linear_issue_id TEXT NOT NULL,
      linear_team_id TEXT NOT NULL REFERENCES linear_team_projects(linear_team_id) ON DELETE CASCADE,
      identifier TEXT NOT NULL,
      url TEXT NOT NULL,
      linear_state_id TEXT NOT NULL,
      linear_updated_at TEXT NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0, 1))
    );

    CREATE TABLE linear_sync_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_successful_sync_at TEXT,
      last_attempt_at TEXT,
      last_error TEXT,
      last_error_code TEXT CHECK (last_error_code IN (
        'LINEAR_MAPPING_ERROR', 'LINEAR_RATE_LIMITED', 'LINEAR_API_ERROR'
      )),
      retry_at TEXT
    );
    INSERT INTO linear_sync_state (
      id, last_successful_sync_at, last_attempt_at, last_error,
      last_error_code, retry_at
    ) VALUES (1, NULL, NULL, NULL, NULL, NULL);

    CREATE INDEX idx_linear_issue_tasks_team_active
      ON linear_issue_tasks(linear_team_id, active);
    CREATE INDEX idx_linear_issue_tasks_issue
      ON linear_issue_tasks(linear_issue_id);
    CREATE UNIQUE INDEX idx_linear_issue_tasks_one_active_issue
      ON linear_issue_tasks(linear_issue_id) WHERE active = 1;
  `,
  `
    ALTER TABLE linear_issue_tasks ADD COLUMN linear_project_id TEXT;
    ALTER TABLE linear_issue_tasks ADD COLUMN linear_project_name TEXT;

    CREATE INDEX idx_linear_issue_tasks_project_active
      ON linear_issue_tasks(linear_project_id, active);

    CREATE TRIGGER task_list_revision_linear_issue_insert
    AFTER INSERT ON linear_issue_tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_linear_issue_update
    AFTER UPDATE OF linear_project_id, active ON linear_issue_tasks
    WHEN OLD.linear_project_id IS NOT NEW.linear_project_id
      OR OLD.active IS NOT NEW.active BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_linear_issue_delete
    AFTER DELETE ON linear_issue_tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
  `
    CREATE TABLE linear_projects (
      linear_project_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT,
      color TEXT NOT NULL CHECK (color GLOB '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]')
    );

    CREATE TABLE linear_labels (
      linear_label_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL CHECK (color GLOB '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'),
      linear_team_id TEXT,
      active INTEGER NOT NULL CHECK (active IN (0, 1))
    );

    CREATE TABLE linear_label_mappings (
      linear_label_id TEXT NOT NULL REFERENCES linear_labels(linear_label_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL UNIQUE REFERENCES labels(id) ON DELETE CASCADE,
      PRIMARY KEY (linear_label_id, project_id)
    );

    CREATE TABLE linear_blocking_relations (
      linear_issue_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('blocks', 'blocked_by')),
      related_linear_issue_id TEXT NOT NULL,
      related_identifier TEXT NOT NULL,
      related_title TEXT NOT NULL,
      related_url TEXT NOT NULL,
      PRIMARY KEY (linear_issue_id, direction, related_linear_issue_id)
    );

    CREATE INDEX idx_linear_labels_team_active
      ON linear_labels(linear_team_id, active);
    CREATE INDEX idx_linear_blocking_relations_issue
      ON linear_blocking_relations(linear_issue_id, direction);

    CREATE TRIGGER task_list_revision_linear_projects_insert
    AFTER INSERT ON linear_projects BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_linear_projects_update
    AFTER UPDATE ON linear_projects BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_linear_projects_delete
    AFTER DELETE ON linear_projects BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_linear_relations_insert
    AFTER INSERT ON linear_blocking_relations BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_linear_relations_delete
    AFTER DELETE ON linear_blocking_relations BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
  `
    ALTER TABLE linear_issue_tasks ADD COLUMN assignee_id TEXT;
    ALTER TABLE linear_issue_tasks ADD COLUMN assignee_name TEXT;
    ALTER TABLE linear_issue_tasks ADD COLUMN assignee_display_name TEXT;
    ALTER TABLE linear_issue_tasks ADD COLUMN assignee_initials TEXT;
    ALTER TABLE linear_issue_tasks ADD COLUMN assignee_avatar_url TEXT;

    ALTER TABLE linear_sync_state ADD COLUMN viewer_id TEXT;
    ALTER TABLE linear_sync_state ADD COLUMN viewer_name TEXT;
    ALTER TABLE linear_sync_state ADD COLUMN viewer_display_name TEXT;
    ALTER TABLE linear_sync_state ADD COLUMN api_key_fingerprint TEXT;

    CREATE TABLE task_execution_targets (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      bb_project_id TEXT NOT NULL CHECK (bb_project_id GLOB 'proj_*'),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE delegation_invocations (
      invocation_id TEXT PRIMARY KEY,
      preset_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      outcomes_json TEXT NOT NULL
    );
    CREATE INDEX idx_delegation_invocations_created
      ON delegation_invocations(created_at);

    DROP TRIGGER task_list_revision_linear_issue_update;
    CREATE TRIGGER task_list_revision_linear_issue_update
    AFTER UPDATE OF linear_project_id, active, assignee_id, assignee_name,
      assignee_display_name, assignee_initials, assignee_avatar_url
    ON linear_issue_tasks
    WHEN OLD.linear_project_id IS NOT NEW.linear_project_id
      OR OLD.active IS NOT NEW.active
      OR OLD.assignee_id IS NOT NEW.assignee_id
      OR OLD.assignee_name IS NOT NEW.assignee_name
      OR OLD.assignee_display_name IS NOT NEW.assignee_display_name
      OR OLD.assignee_initials IS NOT NEW.assignee_initials
      OR OLD.assignee_avatar_url IS NOT NEW.assignee_avatar_url BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
  `
    ALTER TABLE delegation_invocations ADD COLUMN request_fingerprint TEXT NOT NULL DEFAULT '';

    CREATE TRIGGER task_list_revision_execution_targets_insert
    AFTER INSERT ON task_execution_targets BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_execution_targets_update
    AFTER UPDATE ON task_execution_targets BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_execution_targets_delete
    AFTER DELETE ON task_execution_targets BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
  `
    CREATE TABLE linear_project_execution_targets (
      linear_project_id TEXT PRIMARY KEY
        REFERENCES linear_projects(linear_project_id) ON DELETE CASCADE,
      bb_project_id TEXT NOT NULL CHECK (bb_project_id GLOB 'proj_*')
    );

    CREATE TRIGGER task_list_revision_linear_project_targets_insert
    AFTER INSERT ON linear_project_execution_targets BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_linear_project_targets_update
    AFTER UPDATE ON linear_project_execution_targets BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_linear_project_targets_delete
    AFTER DELETE ON linear_project_execution_targets BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
  `
    CREATE TABLE task_execution_target_suppressions (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );

    CREATE TRIGGER task_list_revision_execution_target_suppressions_insert
    AFTER INSERT ON task_execution_target_suppressions BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_execution_target_suppressions_delete
    AFTER DELETE ON task_execution_target_suppressions BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
] as const;

export function initializeTasksSchema(db: PluginDatabase): void {
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const hasVersion = db.prepare<[number], { found: number }>(
    "SELECT 1 AS found FROM schema_version WHERE version = ?",
  );
  const recordVersion = db.prepare<[number, string]>(
    "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)",
  );

  const migrate = db.transaction(() => {
    for (const [index, sql] of MIGRATIONS.entries()) {
      const version = index + 1;
      if (hasVersion.get(version)) continue;
      db.exec(sql);
      recordVersion.run(version, new Date().toISOString());
    }
  });

  migrate();
}
