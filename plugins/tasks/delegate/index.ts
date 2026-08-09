import type { BbPluginApi, PluginRpcHandlers } from "@bb/plugin-sdk";
import { z } from "zod";
import type {
  Attachment,
  Comment,
  Preset,
  Project,
  Task,
  TasksStore,
  TaskThreadLiveStatus,
} from "../db";
import type { TasksApiStore } from "../api";
import {
  LinearMutationError,
  LinearViewerChangedError,
  type LinearMutationBridge,
} from "../linear/mutations";
import {
  presetPermissionModeSchema,
  type CommentsChangedEvent,
  type TasksChangedEvent,
  type ThreadsChangedEvent,
} from "../shared/contract";
import { delegationRpcContract } from "./contract";

const MAX_DELEGATED_THREAD_TITLE_LENGTH = 120;
const SYSTEM_AUTHOR_NAME = "Tasks";
const MANUAL_PRESET_NAME = "Attached";

const presetExecutionSchema = z
  .object({
    providerId: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningLevel: z.enum([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "ultracode",
      "max",
      "ultra",
    ]),
    permissionMode: presetPermissionModeSchema,
  })
  .strict();

export type DelegationErrorCode =
  | "project_not_linked"
  | "spawn_target_invalid"
  | "inactive_mapping";

export class DelegationError extends Error {
  constructor(
    readonly code: DelegationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DelegationError";
  }
}

export interface SeedPromptInput {
  task: Task;
  project: Project;
  subtasks: readonly Task[];
  attachments: readonly Pick<Attachment, "id" | "fileName">[];
  recentComments: readonly Comment[];
  presetInstructions: string;
  extraInstructions?: string;
  executionTarget?: {
    bbProjectId: string;
    source: "task" | "linear_project" | "tracker_project";
  };
}

type DelegateManyResult = z.infer<
  typeof delegationRpcContract.delegateMany.output
>["results"][number];

interface PreparedDelegation {
  task: Task;
  project: Project;
  preset: Preset | null;
  bbProjectId: string;
  targetSource: "task" | "linear_project" | "tracker_project";
  environment: SpawnEnvironment | null;
  execution: z.infer<typeof presetExecutionSchema> | null;
  prompt: string | null;
  title: string;
}

function markdownSection(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
}

function formatSubtasks(subtasks: readonly Task[]): string {
  if (subtasks.length === 0) return "None.";
  return subtasks
    .map((subtask) => `- ${subtask.key} · ${subtask.title} (${subtask.status})`)
    .join("\n");
}

function formatAttachments(
  attachments: readonly Pick<Attachment, "id" | "fileName">[],
): string {
  if (attachments.length === 0) return "None.";
  return attachments
    .map(
      (attachment) =>
        `- ${attachment.fileName} · ${attachment.id}\n` +
        `  Fetch with: bb tasks attachment get ${attachment.id} --out <path>`,
    )
    .join("\n");
}

function formatComments(comments: readonly Comment[]): string {
  if (comments.length === 0) return "None.";
  return comments
    .map(
      (comment) =>
        `### ${comment.authorName} · ${comment.kind} · ${comment.createdAt}\n\n${comment.body}`,
    )
    .join("\n\n");
}

export function buildSeedPrompt(input: SeedPromptInput): string {
  const sections = [
    `# ${input.task.key} · ${input.task.title}`,
    markdownSection(
      "Description",
      input.task.description.trim() || "No description provided.",
    ),
    markdownSection(
      "Project context",
      `- Name: ${input.project.name}\n- BB execution project: ${input.executionTarget?.bbProjectId ?? input.project.linkedBbProjectId ?? "Not linked"}\n- Target source: ${input.executionTarget?.source ?? "tracker_project"}`,
    ),
    markdownSection("Sub-tasks", formatSubtasks(input.subtasks)),
    markdownSection("Attachments", formatAttachments(input.attachments)),
    markdownSection("Recent comments", formatComments(input.recentComments)),
    markdownSection(
      "Report-back contract",
      `You are working on task ${input.task.key}. Use the bb tasks CLI: comment substantive updates (bb tasks comment ${input.task.key} --body ...), attach result artifacts, set status when done (bb tasks update ${input.task.key} --status in_review) or explain blockage in a comment. Your thread is already attached to the task.`,
    ),
  ];

  if (input.presetInstructions.trim()) {
    sections.push(
      markdownSection("Preset instructions", input.presetInstructions.trim()),
    );
  }
  if (input.extraInstructions?.trim()) {
    sections.push(
      markdownSection(
        "Additional instructions",
        input.extraInstructions.trim(),
      ),
    );
  }

  return `${sections.join("\n\n")}\n`;
}

function delegatedThreadTitle(task: Task): string {
  return `${task.key} · ${task.title}`.slice(
    0,
    MAX_DELEGATED_THREAD_TITLE_LENGTH,
  );
}

function requireTask(store: TasksStore, taskId: string): Task {
  const task = store.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task;
}

function requireProject(store: TasksStore, projectId: string): Project {
  const project = store.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return project;
}

function requirePreset(store: TasksStore, presetId: string): Preset {
  const preset = store.getPreset(presetId);
  if (!preset) throw new Error(`Preset not found: ${presetId}`);
  return preset;
}

function requireLinkedBbProject(project: Project): string {
  if (project.linkedBbProjectId) return project.linkedBbProjectId;
  throw new DelegationError(
    "project_not_linked",
    `Task project "${project.name}" is not linked to a bb project`,
  );
}

function collectAttachments(
  store: TasksStore,
  taskId: string,
  comments: readonly Comment[],
): Attachment[] {
  const attachments = new Map<string, Attachment>();
  for (const attachment of store.listAttachmentsForTask(taskId)) {
    attachments.set(attachment.id, attachment);
  }
  for (const comment of comments) {
    for (const attachment of store.listAttachmentsForComment(comment.id)) {
      attachments.set(attachment.id, attachment);
    }
  }
  return [...attachments.values()];
}

type SpawnEnvironment = Parameters<
  BbPluginApi["sdk"]["threads"]["spawn"]
>[0]["environment"];

async function presetSpawnEnvironment(
  bb: BbPluginApi,
  preset: Preset,
): Promise<SpawnEnvironment> {
  if (preset.environmentKind === "project-default") {
    return { type: "project-default" };
  }

  const hostId =
    preset.machineId ?? (await bb.sdk.system.config()).primaryHostId;
  if (hostId === null) {
    throw new DelegationError(
      "spawn_target_invalid",
      "Could not create a worktree because BB has no default machine",
    );
  }
  return {
    type: "host",
    hostId,
    workspace: {
      type: "managed-worktree",
      baseBranch:
        preset.baseBranch === null
          ? { kind: "default" }
          : { kind: "named", name: preset.baseBranch },
    },
  };
}

function isBbHttpError(
  error: unknown,
): error is Error & { code: string | null; status: number } {
  return (
    error instanceof Error &&
    "code" in error &&
    (typeof error.code === "string" || error.code === null) &&
    "status" in error &&
    typeof error.status === "number"
  );
}

const SPAWN_TARGET_ERROR_CODES = new Set([
  "host_not_found",
  "host_unavailable",
  "invalid_request",
  "project_unavailable",
  "unsupported_host",
  "workspace_unavailable",
]);

function mapSpawnTargetError(error: unknown, preset: Preset): never {
  if (
    preset.environmentKind === "new-worktree" &&
    isBbHttpError(error) &&
    error.code !== null &&
    SPAWN_TARGET_ERROR_CODES.has(error.code)
  ) {
    const machine = preset.machineId ?? "the default machine";
    const branch = preset.baseBranch ?? "the default branch";
    const detail = error.message.replace(/^HTTP \d+:\s*/u, "");
    throw new DelegationError(
      "spawn_target_invalid",
      `Could not create a worktree on ${machine} from ${branch}: ${detail}`,
    );
  }
  throw error;
}

export function createSystemComment(
  store: TasksStore,
  input: {
    taskId: string;
    presetName: string;
    threadId: string;
    body: string;
  },
): void {
  store.createComment({
    taskId: input.taskId,
    kind: "system",
    authorName: SYSTEM_AUTHOR_NAME,
    presetName: input.presetName,
    threadId: input.threadId,
    body: input.body,
    notifiedCount: 0,
  });
}

export function publishThreadsChanged(bb: BbPluginApi, taskId: string): void {
  const payload: ThreadsChangedEvent = { taskId };
  bb.realtime.publish("threads:changed", payload);
}

function publishTasksChanged(
  bb: BbPluginApi,
  taskId: string,
  projectId: string,
): void {
  const payload: TasksChangedEvent = { taskId, projectId };
  bb.realtime.publish("tasks:changed", payload);
}

export function publishCommentsChanged(bb: BbPluginApi, taskId: string): void {
  const payload: CommentsChangedEvent = { taskId };
  bb.realtime.publish("comments:changed", payload);
}

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

function taskThreadLiveStatus(thread: SdkThread): TaskThreadLiveStatus {
  if (thread.deletedAt != null) return "completed";
  switch (thread.status) {
    case "starting":
      return "starting";
    case "active":
    case "stopping":
      return "working";
    case "idle":
      return "idle";
    case "error":
      return "failed";
  }
}

export function handlers(
  bb: BbPluginApi,
  store: TasksApiStore,
  mutations?: LinearMutationBridge,
): PluginRpcHandlers<typeof delegationRpcContract> {
  const invocationFlights = new Map<
    string,
    { fingerprint: string; promise: Promise<{ results: DelegateManyResult[] }> }
  >();
  const preflight = async (input: {
    taskId: string;
    presetId?: string;
    bbProjectId?: string;
    start: boolean;
    extraInstructions?: string;
    availableProjectIds: ReadonlySet<string>;
  }): Promise<PreparedDelegation> => {
    const task = requireTask(store.tasks, input.taskId);
    const project = requireProject(store.tasks, task.projectId);
    const source = store.linearSources([task.id]).get(task.id);
    if (source && !source.active)
      throw new DelegationError(
        "inactive_mapping",
        "This task has an inactive historical Linear mapping",
      );
    const resolvedTarget = store
      .resolvedExecutionTargets([task.id])
      .get(task.id);
    const bbProjectId =
      input.bbProjectId ??
      resolvedTarget?.bbProjectId ??
      requireLinkedBbProject(project);
    const targetSource = input.bbProjectId
      ? "task"
      : (resolvedTarget?.source ?? "tracker_project");
    if (!input.availableProjectIds.has(bbProjectId))
      throw new DelegationError(
        "spawn_target_invalid",
        `BB project is unavailable: ${bbProjectId}`,
      );
    if (!input.start) {
      return {
        task,
        project,
        preset: null,
        bbProjectId,
        targetSource,
        environment: null,
        execution: null,
        prompt: null,
        title: delegatedThreadTitle(task),
      };
    }
    if (!input.presetId)
      throw new Error("Preset not found: a preset is required when starting");
    const preset = requirePreset(store.tasks, input.presetId);
    const execution = presetExecutionSchema.parse({
      providerId: preset.providerId,
      model: preset.modelId,
      reasoningLevel: preset.reasoningLevel,
      permissionMode: preset.permissionMode,
    });
    const environment = await presetSpawnEnvironment(bb, preset);
    const comments = store.tasks.listComments(task.id);
    return {
      task,
      project,
      preset,
      bbProjectId,
      targetSource,
      environment,
      execution,
      title: delegatedThreadTitle(task),
      prompt: buildSeedPrompt({
        task,
        project,
        subtasks: store.tasks.listSubtasks(task.id),
        attachments: collectAttachments(store.tasks, task.id, comments),
        recentComments: comments.slice(-5),
        presetInstructions: preset.instructions,
        extraInstructions: input.extraInstructions,
        executionTarget: {
          bbProjectId,
          source: targetSource,
        },
      }),
    };
  };

  const delegatePrepared = async (
    prepared: PreparedDelegation,
    requestedTarget?: string,
    expectedViewerId?: string | null,
  ) => {
    const claim = await mutations?.claimTask(
      prepared.task.id,
      expectedViewerId,
    );
    if (claim?.claimed)
      publishTasksChanged(bb, prepared.task.id, prepared.task.projectId);
    if (requestedTarget) {
      store.setExecutionTarget(prepared.task.id, requestedTarget);
      publishTasksChanged(bb, prepared.task.id, prepared.task.projectId);
    }
    if (
      !prepared.preset ||
      !prepared.environment ||
      !prepared.execution ||
      !prepared.prompt
    )
      return { threadId: undefined, claimed: claim?.claimed ?? false };
    const thread = await bb.sdk.threads
      .spawn({
        projectId: prepared.bbProjectId,
        environment: prepared.environment,
        providerId: prepared.execution.providerId,
        model: prepared.execution.model,
        reasoningLevel: prepared.execution.reasoningLevel,
        permissionMode: prepared.execution.permissionMode,
        title: prepared.title,
        prompt: prepared.prompt,
      })
      .catch((error: unknown) => mapSpawnTargetError(error, prepared.preset!));
    const taskThread = store.transaction(() => {
      const attached = store.tasks.upsertTaskThread({
        taskId: prepared.task.id,
        threadId: thread.id,
        presetName: prepared.preset!.name,
        title: prepared.title,
        liveStatus: "starting",
      });
      createSystemComment(store.tasks, {
        taskId: prepared.task.id,
        presetName: prepared.preset!.name,
        threadId: thread.id,
        body: `Dispatched to ${prepared.preset!.name}`,
      });
      return attached;
    });
    if (prepared.task.status === "backlog" || prepared.task.status === "todo") {
      try {
        const mutation = await mutations?.prepareTaskMutation(
          prepared.task,
          { status: "in_progress" },
          "delegation",
        );
        store.transaction(() => {
          mutation?.commit(store.tasks) ??
            store.tasks.updateTask(prepared.task.id, { status: "in_progress" });
          createSystemComment(store.tasks, {
            taskId: prepared.task.id,
            presetName: prepared.preset!.name,
            threadId: thread.id,
            body: `Status changed to In Progress · dispatched to ${prepared.preset!.name}`,
          });
        });
      } catch (error) {
        if (!(error instanceof LinearMutationError)) throw error;
        mutations?.recordSyncDiagnostic(
          error.code === "linear_rate_limited"
            ? "LINEAR_RATE_LIMITED"
            : "LINEAR_MAPPING_ERROR",
          "A delegated thread was attached, but its mapped Linear status could not be updated. Reconcile the mapping and retry synchronization.",
          error.retryAt,
        );
        createSystemComment(store.tasks, {
          taskId: prepared.task.id,
          presetName: prepared.preset!.name,
          threadId: thread.id,
          body: "The thread was dispatched, but Linear rejected the status change. The task status was not changed.",
        });
      }
    }
    try {
      const current = await bb.sdk.threads.get({ threadId: thread.id });
      const status = taskThreadLiveStatus(current);
      if (status !== taskThread.liveStatus)
        store.tasks.updateTaskThreadStatus(taskThread.id, status);
    } catch (error) {
      bb.log.warn(
        `Could not read delegated thread ${thread.id} after attach: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    publishThreadsChanged(bb, prepared.task.id);
    publishTasksChanged(bb, prepared.task.id, prepared.task.projectId);
    publishCommentsChanged(bb, prepared.task.id);
    return { threadId: thread.id, claimed: claim?.claimed ?? false };
  };
  return {
    async delegate(input) {
      const task = requireTask(store.tasks, input.taskId);
      const project = requireProject(store.tasks, task.projectId);
      if (!store.resolvedExecutionTargets([task.id]).get(task.id))
        requireLinkedBbProject(project);
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      const prepared = await preflight({
        taskId: input.taskId,
        presetId: input.presetId,
        start: true,
        extraInstructions: input.extraInstructions,
        availableProjectIds: new Set(projects.map((project) => project.id)),
      });
      const result = await delegatePrepared(prepared);
      if (!result.threadId)
        throw new Error("Delegation did not spawn a thread");
      return { threadId: result.threadId };
    },

    async delegateMany(input) {
      const fingerprint = JSON.stringify({
        taskIds: input.taskIds,
        presetId: input.presetId ?? null,
        bbProjectId: input.bbProjectId ?? null,
        expectedViewerId: input.expectedViewerId,
        start: input.start,
        extraInstructions: input.extraInstructions ?? null,
      });
      const active = invocationFlights.get(input.invocationId);
      if (active) {
        if (active.fingerprint !== fingerprint)
          throw new Error(
            "invocationId was already used with a different request",
          );
        return active.promise;
      }
      const flight = (async () => {
        store.pruneDelegationInvocations();
        const replay = store.getDelegationInvocation(input.invocationId);
        if (replay) {
          if (replay.requestFingerprint !== fingerprint)
            throw new Error(
              "invocationId was already used with a different request",
            );
          return delegationRpcContract.delegateMany.output.parse(
            JSON.parse(replay.outcomesJson),
          );
        }
        const results: DelegateManyResult[] = [];
        const projects = await bb.sdk.projects.list({ includePersonal: true });
        const availableProjectIds = new Set(
          projects.map((project) => project.id),
        );
        const prepared = new Map<string, PreparedDelegation>();
        // Complete local preflight is deliberately finished for the entire batch
        // before the first ownership mutation is allowed to run.
        for (const taskId of input.taskIds) {
          try {
            prepared.set(
              taskId,
              await preflight({
                taskId,
                presetId: input.presetId,
                bbProjectId: input.bbProjectId,
                start: input.start,
                extraInstructions: input.extraInstructions,
                availableProjectIds,
              }),
            );
          } catch (error) {
            const code =
              error instanceof DelegationError
                ? error.code
                : error instanceof Error &&
                    error.message.startsWith("Task not found")
                  ? "task_not_found"
                  : error instanceof Error &&
                      error.message.startsWith("Preset not found")
                    ? "preset_not_found"
                    : "spawn_target_invalid";
            results[input.taskIds.indexOf(taskId)] = {
              ok: false,
              taskId,
              error: {
                code: code as
                  | "task_not_found"
                  | "preset_not_found"
                  | "project_not_linked"
                  | "spawn_target_invalid"
                  | "inactive_mapping",
                message:
                  error instanceof Error ? error.message : "Preflight failed",
              },
            };
          }
        }
        let cursor = 0;
        let rateLimited: { retryAt?: string } | undefined;
        const worker = async () => {
          while (true) {
            const index = cursor++;
            const taskId = input.taskIds[index];
            if (!taskId) return;
            const item = prepared.get(taskId);
            // A local preflight result is authoritative. Do not overwrite it
            // when another worker subsequently observes a Linear rate limit.
            if (!item) continue;
            if (rateLimited) {
              results[index] = {
                ok: false,
                taskId,
                error: {
                  code: "rate_limited",
                  message: "Linear is rate limited",
                  ...(rateLimited.retryAt
                    ? { retryAt: rateLimited.retryAt }
                    : {}),
                },
              };
              continue;
            }
            try {
              const value = await delegatePrepared(
                item,
                input.bbProjectId,
                input.expectedViewerId,
              );
              results[index] = {
                ok: true,
                taskId,
                ...(value.threadId ? { threadId: value.threadId } : {}),
                claimed: value.claimed,
              };
            } catch (error) {
              const retryAt =
                error instanceof LinearMutationError &&
                error.code === "linear_rate_limited"
                  ? error.retryAt
                  : undefined;
              const observedRateLimit =
                error instanceof LinearMutationError &&
                error.code === "linear_rate_limited";
              if (observedRateLimit)
                rateLimited = { ...(retryAt ? { retryAt } : {}) };
              const code = observedRateLimit
                ? "rate_limited"
                : error instanceof LinearViewerChangedError
                  ? "viewer_changed"
                  : error instanceof DelegationError
                    ? error.code
                    : error instanceof LinearMutationError
                      ? error.code === "inactive_mapping"
                        ? "inactive_mapping"
                        : "linear_write_failed"
                      : error instanceof Error &&
                          error.message.startsWith("Task not found")
                        ? "task_not_found"
                        : error instanceof Error &&
                            error.message.startsWith("Preset not found")
                          ? "preset_not_found"
                          : "spawn_failed";
              results[index] = {
                ok: false,
                taskId,
                error: {
                  code,
                  message:
                    error instanceof Error
                      ? error.message
                      : "Delegation failed",
                  ...(retryAt ? { retryAt } : {}),
                },
              };
            }
          }
        };
        await Promise.all([worker(), worker(), worker()]);
        const output = { results };
        store.saveDelegationInvocation(
          input.invocationId,
          input.start ? (input.presetId ?? null) : null,
          fingerprint,
          JSON.stringify(output),
        );
        return output;
      })();
      invocationFlights.set(input.invocationId, {
        fingerprint,
        promise: flight,
      });
      try {
        return await flight;
      } finally {
        if (invocationFlights.get(input.invocationId)?.promise === flight)
          invocationFlights.delete(input.invocationId);
      }
    },

    async executionTargetsList(input) {
      const tasks = input.taskIds.map((taskId) =>
        requireTask(store.tasks, taskId),
      );
      const targets = store.resolvedExecutionTargets(input.taskIds);
      return {
        results: tasks.map((task) => ({
          taskId: task.id,
          target: targets.get(task.id) ?? null,
        })),
      };
    },

    async executionTargetsSet(input) {
      type SetResult = z.infer<
        typeof delegationRpcContract.executionTargetsSet.output
      >["results"][number];
      const results: SetResult[] = [];
      const available = await bb.sdk.projects
        .list({ includePersonal: true })
        .catch(() => []);
      const projectAvailable = available.some(
        (project) => project.id === input.bbProjectId,
      );
      const tasks = new Map<string, Task>();
      for (const taskId of input.taskIds) {
        try {
          tasks.set(taskId, requireTask(store.tasks, taskId));
        } catch (error) {
          results[input.taskIds.indexOf(taskId)] = {
            ok: false,
            taskId,
            error: {
              code: "task_not_found",
              message:
                error instanceof Error ? error.message : "Task not found",
            },
          };
        }
      }
      const sources = store.linearSources(input.taskIds);
      for (const [taskId, task] of tasks) {
        const source = sources.get(task.id);
        if (!projectAvailable) {
          results[input.taskIds.indexOf(taskId)] = {
            ok: false,
            taskId,
            error: {
              code: "spawn_target_invalid",
              message: `BB project is unavailable: ${input.bbProjectId}`,
            },
          };
        } else if (source && !source.active) {
          results[input.taskIds.indexOf(taskId)] = {
            ok: false,
            taskId,
            error: {
              code: "inactive_mapping",
              message: "This task has an inactive historical Linear mapping",
            },
          };
        }
      }
      let rateLimited: { retryAt?: string } | undefined;
      for (const [index, taskId] of input.taskIds.entries()) {
        if (results[index]) continue;
        const task = tasks.get(taskId)!;
        if (rateLimited) {
          results[index] = {
            ok: false,
            taskId,
            error: {
              code: "rate_limited",
              message: "Linear is rate limited",
              ...(rateLimited.retryAt ? { retryAt: rateLimited.retryAt } : {}),
            },
          };
          continue;
        }
        try {
          const claim = await mutations?.claimTask(
            task.id,
            input.expectedViewerId,
          );
          store.setExecutionTarget(task.id, input.bbProjectId);
          publishTasksChanged(bb, task.id, task.projectId);
          results[index] = {
            ok: true,
            taskId,
            claimed: claim?.claimed ?? false,
            ownership:
              !claim || !claim.viewerId
                ? "local"
                : claim.claimed
                  ? "claimed"
                  : "unchanged",
          };
        } catch (error) {
          const isRateLimit =
            error instanceof LinearMutationError &&
            error.code === "linear_rate_limited";
          if (isRateLimit)
            rateLimited = error.retryAt ? { retryAt: error.retryAt } : {};
          results[index] = {
            ok: false,
            taskId,
            error: {
              code: isRateLimit
                ? "rate_limited"
                : error instanceof LinearViewerChangedError
                  ? "viewer_changed"
                  : error instanceof LinearMutationError &&
                      error.code === "inactive_mapping"
                    ? "inactive_mapping"
                    : "linear_write_failed",
              message:
                error instanceof Error ? error.message : "Linear write failed",
              ...(error instanceof LinearMutationError && error.retryAt
                ? { retryAt: error.retryAt }
                : {}),
            },
          };
        }
      }
      return { results };
    },

    async executionTargetsClear(input) {
      const tasks = input.taskIds.map((taskId) =>
        requireTask(store.tasks, taskId),
      );
      for (const task of tasks) {
        store.setExecutionTarget(task.id, null);
        publishTasksChanged(bb, task.id, task.projectId);
      }
      return { results: tasks.map((task) => ({ taskId: task.id })) };
    },

    async taskThreadsAttach(input) {
      const task = requireTask(store.tasks, input.taskId);
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      const title = (
        thread.title ??
        thread.titleFallback ??
        delegatedThreadTitle(task)
      ).slice(0, MAX_DELEGATED_THREAD_TITLE_LENGTH);

      store.tasks.upsertTaskThread({
        taskId: task.id,
        threadId: thread.id,
        presetName: MANUAL_PRESET_NAME,
        title,
        liveStatus: taskThreadLiveStatus(thread),
      });

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: thread.id };
    },

    async taskThreadsAttachMany(input) {
      type AttachResult = z.infer<
        typeof delegationRpcContract.taskThreadsAttachMany.output
      >["results"][number];
      const results: AttachResult[] = [];
      let thread: SdkThread;
      try {
        thread = await bb.sdk.threads.get({ threadId: input.threadId });
        if (
          thread.projectId !== input.bbProjectId ||
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          thread.visibility !== "visible"
        )
          throw new Error("Thread is not eligible for this BB project");
      } catch (error) {
        return {
          results: input.taskIds.map((taskId) => ({
            ok: false as const,
            taskId,
            error: {
              code: "thread_ineligible" as const,
              message:
                error instanceof Error
                  ? error.message
                  : "Thread is not eligible for this BB project",
            },
          })),
        };
      }
      const title = (
        thread.title ??
        thread.titleFallback ??
        "Untitled thread"
      ).slice(0, MAX_DELEGATED_THREAD_TITLE_LENGTH);
      let rateLimited: { retryAt?: string } | undefined;
      for (const [index, taskId] of input.taskIds.entries()) {
        if (rateLimited) {
          results[index] = {
            ok: false,
            taskId,
            error: {
              code: "rate_limited",
              message: "Linear is rate limited",
              ...(rateLimited.retryAt ? { retryAt: rateLimited.retryAt } : {}),
            },
          };
          continue;
        }
        try {
          const task = requireTask(store.tasks, taskId);
          const source = store.linearSources([task.id]).get(task.id);
          if (source && !source.active)
            throw new DelegationError(
              "inactive_mapping",
              "This task has an inactive historical Linear mapping",
            );
          const claim = await mutations?.claimTask(
            task.id,
            input.expectedViewerId,
          );
          store.tasks.upsertTaskThread({
            taskId: task.id,
            threadId: thread.id,
            presetName: MANUAL_PRESET_NAME,
            title,
            liveStatus: taskThreadLiveStatus(thread),
          });
          publishThreadsChanged(bb, task.id);
          publishTasksChanged(bb, task.id, task.projectId);
          results[index] = {
            ok: true,
            taskId,
            threadId: thread.id,
            claimed: claim?.claimed ?? false,
          };
        } catch (error) {
          const isRateLimit =
            error instanceof LinearMutationError &&
            error.code === "linear_rate_limited";
          if (isRateLimit)
            rateLimited = error.retryAt ? { retryAt: error.retryAt } : {};
          results[index] = {
            ok: false,
            taskId,
            error: {
              code: isRateLimit
                ? "rate_limited"
                : error instanceof LinearViewerChangedError
                  ? "viewer_changed"
                  : error instanceof DelegationError
                    ? "inactive_mapping"
                    : error instanceof LinearMutationError
                      ? "linear_write_failed"
                      : "task_not_found",
              message: error instanceof Error ? error.message : "Attach failed",
              ...(error instanceof LinearMutationError && error.retryAt
                ? { retryAt: error.retryAt }
                : {}),
            },
          };
        }
      }
      return { results };
    },
  };
}

export function registerDelegation(
  bb: BbPluginApi,
  store: TasksApiStore,
  mutations?: LinearMutationBridge,
): void {
  store.pruneDelegationInvocations();
  bb.rpc.register(delegationRpcContract, handlers(bb, store, mutations));
}
