import type { BbPluginApi } from "@bb/plugin-sdk";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

export interface LinearTeamMapping {
  linearTeamId: string;
  projectId: string;
  teamKey: string;
  teamName: string;
}

export interface LinearIssueMapping {
  linearIssueId: string;
  taskId: string;
  linearTeamId: string;
  identifier: string;
  url: string;
  linearStateId: string;
  linearUpdatedAt: string;
  linearProjectId: string | null;
  linearProjectName: string | null;
  active: boolean;
}

export interface LinearProjectSummary {
  id: string;
  name: string;
  issueCount: number;
}

export interface LinearSyncState {
  lastSuccessfulSyncAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  lastErrorCode:
    | "LINEAR_MAPPING_ERROR"
    | "LINEAR_RATE_LIMITED"
    | "LINEAR_API_ERROR"
    | null;
  retryAt: string | null;
}

interface TeamRow {
  linear_team_id: string;
  project_id: string;
  team_key: string;
  team_name: string;
}

interface IssueRow {
  linear_issue_id: string;
  task_id: string;
  linear_team_id: string;
  identifier: string;
  url: string;
  linear_state_id: string;
  linear_updated_at: string;
  linear_project_id: string | null;
  linear_project_name: string | null;
  active: number;
}

interface ProjectSummaryRow {
  linear_project_id: string;
  linear_project_name: string;
  issue_count: number;
}

interface SyncRow {
  last_successful_sync_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  last_error_code: LinearSyncState["lastErrorCode"];
  retry_at: string | null;
}

const teamFromRow = (row: TeamRow): LinearTeamMapping => ({
  linearTeamId: row.linear_team_id,
  projectId: row.project_id,
  teamKey: row.team_key,
  teamName: row.team_name,
});

const issueFromRow = (row: IssueRow): LinearIssueMapping => ({
  linearIssueId: row.linear_issue_id,
  taskId: row.task_id,
  linearTeamId: row.linear_team_id,
  identifier: row.identifier,
  url: row.url,
  linearStateId: row.linear_state_id,
  linearUpdatedAt: row.linear_updated_at,
  linearProjectId: row.linear_project_id,
  linearProjectName: row.linear_project_name,
  active: row.active === 1,
});

export function createLinearMappingStore(db: PluginDatabase) {
  const getTeam = db.prepare<[string], TeamRow>(
    "SELECT * FROM linear_team_projects WHERE linear_team_id = ?",
  );
  const getTeamByProject = db.prepare<[string], TeamRow>(
    "SELECT * FROM linear_team_projects WHERE project_id = ?",
  );
  const upsertTeam = db.prepare<[string, string, string, string]>(`
    INSERT INTO linear_team_projects (linear_team_id, project_id, team_key, team_name)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(linear_team_id) DO UPDATE SET
      project_id = excluded.project_id,
      team_key = excluded.team_key,
      team_name = excluded.team_name
  `);
  const getActiveIssue = db.prepare<[string], IssueRow>(
    "SELECT * FROM linear_issue_tasks WHERE linear_issue_id = ? AND active = 1",
  );
  const getIssueByTask = db.prepare<[string], IssueRow>(
    "SELECT * FROM linear_issue_tasks WHERE task_id = ?",
  );
  const getIssueForTeam = db.prepare<[string, string], IssueRow>(`
    SELECT * FROM linear_issue_tasks
    WHERE linear_issue_id = ? AND linear_team_id = ?
    ORDER BY active DESC, linear_updated_at DESC, task_id ASC
    LIMIT 1
  `);
  const upsertIssue = db.prepare<
    [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string | null,
      string | null,
      number,
    ]
  >(`
    INSERT INTO linear_issue_tasks (
      linear_issue_id, task_id, linear_team_id, identifier, url,
      linear_state_id, linear_updated_at, linear_project_id,
      linear_project_name, active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET
      linear_issue_id = excluded.linear_issue_id,
      linear_team_id = excluded.linear_team_id,
      identifier = excluded.identifier,
      url = excluded.url,
      linear_state_id = excluded.linear_state_id,
      linear_updated_at = excluded.linear_updated_at,
      linear_project_id = excluded.linear_project_id,
      linear_project_name = excluded.linear_project_name,
      active = excluded.active
  `);
  const setActiveByTask = db.prepare<[number, string]>(
    "UPDATE linear_issue_tasks SET active = ? WHERE task_id = ?",
  );
  const listActive = db.prepare<[], IssueRow>(
    "SELECT * FROM linear_issue_tasks WHERE active = 1 ORDER BY linear_issue_id",
  );
  const listProjects = db.prepare<[], ProjectSummaryRow>(`
    SELECT linear_project_id, MAX(linear_project_name) AS linear_project_name,
      COUNT(*) AS issue_count
    FROM linear_issue_tasks
    WHERE active = 1 AND linear_project_id IS NOT NULL
      AND linear_project_name IS NOT NULL
    GROUP BY linear_project_id
    ORDER BY linear_project_name COLLATE NOCASE, linear_project_id
  `);
  const countWithoutProject = db.prepare<[], { issue_count: number }>(`
    SELECT COUNT(*) AS issue_count
    FROM linear_issue_tasks
    WHERE active = 1 AND linear_project_id IS NULL
  `);
  const getSync = db.prepare<[], SyncRow>(
    "SELECT last_successful_sync_at, last_attempt_at, last_error, last_error_code, retry_at FROM linear_sync_state WHERE id = 1",
  );
  const updateSync = db.prepare<
    [
      string | null,
      string | null,
      string | null,
      LinearSyncState["lastErrorCode"],
      string | null,
    ]
  >(`
    UPDATE linear_sync_state SET
      last_successful_sync_at = ?, last_attempt_at = ?, last_error = ?,
      last_error_code = ?, retry_at = ?
    WHERE id = 1
  `);

  const getTeamMapping = (linearTeamId: string) => {
    const row = getTeam.get(linearTeamId);
    return row ? teamFromRow(row) : undefined;
  };
  const getActiveIssueMapping = (linearIssueId: string) => {
    const row = getActiveIssue.get(linearIssueId);
    return row ? issueFromRow(row) : undefined;
  };

  return {
    getTeamMapping,
    getTeamMappingByProject(projectId: string) {
      const row = getTeamByProject.get(projectId);
      return row ? teamFromRow(row) : undefined;
    },
    upsertTeamMapping(mapping: LinearTeamMapping) {
      upsertTeam.run(
        mapping.linearTeamId,
        mapping.projectId,
        mapping.teamKey,
        mapping.teamName,
      );
      return getTeamMapping(mapping.linearTeamId)!;
    },
    isMappedProject(projectId: string) {
      return getTeamByProject.get(projectId) !== undefined;
    },
    getActiveIssueMapping,
    getIssueMappingForTeam(linearIssueId: string, linearTeamId: string) {
      const row = getIssueForTeam.get(linearIssueId, linearTeamId);
      return row ? issueFromRow(row) : undefined;
    },
    getIssueMappingByTask(taskId: string) {
      const row = getIssueByTask.get(taskId);
      return row ? issueFromRow(row) : undefined;
    },
    getIssueMappingsByTasks(taskIds: readonly string[]) {
      const result = new Map<string, LinearIssueMapping>();
      if (taskIds.length === 0) return result;
      const rows = db
        .prepare<
          string[],
          IssueRow
        >(`SELECT * FROM linear_issue_tasks WHERE task_id IN (${taskIds.map(() => "?").join(", ")})`)
        .all(...taskIds);
      for (const row of rows) result.set(row.task_id, issueFromRow(row));
      return result;
    },
    upsertIssueMapping(mapping: LinearIssueMapping) {
      upsertIssue.run(
        mapping.linearIssueId,
        mapping.taskId,
        mapping.linearTeamId,
        mapping.identifier,
        mapping.url,
        mapping.linearStateId,
        mapping.linearUpdatedAt,
        mapping.linearProjectId,
        mapping.linearProjectName,
        mapping.active ? 1 : 0,
      );
      return issueFromRow(getIssueByTask.get(mapping.taskId)!);
    },
    setIssueMappingActive(taskId: string, active: boolean) {
      setActiveByTask.run(active ? 1 : 0, taskId);
      const row = getIssueByTask.get(taskId);
      return row ? issueFromRow(row) : undefined;
    },
    listActiveIssueMappings() {
      return listActive.all().map(issueFromRow);
    },
    listLinearProjects() {
      return {
        projects: listProjects.all().map((row) => ({
          id: row.linear_project_id,
          name: row.linear_project_name,
          issueCount: row.issue_count,
        })),
        withoutProjectCount: countWithoutProject.get()?.issue_count ?? 0,
      };
    },
    getSyncState(): LinearSyncState {
      const row = getSync.get();
      if (!row) throw new Error("Linear sync state is not initialized");
      return {
        lastSuccessfulSyncAt: row.last_successful_sync_at,
        lastAttemptAt: row.last_attempt_at,
        lastError: row.last_error,
        lastErrorCode: row.last_error_code,
        retryAt: row.retry_at,
      };
    },
    updateSyncState(state: LinearSyncState) {
      updateSync.run(
        state.lastSuccessfulSyncAt,
        state.lastAttemptAt,
        state.lastError,
        state.lastErrorCode,
        state.retryAt,
      );
      return this.getSyncState();
    },
  };
}

export type LinearMappingStore = ReturnType<typeof createLinearMappingStore>;
