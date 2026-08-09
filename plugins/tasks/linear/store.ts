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
  assignee: {
    id: string;
    name: string;
    displayName: string;
    initials: string;
    avatarUrl: string | null;
  } | null;
}

export interface LinearProjectSummary {
  id: string;
  name: string;
  icon: string | null;
  color: string;
  issueCount: number;
}

export interface LinearProjectCatalogEntry {
  id: string;
  name: string;
  icon: string | null;
  color: string;
}

export interface LinearProjectExecutionTarget {
  linearProjectId: string;
  bbProjectId: string;
}

export interface LinearLabelCatalogEntry {
  id: string;
  name: string;
  color: string;
  teamId: string | null;
}

export interface LinearLabelMapping {
  linearLabelId: string;
  projectId: string;
  labelId: string;
}

export interface LinearBlockingRelation {
  direction: "blocks" | "blocked_by";
  relatedLinearIssueId: string;
  identifier: string;
  title: string;
  url: string;
  taskKey: string | null;
}

export interface LinearSyncState {
  viewerId: string | null;
  viewerName: string | null;
  viewerDisplayName: string | null;
  apiKeyFingerprint: string | null;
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
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_display_name: string | null;
  assignee_initials: string | null;
  assignee_avatar_url: string | null;
}

interface ProjectSummaryRow {
  linear_project_id: string;
  name: string;
  icon: string | null;
  color: string;
  issue_count: number;
}

interface ProjectCatalogRow {
  linear_project_id: string;
  name: string;
  icon: string | null;
  color: string;
}

interface ProjectExecutionTargetRow {
  linear_project_id: string;
  bb_project_id: string;
}

interface LabelCatalogRow {
  linear_label_id: string;
  name: string;
  color: string;
  linear_team_id: string | null;
}

interface LabelMappingRow {
  linear_label_id: string;
  project_id: string;
  label_id: string;
}

interface BlockingRelationRow {
  direction: LinearBlockingRelation["direction"];
  related_linear_issue_id: string;
  related_identifier: string;
  related_title: string;
  related_url: string;
  task_key: string | null;
}

interface SyncRow {
  viewer_id: string | null;
  viewer_name: string | null;
  viewer_display_name: string | null;
  api_key_fingerprint: string | null;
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
  assignee:
    row.assignee_id === null
      ? null
      : {
          id: row.assignee_id,
          name: row.assignee_name!,
          displayName: row.assignee_display_name!,
          initials: row.assignee_initials!,
          avatarUrl: row.assignee_avatar_url,
        },
});

export function createLinearMappingStore(db: PluginDatabase) {
  const getTeam = db.prepare<[string], TeamRow>(
    "SELECT * FROM linear_team_projects WHERE linear_team_id = ?",
  );
  const getTeamByProject = db.prepare<[string], TeamRow>(
    "SELECT * FROM linear_team_projects WHERE project_id = ?",
  );
  const listTeams = db.prepare<[], TeamRow>(
    "SELECT * FROM linear_team_projects ORDER BY linear_team_id",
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
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
    ]
  >(`
    INSERT INTO linear_issue_tasks (
      linear_issue_id, task_id, linear_team_id, identifier, url,
      linear_state_id, linear_updated_at, linear_project_id,
      linear_project_name, active, assignee_id, assignee_name,
      assignee_display_name, assignee_initials, assignee_avatar_url
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET
      linear_issue_id = excluded.linear_issue_id,
      linear_team_id = excluded.linear_team_id,
      identifier = excluded.identifier,
      url = excluded.url,
      linear_state_id = excluded.linear_state_id,
      linear_updated_at = excluded.linear_updated_at,
      linear_project_id = excluded.linear_project_id,
      linear_project_name = excluded.linear_project_name,
      active = excluded.active,
      assignee_id = excluded.assignee_id, assignee_name = excluded.assignee_name,
      assignee_display_name = excluded.assignee_display_name,
      assignee_initials = excluded.assignee_initials,
      assignee_avatar_url = excluded.assignee_avatar_url
  `);
  const setActiveByTask = db.prepare<[number, string]>(
    "UPDATE linear_issue_tasks SET active = ? WHERE task_id = ?",
  );
  const listActive = db.prepare<[], IssueRow>(
    "SELECT * FROM linear_issue_tasks WHERE active = 1 ORDER BY linear_issue_id",
  );
  const listProjects = db.prepare<[], ProjectSummaryRow>(`
    SELECT p.linear_project_id, p.name, p.icon, p.color,
      COUNT(i.task_id) AS issue_count
    FROM linear_projects p
    LEFT JOIN linear_issue_tasks i
      ON i.linear_project_id = p.linear_project_id AND i.active = 1
    GROUP BY p.linear_project_id, p.name, p.icon, p.color
    ORDER BY p.name COLLATE NOCASE, p.linear_project_id
  `);
  const deleteProjects = db.prepare("DELETE FROM linear_projects");
  const listStoredProjects = db.prepare<[], ProjectCatalogRow>(`
    SELECT linear_project_id, name, icon, color
    FROM linear_projects ORDER BY linear_project_id
  `);
  const insertProject = db.prepare<[string, string, string | null, string]>(`
    INSERT INTO linear_projects (linear_project_id, name, icon, color)
    VALUES (?, ?, ?, ?)
  `);
  const deleteProjectExecutionTargets = db.prepare(
    "DELETE FROM linear_project_execution_targets",
  );
  const listProjectExecutionTargets = db.prepare<
    [],
    ProjectExecutionTargetRow
  >(`
    SELECT linear_project_id, bb_project_id
    FROM linear_project_execution_targets
    ORDER BY linear_project_id
  `);
  const insertProjectExecutionTarget = db.prepare<[string, string]>(`
    INSERT INTO linear_project_execution_targets (
      linear_project_id, bb_project_id
    ) VALUES (?, ?)
  `);
  const deactivateLabels = db.prepare("UPDATE linear_labels SET active = 0");
  const upsertLabelCatalog = db.prepare<
    [string, string, string, string | null]
  >(`
    INSERT INTO linear_labels (
      linear_label_id, name, color, linear_team_id, active
    ) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(linear_label_id) DO UPDATE SET
      name = excluded.name,
      color = excluded.color,
      linear_team_id = excluded.linear_team_id,
      active = 1
  `);
  const listLabelsForTeam = db.prepare<[string], LabelCatalogRow>(`
    SELECT linear_label_id, name, color, linear_team_id
    FROM linear_labels
    WHERE active = 1 AND (linear_team_id IS NULL OR linear_team_id = ?)
    ORDER BY name COLLATE NOCASE, linear_label_id
  `);
  const getLabelMapping = db.prepare<[string, string], LabelMappingRow>(`
    SELECT linear_label_id, project_id, label_id
    FROM linear_label_mappings
    WHERE linear_label_id = ? AND project_id = ?
  `);
  const listLabelMappings = db.prepare<[string], LabelMappingRow>(`
    SELECT linear_label_id, project_id, label_id
    FROM linear_label_mappings
    WHERE project_id = ?
    ORDER BY linear_label_id
  `);
  const upsertLabelMapping = db.prepare<[string, string, string]>(`
    INSERT INTO linear_label_mappings (linear_label_id, project_id, label_id)
    VALUES (?, ?, ?)
    ON CONFLICT(linear_label_id, project_id) DO UPDATE SET
      label_id = excluded.label_id
  `);
  const deleteRelations = db.prepare<[string]>(
    "DELETE FROM linear_blocking_relations WHERE linear_issue_id = ?",
  );
  const listStoredRelations = db.prepare<[string], BlockingRelationRow>(`
    SELECT direction, related_linear_issue_id, related_identifier,
      related_title, related_url, NULL AS task_key
    FROM linear_blocking_relations
    WHERE linear_issue_id = ?
    ORDER BY direction, related_linear_issue_id
  `);
  const insertRelation = db.prepare<
    [string, string, string, string, string, string]
  >(`
    INSERT INTO linear_blocking_relations (
      linear_issue_id, direction, related_linear_issue_id,
      related_identifier, related_title, related_url
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  const listRelationsByTask = db.prepare<[string], BlockingRelationRow>(`
    SELECT r.direction, r.related_linear_issue_id, r.related_identifier,
      r.related_title, r.related_url,
      CASE WHEN related.active = 1 THEN p.prefix || '-' || t.number ELSE NULL END AS task_key
    FROM linear_issue_tasks own
    JOIN linear_blocking_relations r
      ON r.linear_issue_id = own.linear_issue_id
    LEFT JOIN linear_issue_tasks related
      ON related.linear_issue_id = r.related_linear_issue_id AND related.active = 1
    LEFT JOIN tasks t ON t.id = related.task_id
    LEFT JOIN projects p ON p.id = t.project_id
    WHERE own.task_id = ?
    ORDER BY r.direction, r.related_identifier
  `);
  const countWithoutProject = db.prepare<[], { issue_count: number }>(`
    SELECT COUNT(*) AS issue_count
    FROM linear_issue_tasks
    WHERE active = 1 AND linear_project_id IS NULL
  `);
  const getSync = db.prepare<[], SyncRow>(
    "SELECT * FROM linear_sync_state WHERE id = 1",
  );
  const updateSync = db.prepare<
    [
      string | null,
      string | null,
      string | null,
      LinearSyncState["lastErrorCode"],
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
    ]
  >(`
    UPDATE linear_sync_state SET
      last_successful_sync_at = ?, last_attempt_at = ?, last_error = ?,
      last_error_code = ?, retry_at = ?, viewer_id = ?, viewer_name = ?,
      viewer_display_name = ?, api_key_fingerprint = ?
    WHERE id = 1
  `);
  const clearViewerIdentity = db.prepare(`
    UPDATE linear_sync_state SET
      viewer_id = NULL, viewer_name = NULL, viewer_display_name = NULL,
      api_key_fingerprint = NULL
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
    listTeamMappings() {
      return listTeams.all().map(teamFromRow);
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
        mapping.assignee?.id ?? null,
        mapping.assignee?.name ?? null,
        mapping.assignee?.displayName ?? null,
        mapping.assignee?.initials ?? null,
        mapping.assignee?.avatarUrl ?? null,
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
    replaceLinearProjects(projects: readonly LinearProjectCatalogEntry[]) {
      const current = listStoredProjects.all().map((row) => ({
        id: row.linear_project_id,
        name: row.name,
        icon: row.icon,
        color: row.color,
      }));
      const next = [...projects].sort((left, right) =>
        left.id.localeCompare(right.id),
      );
      if (JSON.stringify(current) === JSON.stringify(next)) return false;
      deleteProjects.run();
      for (const project of next)
        insertProject.run(
          project.id,
          project.name,
          project.icon,
          project.color,
        );
      return true;
    },
    replaceLinearProjectExecutionTargets(
      targets: readonly LinearProjectExecutionTarget[],
    ) {
      const current = listProjectExecutionTargets.all().map((row) => ({
        linearProjectId: row.linear_project_id,
        bbProjectId: row.bb_project_id,
      }));
      const next = [...targets].sort((left, right) =>
        left.linearProjectId < right.linearProjectId
          ? -1
          : left.linearProjectId > right.linearProjectId
            ? 1
            : 0,
      );
      if (JSON.stringify(current) === JSON.stringify(next)) return false;
      deleteProjectExecutionTargets.run();
      for (const target of next)
        insertProjectExecutionTarget.run(
          target.linearProjectId,
          target.bbProjectId,
        );
      return true;
    },
    listLinearProjectExecutionTargets() {
      return listProjectExecutionTargets.all().map((row) => ({
        linearProjectId: row.linear_project_id,
        bbProjectId: row.bb_project_id,
      }));
    },
    replaceLinearLabels(labels: readonly LinearLabelCatalogEntry[]) {
      deactivateLabels.run();
      for (const label of labels)
        upsertLabelCatalog.run(label.id, label.name, label.color, label.teamId);
    },
    listLinearLabelsForTeam(linearTeamId: string) {
      return listLabelsForTeam.all(linearTeamId).map((row) => ({
        id: row.linear_label_id,
        name: row.name,
        color: row.color,
        teamId: row.linear_team_id,
      }));
    },
    getLinearLabelMapping(linearLabelId: string, projectId: string) {
      const row = getLabelMapping.get(linearLabelId, projectId);
      return row
        ? {
            linearLabelId: row.linear_label_id,
            projectId: row.project_id,
            labelId: row.label_id,
          }
        : undefined;
    },
    listLinearLabelMappings(projectId: string) {
      return listLabelMappings.all(projectId).map((row) => ({
        linearLabelId: row.linear_label_id,
        projectId: row.project_id,
        labelId: row.label_id,
      }));
    },
    upsertLinearLabelMapping(mapping: LinearLabelMapping) {
      upsertLabelMapping.run(
        mapping.linearLabelId,
        mapping.projectId,
        mapping.labelId,
      );
    },
    replaceBlockingRelations(
      linearIssueId: string,
      relations: readonly Omit<LinearBlockingRelation, "taskKey">[],
    ) {
      const current = listStoredRelations.all(linearIssueId).map((row) => ({
        direction: row.direction,
        relatedLinearIssueId: row.related_linear_issue_id,
        identifier: row.related_identifier,
        title: row.related_title,
        url: row.related_url,
      }));
      const next = [...relations].sort(
        (left, right) =>
          left.direction.localeCompare(right.direction) ||
          left.relatedLinearIssueId.localeCompare(right.relatedLinearIssueId),
      );
      if (JSON.stringify(current) === JSON.stringify(next)) return false;
      deleteRelations.run(linearIssueId);
      for (const relation of next)
        insertRelation.run(
          linearIssueId,
          relation.direction,
          relation.relatedLinearIssueId,
          relation.identifier,
          relation.title,
          relation.url,
        );
      return true;
    },
    listBlockingRelationsByTask(taskId: string): LinearBlockingRelation[] {
      return listRelationsByTask.all(taskId).map((row) => ({
        direction: row.direction,
        relatedLinearIssueId: row.related_linear_issue_id,
        identifier: row.related_identifier,
        title: row.related_title,
        url: row.related_url,
        taskKey: row.task_key,
      }));
    },
    listLinearProjects() {
      return {
        projects: listProjects.all().map((row) => ({
          id: row.linear_project_id,
          name: row.name,
          icon: row.icon,
          color: row.color,
          issueCount: row.issue_count,
        })),
        withoutProjectCount: countWithoutProject.get()?.issue_count ?? 0,
      };
    },
    getSyncState(): LinearSyncState {
      const row = getSync.get();
      if (!row) throw new Error("Linear sync state is not initialized");
      return {
        viewerId: row.viewer_id,
        viewerName: row.viewer_name,
        viewerDisplayName: row.viewer_display_name,
        apiKeyFingerprint: row.api_key_fingerprint,
        lastSuccessfulSyncAt: row.last_successful_sync_at,
        lastAttemptAt: row.last_attempt_at,
        lastError: row.last_error,
        lastErrorCode: row.last_error_code,
        retryAt: row.retry_at,
      };
    },
    clearViewerIdentity() {
      clearViewerIdentity.run();
    },
    updateSyncState(state: LinearSyncState) {
      updateSync.run(
        state.lastSuccessfulSyncAt,
        state.lastAttemptAt,
        state.lastError,
        state.lastErrorCode,
        state.retryAt,
        state.viewerId,
        state.viewerName,
        state.viewerDisplayName,
        state.apiKeyFingerprint,
      );
      return this.getSyncState();
    },
  };
}

export type LinearMappingStore = ReturnType<typeof createLinearMappingStore>;
