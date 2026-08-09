import type { TasksApiStore } from "../api/index.js";
import type { TaskPriority, TaskStatus } from "../db/types.js";
import {
  DEFAULT_COLOR,
  PROJECT_PREFIX_PATTERN,
} from "../shared/project-metadata.js";
import type { LinearMappingStore } from "./store.js";
import type { LinearClient, LinearIssue } from "./types.js";
import { LinearRequestCanceled } from "./client.js";

export type LinearSyncErrorCode =
  | "LINEAR_MAPPING_ERROR"
  | "LINEAR_RATE_LIMITED"
  | "LINEAR_API_ERROR";

export interface LinearSyncStatus {
  syncing: boolean;
  viewerId: string | null;
  viewerName: string | null;
  viewerDisplayName: string | null;
  activeIssueCount: number;
  retryAt: string | null;
  lastSuccessfulSyncAt: string | null;
  lastAttemptAt: string | null;
  lastError: { code: LinearSyncErrorCode; message: string } | null;
}

interface LinearSyncCounts {
  createdProjects: number;
  createdTasks: number;
  updatedTasks: number;
  deactivatedTasks: number;
}

export type LinearSyncResult =
  | (LinearSyncCounts & { ok: true })
  | (LinearSyncCounts & {
      ok: false;
      error: { code: LinearSyncErrorCode; message: string };
    });

export interface LinearSyncService {
  sync(signal?: AbortSignal): Promise<LinearSyncResult>;
  getStatus(): LinearSyncStatus;
  rejectedCredentials(): boolean;
}

export interface LinearSyncDependencies {
  client:
    | LinearClient
    | (() => Promise<
        LinearClient | { client: LinearClient; apiKeyFingerprint: string }
      >);
  mappings: LinearMappingStore;
  store: TasksApiStore;
  listBbProjects: () => Promise<readonly { id: string; name: string }[]>;
  isCurrentSnapshot?: (snapshot: {
    apiKeyFingerprint: string;
    generation?: number;
  }) => boolean;
  publishProjectChanged?: (projectId: string) => void;
  publishTaskChanged?: (taskId: string, projectId: string) => void;
  warn?: (message: string) => void;
  now?: () => Date;
}

class LinearMappingError extends Error {
  readonly code = "LINEAR_MAPPING_ERROR";
}

class StaleLinearSnapshotError extends Error {}

function caseFoldedProjectName(name: string): string {
  return name.toLowerCase();
}

export function matchLinearProjectsToBbProjects(
  linearProjects: readonly { id: string; name: string }[],
  bbProjects: readonly { id: string; name: string }[],
): Array<{ linearProjectId: string; bbProjectId: string }> {
  const bbByName = new Map<string, Array<{ id: string }>>();
  for (const project of bbProjects) {
    const name = caseFoldedProjectName(project.name);
    const matches = bbByName.get(name) ?? [];
    matches.push(project);
    bbByName.set(name, matches);
  }
  return linearProjects
    .flatMap((project) => {
      const matches = bbByName.get(caseFoldedProjectName(project.name));
      return matches?.length === 1
        ? [{ linearProjectId: project.id, bbProjectId: matches[0]!.id }]
        : [];
    })
    .sort((left, right) =>
      left.linearProjectId < right.linearProjectId
        ? -1
        : left.linearProjectId > right.linearProjectId
          ? 1
          : 0,
    );
}

function priority(value: number): TaskPriority {
  return (
    (["none", "urgent", "high", "medium", "low"] as const)[value] ?? "none"
  );
}

const knownStates: Record<string, TaskStatus> = {
  triage: "todo",
  backlog: "backlog",
  unstarted: "todo",
  started: "in_progress",
  completed: "done",
  canceled: "canceled",
  duplicate: "canceled",
};

function issueNumber(issue: LinearIssue): number {
  const match = /^([A-Z][A-Z0-9]{0,9})-(\d+)$/.exec(issue.identifier);
  if (!match || match[1] !== issue.team.key) {
    throw new LinearMappingError(
      `Linear issue identifier ${issue.identifier} cannot be mapped safely`,
    );
  }
  const value = Number(match[2]);
  if (!Number.isSafeInteger(value) || value < 1)
    throw new LinearMappingError(
      `Linear issue identifier ${issue.identifier} has an invalid number`,
    );
  return value;
}

function safeError(error: unknown): {
  code: LinearSyncErrorCode;
  message: string;
} {
  if (error instanceof LinearMappingError)
    return { code: error.code, message: error.message };
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    ((error as { code?: string }).code === "LINEAR_RATE_LIMITED" ||
      (error as { code?: string }).code === "LINEAR_API_ERROR")
  ) {
    const candidate = error as {
      code: "LINEAR_RATE_LIMITED" | "LINEAR_API_ERROR";
      message?: string;
    };
    return {
      code: candidate.code,
      message: candidate.message ?? "Linear synchronization failed",
    };
  }
  return { code: "LINEAR_API_ERROR", message: "Linear synchronization failed" };
}

function diagnosticError(error: unknown): string {
  if (!(error instanceof Error)) return "non-error rejection";
  const code =
    "code" in error && typeof error.code === "string" ? ` (${error.code})` : "";
  return `${error.name}${code}`;
}

export function createLinearSyncService(
  deps: LinearSyncDependencies,
): LinearSyncService {
  let flight: Promise<LinearSyncResult> | null = null;
  let syncing = false;
  const warnedStateIds = new Set<string>();
  let volatileError: LinearSyncStatus["lastError"] = null;
  let activeIssueCount = 0;
  let credentialsRejected = false;
  const now = () => (deps.now ?? (() => new Date()))().toISOString();

  const mapState = (issue: LinearIssue): TaskStatus => {
    const mapped = knownStates[issue.state.type];
    if (mapped) return mapped;
    if (!warnedStateIds.has(issue.state.id)) {
      warnedStateIds.add(issue.state.id);
      deps.warn?.(
        `Unknown Linear workflow state ${issue.state.id}; using backlog`,
      );
    }
    return "backlog";
  };

  function validateSnapshot(issues: readonly LinearIssue[]): void {
    const ids = new Set<string>();
    for (const issue of issues) {
      if (ids.has(issue.id))
        throw new LinearMappingError(
          `Linear returned duplicate issue ${issue.id}`,
        );
      ids.add(issue.id);
      if (!PROJECT_PREFIX_PATTERN.test(issue.team.key))
        throw new LinearMappingError(
          `Linear team key ${issue.team.key} is not a valid Tasks prefix`,
        );
      issueNumber(issue);
    }
    const teams = new Map(issues.map((issue) => [issue.team.id, issue.team]));
    for (const team of teams.values()) {
      const mapped = deps.mappings.getTeamMapping(team.id);
      const conflict = deps.store.tasks
        .listProjects()
        .find(
          (project) =>
            project.prefix.toLowerCase() === team.key.toLowerCase() &&
            project.id !== mapped?.projectId,
        );
      if (conflict)
        throw new LinearMappingError(
          `Tasks project prefix ${team.key} is already in use`,
        );
      if (mapped && !deps.store.tasks.getProject(mapped.projectId))
        throw new LinearMappingError(
          `Mapped Tasks project for Linear team ${team.key} is missing`,
        );
      const mappedProject = mapped
        ? deps.store.tasks.getProject(mapped.projectId)
        : undefined;
      if (mapped && mappedProject && mappedProject.prefix !== mapped.teamKey)
        throw new LinearMappingError(
          `Mapped Tasks project prefix ${mappedProject.prefix} differs from Linear team key ${mapped.teamKey}`,
        );
    }
  }

  async function run(signal?: AbortSignal): Promise<LinearSyncResult> {
    const attemptAt = now();
    let runtime:
      | { client: LinearClient; apiKeyFingerprint: string; generation?: number }
      | undefined;
    try {
      const selected =
        typeof deps.client === "function" ? await deps.client() : deps.client;
      runtime =
        "client" in selected
          ? selected
          : { client: selected, apiKeyFingerprint: "static" };
      const currentRuntime = runtime;
      const { client } = currentRuntime;
      // All network work and all validation happen before the first mutation.
      const assigned = await client.viewerAssignedIssues(signal);
      const projects = await client.projects(signal);
      const [projectIssues, labels] = await Promise.all([
        client.activeProjectIssues(
          projects.map((project) => project.id),
          signal,
        ),
        client.issueLabels(signal),
      ]);
      const issues = [
        ...new Map(
          [...assigned.issues, ...projectIssues].map((issue) => [
            issue.id,
            issue,
          ]),
        ).values(),
      ];
      const blockingRelations = await client.blockingRelationsByIssueIds(
        issues.map((issue) => issue.id),
        signal,
      );
      const blockingByIssue = new Map(
        blockingRelations.map((entry) => [entry.linearIssueId, entry]),
      );
      validateSnapshot(issues);
      const activeIds = new Set(issues.map((issue) => issue.id));
      const missing = deps.mappings
        .listActiveIssueMappings()
        .filter((mapping) => !activeIds.has(mapping.linearIssueId));
      const reconciled = missing.length
        ? await client.issuesByIds(
            missing.map((mapping) => mapping.linearIssueId),
            signal,
          )
        : [];
      const reconciledById = new Map(
        reconciled.map((issue) => [issue.id, issue]),
      );
      const bbProjects = await deps.listBbProjects();
      const linearProjectTargets = matchLinearProjectsToBbProjects(
        projects,
        bbProjects,
      );

      if (!deps.isCurrentSnapshot?.(currentRuntime) && deps.isCurrentSnapshot)
        throw new StaleLinearSnapshotError();
      activeIssueCount = issues.length;

      const changedProjects: string[] = [];
      const changedTasks = new Map<string, string>();
      let createdProjects = 0,
        createdTasks = 0,
        updatedTasks = 0,
        deactivatedTasks = 0;
      deps.store.transaction(() => {
        const previousExecutionTargets =
          deps.mappings.listLinearProjectExecutionTargets();
        deps.mappings.replaceLinearProjects(projects);
        deps.mappings.replaceLinearProjectExecutionTargets(
          linearProjectTargets,
        );
        const executionTargetsChanged =
          JSON.stringify(previousExecutionTargets) !==
          JSON.stringify(linearProjectTargets);
        if (executionTargetsChanged) {
          for (const mapping of deps.mappings.listActiveIssueMappings()) {
            const task = deps.store.tasks.getTask(mapping.taskId);
            if (task) changedTasks.set(task.id, task.projectId);
          }
        }
        deps.mappings.replaceLinearLabels(
          labels.map((label) => ({
            id: label.id,
            name: label.name,
            color: label.color,
            teamId: label.team?.id ?? null,
          })),
        );
        const teams = new Map(
          issues.map((issue) => [issue.team.id, issue.team]),
        );
        for (const team of teams.values()) {
          let mapping = deps.mappings.getTeamMapping(team.id);
          if (!mapping) {
            const project = deps.store.tasks.createProject({
              name: team.name,
              prefix: team.key,
              color: DEFAULT_COLOR,
            });
            mapping = deps.mappings.upsertTeamMapping({
              linearTeamId: team.id,
              projectId: project.id,
              teamKey: team.key,
              teamName: team.name,
            });
            changedProjects.push(project.id);
            createdProjects++;
          } else if (mapping.teamKey !== team.key) {
            // Prefix changes are deliberately not silently applied; validation guarantees the current key is free.
            throw new LinearMappingError(
              `Linear team ${team.name} changed its key; remapping is required`,
            );
          } else if (mapping.teamName !== team.name) {
            deps.store.tasks.updateProject(mapping.projectId, {
              name: team.name,
            });
            deps.mappings.upsertTeamMapping({
              linearTeamId: team.id,
              projectId: mapping.projectId,
              teamKey: team.key,
              teamName: team.name,
            });
            changedProjects.push(mapping.projectId);
          }
        }

        for (const team of deps.mappings.listTeamMappings()) {
          const projectId = team.projectId;
          const available = deps.mappings.listLinearLabelsForTeam(
            team.linearTeamId,
          );
          const desired = new Set(available.map((label) => label.id));
          const localByName = new Map(
            deps.store.tasks
              .listLabels(projectId)
              .map((label) => [label.name.toLocaleLowerCase(), label]),
          );
          for (const label of available) {
            const existingMapping = deps.mappings.getLinearLabelMapping(
              label.id,
              projectId,
            );
            let local = existingMapping
              ? deps.store.tasks.getLabel(existingMapping.labelId)
              : localByName.get(label.name.toLocaleLowerCase());
            if (!local) {
              local = deps.store.tasks.createLabel({
                projectId,
                name: label.name,
                color: label.color,
              });
              localByName.set(label.name.toLocaleLowerCase(), local);
              changedProjects.push(projectId);
            } else if (
              local.name !== label.name ||
              local.color.toLocaleLowerCase() !==
                label.color.toLocaleLowerCase()
            ) {
              local = deps.store.tasks.updateLabel(local.id, {
                name: label.name,
                color: label.color,
              });
              changedProjects.push(projectId);
            }
            deps.mappings.upsertLinearLabelMapping({
              linearLabelId: label.id,
              projectId,
              labelId: local.id,
            });
          }
          for (const mapping of deps.mappings.listLinearLabelMappings(
            projectId,
          )) {
            if (desired.has(mapping.linearLabelId)) continue;
            if (deps.store.tasks.deleteLabel(mapping.labelId))
              changedProjects.push(projectId);
          }
        }

        for (const issue of issues) {
          const team = deps.mappings.getTeamMapping(issue.team.id)!;
          let mapping = deps.mappings.getActiveIssueMapping(issue.id);
          if (mapping && mapping.linearTeamId !== issue.team.id) {
            deps.mappings.setIssueMappingActive(mapping.taskId, false);
            mapping = undefined;
          }
          mapping ??= deps.mappings.getIssueMappingForTeam(
            issue.id,
            issue.team.id,
          );
          let task = mapping
            ? deps.store.tasks.getTask(mapping.taskId)
            : undefined;
          if (!task) {
            task = deps.store.tasks.createTask({
              projectId: team.projectId,
              number: issueNumber(issue),
              title: issue.title,
              description: issue.description ?? "",
              status: mapState(issue),
              priority: priority(issue.priority),
              dueDate: issue.dueDate,
            });
            createdTasks++;
            changedTasks.set(task.id, task.projectId);
          } else if (mapping!.linearUpdatedAt !== issue.updatedAt) {
            const update = deps.store.tasks.updateTaskIfChanged(task.id, {
              title: issue.title,
              description: issue.description ?? "",
              priority: priority(issue.priority),
              dueDate: issue.dueDate,
              ...(mapping!.linearStateId === issue.state.id
                ? {}
                : { status: mapState(issue) }),
            });
            if (update.changed) {
              updatedTasks++;
              changedTasks.set(task.id, task.projectId);
            }
          }
          const assigneeChanged =
            mapping !== undefined &&
            JSON.stringify(mapping.assignee) !== JSON.stringify(issue.assignee);
          const linearProjectChanged =
            mapping !== undefined &&
            mapping.linearProjectId !== (issue.project?.id ?? null);
          deps.mappings.upsertIssueMapping({
            linearIssueId: issue.id,
            taskId: task.id,
            linearTeamId: issue.team.id,
            identifier: issue.identifier,
            url: issue.url,
            linearStateId: issue.state.id,
            linearUpdatedAt: issue.updatedAt,
            linearProjectId: issue.project?.id ?? null,
            linearProjectName: issue.project?.name ?? null,
            active: true,
            assignee: issue.assignee,
          });
          if (assigneeChanged || linearProjectChanged)
            changedTasks.set(task.id, task.projectId);
          const desiredLabelIds = issue.labelIds.map((linearLabelId) => {
            const labelMapping = deps.mappings.getLinearLabelMapping(
              linearLabelId,
              team.projectId,
            );
            if (!labelMapping)
              throw new LinearMappingError(
                `Linear label ${linearLabelId} is not available to team ${issue.team.key}`,
              );
            return labelMapping.labelId;
          });
          const currentLabelIds = deps.store.tasks
            .listTaskLabels(task.id)
            .map((link) => link.labelId);
          const desiredLabelSet = new Set(desiredLabelIds);
          const currentLabelSet = new Set(currentLabelIds);
          let labelsChanged = currentLabelIds.length !== desiredLabelIds.length;
          for (const labelId of currentLabelIds) {
            if (!desiredLabelSet.has(labelId)) {
              deps.store.tasks.removeTaskLabel(task.id, labelId);
              labelsChanged = true;
            }
          }
          for (const labelId of desiredLabelIds) {
            if (!currentLabelSet.has(labelId)) {
              deps.store.tasks.addTaskLabel(task.id, labelId);
              labelsChanged = true;
            }
          }
          if (labelsChanged) changedTasks.set(task.id, task.projectId);
          const issueBlocking = blockingByIssue.get(issue.id);
          const relationsChanged = deps.mappings.replaceBlockingRelations(
            issue.id,
            [
              ...(issueBlocking?.blocks ?? []).map((related) => ({
                direction: "blocks" as const,
                relatedLinearIssueId: related.id,
                identifier: related.identifier,
                title: related.title,
                url: related.url,
              })),
              ...(issueBlocking?.blockedBy ?? []).map((related) => ({
                direction: "blocked_by" as const,
                relatedLinearIssueId: related.id,
                identifier: related.identifier,
                title: related.title,
                url: related.url,
              })),
            ],
          );
          if (relationsChanged) changedTasks.set(task.id, task.projectId);
        }

        for (const mapping of missing) {
          const issue = reconciledById.get(mapping.linearIssueId);
          const task = deps.store.tasks.getTask(mapping.taskId);
          let terminal: TaskStatus | undefined;
          if (issue?.state.type === "completed") terminal = "done";
          else if (
            issue?.state.type === "canceled" ||
            issue?.state.type === "duplicate"
          )
            terminal = "canceled";
          if (terminal && task) {
            const update = deps.store.tasks.updateTaskIfChanged(task.id, {
              status: terminal,
            });
            if (update.changed) {
              updatedTasks++;
              changedTasks.set(task.id, task.projectId);
            }
          }
          // Missing lookup results are not evidence of deletion. Only an observed archived/unassigned issue is inactive.
          if (
            issue &&
            (terminal !== undefined ||
              issue.archivedAt !== null ||
              issue.assignee?.id !== assigned.viewerId)
          ) {
            deps.mappings.upsertIssueMapping({
              ...mapping,
              linearStateId: issue.state.id,
              linearUpdatedAt: issue.updatedAt,
              linearProjectId: issue.project?.id ?? null,
              linearProjectName: issue.project?.name ?? null,
              active: false,
              assignee: issue.assignee,
            });
            if (task) changedTasks.set(task.id, task.projectId);
            deactivatedTasks++;
          }
        }
        deps.mappings.updateSyncState({
          viewerId: assigned.viewerId,
          viewerName: assigned.viewerName,
          viewerDisplayName: assigned.viewerDisplayName,
          apiKeyFingerprint: currentRuntime.apiKeyFingerprint,
          lastAttemptAt: attemptAt,
          lastSuccessfulSyncAt: attemptAt,
          lastError: null,
          lastErrorCode: null,
          retryAt: null,
        });
      });
      volatileError = null;
      credentialsRejected = false;
      for (const id of changedProjects) deps.publishProjectChanged?.(id);
      for (const [taskId, projectId] of changedTasks)
        deps.publishTaskChanged?.(taskId, projectId);
      return {
        ok: true,
        createdProjects,
        createdTasks,
        updatedTasks,
        deactivatedTasks,
      };
    } catch (cause) {
      if (
        cause instanceof StaleLinearSnapshotError ||
        (runtime && deps.isCurrentSnapshot && !deps.isCurrentSnapshot(runtime))
      ) {
        return {
          ok: false,
          createdProjects: 0,
          createdTasks: 0,
          updatedTasks: 0,
          deactivatedTasks: 0,
          error: {
            code: "LINEAR_API_ERROR",
            message: "Linear credentials changed during synchronization",
          },
        };
      }
      if (cause instanceof LinearRequestCanceled) throw cause;
      deps.warn?.(`Linear sync internal failure: ${diagnosticError(cause)}`);
      credentialsRejected =
        typeof cause === "object" &&
        cause !== null &&
        "rejectedCredentials" in cause &&
        cause.rejectedCredentials === true;
      const error = safeError(cause);
      volatileError = error;
      const previous = deps.mappings.getSyncState();
      deps.store.transaction(() =>
        deps.mappings.updateSyncState({
          ...previous,
          lastAttemptAt: attemptAt,
          lastError: error.message,
          lastErrorCode: error.code,
          retryAt:
            error.code === "LINEAR_RATE_LIMITED" &&
            typeof cause === "object" &&
            cause !== null &&
            "retryAt" in cause
              ? ((cause as { retryAt?: Date }).retryAt?.toISOString() ?? null)
              : null,
        }),
      );
      return {
        ok: false,
        createdProjects: 0,
        createdTasks: 0,
        updatedTasks: 0,
        deactivatedTasks: 0,
        error,
      };
    }
  }

  return {
    sync(signal) {
      if (flight) return flight;
      syncing = true;
      flight = run(signal).finally(() => {
        syncing = false;
        flight = null;
      });
      return flight;
    },
    getStatus() {
      const state = deps.mappings.getSyncState();
      return {
        syncing,
        viewerId: state.viewerId,
        viewerName: state.viewerName,
        viewerDisplayName: state.viewerDisplayName,
        activeIssueCount,
        retryAt: state.retryAt,
        lastSuccessfulSyncAt: state.lastSuccessfulSyncAt,
        lastAttemptAt: state.lastAttemptAt,
        lastError:
          volatileError ??
          (state.lastError
            ? {
                code: state.lastErrorCode ?? "LINEAR_API_ERROR",
                message: state.lastError,
              }
            : null),
      };
    },
    rejectedCredentials: () => credentialsRejected,
  };
}
