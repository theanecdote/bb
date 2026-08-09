import {
  createFakePluginHost as createFakePluginHostBase,
  makeThreadResponse,
} from "@bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "../api";
import type { Comment, Project, Task } from "../db";
import { LinearApiError } from "../linear/client";
import { createLinearMutationBridge } from "../linear/mutations";
import { createLinearMappingStore } from "../linear/store";
import type { LinearClient } from "../linear/types";
import { delegationRpcContract } from "./contract";
import { buildSeedPrompt, registerDelegation } from ".";

function createFakePluginHost(
  options: Parameters<typeof createFakePluginHostBase>[0],
) {
  return createFakePluginHostBase({
    ...options,
    sdk: {
      ...options.sdk,
      projects: {
        list: async () => [
          { id: "proj_bb" },
          { id: "proj_tasks" },
          { id: "proj_demo" },
        ],
        ...options.sdk?.projects,
      },
    },
  });
}

function createTestPreset(
  store: ReturnType<typeof createStore>,
  overrides: Partial<{
    environmentKind: "project-default" | "new-worktree";
    baseBranch: string | null;
    machineId: string | null;
  }> = {},
) {
  return store.tasks.createPreset({
    name: "Test worker",
    providerId: "claude-code",
    modelId: "claude-sonnet-5",
    reasoningLevel: "high",
    permissionMode: "full",
    environmentKind: overrides.environmentKind ?? "project-default",
    baseBranch: overrides.baseBranch ?? null,
    machineId: overrides.machineId ?? null,
    instructions: "",
    builtin: false,
  });
}

describe("task delegation", () => {
  it("delegates through a matched Linear project without claiming ownership", async () => {
    const spawn = vi.fn(async () => ({ id: "thr_linear_target" }));
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks-linear",
      sdk: {
        projects: {
          list: async () => [{ id: "proj_linear" }],
        },
        threads: {
          spawn,
          get: async () =>
            makeThreadResponse({ id: "thr_linear_target", status: "starting" }),
        },
      },
    });
    const database = bb.storage.database();
    const store = createStore(database);
    const mappings = createLinearMappingStore(database);
    const project = store.tasks.createProject({
      name: "Tracker",
      prefix: "LIN",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use matched project",
    });
    mappings.upsertTeamMapping({
      linearTeamId: "team-linear-target",
      projectId: project.id,
      teamKey: "LIN",
      teamName: "Tracker",
    });
    mappings.replaceLinearProjects([
      {
        id: "linear-product",
        name: "Product",
        icon: null,
        color: "#5e6ad2",
      },
    ]);
    mappings.replaceLinearProjectExecutionTargets([
      { linearProjectId: "linear-product", bbProjectId: "proj_linear" },
    ]);
    mappings.upsertIssueMapping({
      linearIssueId: "issue-linear-target",
      taskId: task.id,
      linearTeamId: "team-linear-target",
      identifier: "LIN-1",
      url: "https://linear.app/acme/issue/LIN-1",
      linearStateId: "todo",
      linearUpdatedAt: "2026-08-09T00:00:00.000Z",
      linearProjectId: "linear-product",
      linearProjectName: "Product",
      active: true,
      assignee: null,
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await expect(
      harness.callRpc("delegate", { taskId: task.id, presetId: preset.id }),
    ).resolves.toEqual({ threadId: "thr_linear_target" });
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj_linear",
        prompt: expect.stringContaining("Target source: linear_project"),
      }),
    );
    expect(store.executionTargets([task.id])).toEqual(new Map());
    await harness.dispose();
  });

  it("recovers safely when mapped workflow lookup fails after spawn", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks-linear",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_mapped" }),
          get: async () =>
            makeThreadResponse({ id: "thr_mapped", status: "starting" }),
        },
      },
    });
    const database = bb.storage.database();
    const store = createStore(database);
    const mappings = createLinearMappingStore(database);
    const project = store.tasks.createProject({
      name: "Mapped",
      prefix: "MAP",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Delegate mapped",
      status: "todo",
    });
    mappings.upsertTeamMapping({
      linearTeamId: "team-1",
      projectId: project.id,
      teamKey: "MAP",
      teamName: "Mapped",
    });
    mappings.upsertIssueMapping({
      linearIssueId: "issue-1",
      taskId: task.id,
      linearTeamId: "team-1",
      identifier: "MAP-1",
      url: "https://linear.app/acme/issue/MAP-1",
      linearStateId: "todo",
      linearUpdatedAt: "2026-08-08T00:00:00.000Z",
      active: true,
      assignee: {
        id: "viewer",
        name: "Viewer",
        displayName: "Viewer",
        initials: "V",
        avatarUrl: null,
      },
    });
    const client: LinearClient = {
      viewer: vi.fn(async () => ({
        id: "viewer",
        name: "Viewer",
        displayName: "Viewer",
        initials: "V",
        avatarUrl: null,
      })),
      viewerAssignedIssues: vi.fn(),
      activeProjectIssues: vi.fn(),
      projects: vi.fn(),
      issueLabels: vi.fn(),
      blockingRelationsByIssueIds: vi.fn(),
      issuesByIds: vi.fn(),
      createComment: vi.fn(),
      teamStates: vi.fn(async () => {
        throw new LinearApiError("LINEAR_API_ERROR", "unsafe remote detail");
      }),
      updateIssue: vi.fn(),
    };
    const mutations = createLinearMutationBridge({ client, mappings });
    registerDelegation(bb, store, mutations);
    const preset = createTestPreset(store);

    const result = await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(result).toEqual({ threadId: "thr_mapped" });
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({ threadId: "thr_mapped" }),
    ]);
    expect(store.tasks.listComments(task.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "system",
          threadId: "thr_mapped",
          body: "The thread was dispatched, but Linear rejected the status change. The task status was not changed.",
        }),
      ]),
    );
    expect(mappings.getSyncState()).toMatchObject({
      lastErrorCode: "LINEAR_MAPPING_ERROR",
      lastError:
        "A delegated thread was attached, but its mapped Linear status could not be updated. Reconcile the mapping and retry synchronization.",
    });
    expect(mappings.getSyncState().lastError).not.toContain(
      "unsafe remote detail",
    );
    expect(client.updateIssue).not.toHaveBeenCalled();
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
      { channel: "comments:changed", payload: { taskId: task.id } },
    ]);
    await harness.dispose();
  });

  it("spawns from a preset, attaches the thread, advances status, comments, and invalidates", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks-linear",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_delegated" }),
          get: async () =>
            makeThreadResponse({ id: "thr_delegated", status: "starting" }),
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Implement delegation",
      description: "Build the core agent loop.",
      status: "todo",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    const result = delegationRpcContract.delegate.output.parse(
      await harness.callRpc("delegate", {
        taskId: task.id,
        presetId: preset.id,
        extraInstructions: "Run the focused tests before reporting back.",
      }),
    );

    expect(result).toEqual({ threadId: "thr_delegated" });
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          projectId: "proj_bb",
          environment: { type: "project-default" },
          providerId: "claude-code",
          model: "claude-sonnet-5",
          reasoningLevel: "high",
          permissionMode: "full",
          title: "TASK-1 · Implement delegation",
          prompt: expect.stringContaining(
            "Run the focused tests before reporting back.",
          ),
          origin: "plugin",
          originPluginId: "tasks-linear",
        }),
      ],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        taskId: task.id,
        threadId: "thr_delegated",
        presetName: "Test worker",
        title: "TASK-1 · Implement delegation",
        liveStatus: "starting",
      }),
    ]);
    expect(store.tasks.getTask(task.id)?.status).toBe("in_progress");
    expect(store.tasks.listComments(task.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "system",
          authorName: "Tasks",
          presetName: "Test worker",
          threadId: "thr_delegated",
          body: "Status changed to In Progress · dispatched to Test worker",
        }),
        expect.objectContaining({
          kind: "system",
          authorName: "Tasks",
          presetName: "Test worker",
          threadId: "thr_delegated",
          body: "Dispatched to Test worker",
        }),
      ]),
    );
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
      { channel: "comments:changed", payload: { taskId: task.id } },
    ]);

    await harness.dispose();
  });

  it("corrects the attached row when a delegated thread becomes active immediately", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_fast" }),
          get: async () =>
            makeThreadResponse({ id: "thr_fast", status: "active" }),
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Fast delegation",
      prefix: "FAST",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Transition during spawn",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_fast" }],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        threadId: "thr_fast",
        liveStatus: "working",
      }),
    ]);

    await harness.dispose();
  });

  it("spawns a new worktree from the configured branch on the configured machine", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_worktree" }),
          get: async () =>
            makeThreadResponse({ id: "thr_worktree", status: "starting" }),
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Worktree delegation",
      prefix: "WT",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use a fresh checkout",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
      baseBranch: "release/next",
      machineId: "host_remote",
    });

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            type: "host",
            hostId: "host_remote",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "named", name: "release/next" },
            },
          },
        }),
      ],
    ]);
    expect(harness.sdk.callsTo("system.config")).toEqual([]);

    await harness.dispose();
  });

  it("resolves the default machine and default branch for a worktree preset", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
        threads: {
          spawn: async () => ({ id: "thr_default_worktree" }),
          get: async () =>
            makeThreadResponse({
              id: "thr_default_worktree",
              status: "starting",
            }),
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Default worktree target",
      prefix: "DWT",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use default worktree target",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
    });

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("system.config")).toEqual([[]]);
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            type: "host",
            hostId: "host_primary",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "default" },
            },
          },
        }),
      ],
    ]);

    await harness.dispose();
  });

  it("maps a rejected worktree target to a friendly typed delegation error", async () => {
    const spawnError = Object.assign(new Error("HTTP 404: Host not found"), {
      code: "host_not_found",
      status: 404,
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          spawn: async () => {
            throw spawnError;
          },
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Invalid target",
      prefix: "BAD",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Reject bad machine",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
      baseBranch: "missing-branch",
      machineId: "host_missing",
    });

    await expect(
      harness.callRpc("delegate", {
        taskId: task.id,
        presetId: preset.id,
      }),
    ).rejects.toMatchObject({
      code: "handler_error",
      message:
        "Could not create a worktree on host_missing from missing-branch: Host not found",
    });

    await harness.dispose();
  });

  it("fails before spawning when the task project is not linked to bb", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { threads: { spawn: async () => ({ id: "thr_never" }) } },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Unlinked",
      prefix: "UNL",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Cannot delegate yet",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await expect(
      harness.callRpc("delegate", { taskId: task.id, presetId: preset.id }),
    ).rejects.toMatchObject({
      code: "handler_error",
      message: 'Task project "Unlinked" is not linked to a bb project',
    });
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);

    await harness.dispose();
  });

  it("self-attaches an existing thread through taskThreadsAttach", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async () => ({
            id: "thr_existing",
            title: "Existing worker",
            titleFallback: null,
            status: "active",
          }),
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Manual",
      prefix: "MAN",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Attach current worker",
    });
    registerDelegation(bb, store);

    await expect(
      harness.callRpc("taskThreadsAttach", {
        taskId: task.id,
        threadId: "thr_existing",
      }),
    ).resolves.toEqual({ threadId: "thr_existing" });
    expect(harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_existing" }],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        threadId: "thr_existing",
        presetName: "Attached",
        title: "Existing worker",
        liveStatus: "working",
      }),
    ]);
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
    ]);

    await harness.dispose();
  });

  it("attaches one eligible existing thread to many tasks in order", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async () =>
            makeThreadResponse({
              id: "thr_existing",
              projectId: "proj_current",
              title: "Existing worker",
              status: "active",
              visibility: "visible",
              archivedAt: null,
              deletedAt: null,
            }),
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Attach many",
      prefix: "ATM",
      color: "blue",
    });
    const tasks = ["First", "Second"].map((title) =>
      store.tasks.createTask({ projectId: project.id, title }),
    );
    registerDelegation(bb, store);

    await expect(
      harness.callRpc("taskThreadsAttachMany", {
        taskIds: tasks.map((task) => task.id),
        threadId: "thr_existing",
        bbProjectId: "proj_current",
        expectedViewerId: null,
      }),
    ).resolves.toEqual({
      results: tasks.map((task) => ({
        ok: true,
        taskId: task.id,
        threadId: "thr_existing",
        claimed: false,
      })),
    });
    expect(
      tasks.map((task) => store.tasks.listTaskThreads(task.id)[0]?.threadId),
    ).toEqual(["thr_existing", "thr_existing"]);
    expect(harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_existing" }],
    ]);

    await harness.dispose();
  });

  it("returns typed per-task failures when an existing thread is ineligible", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async () =>
            makeThreadResponse({
              id: "thr_other",
              projectId: "proj_other",
            }),
        },
      },
    });
    const store = createStore(bb.storage.database());
    const project = store.tasks.createProject({
      name: "Attach failure",
      prefix: "ATF",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Task",
    });
    registerDelegation(bb, store);

    await expect(
      harness.callRpc("taskThreadsAttachMany", {
        taskIds: [task.id],
        threadId: "thr_other",
        bbProjectId: "proj_current",
        expectedViewerId: null,
      }),
    ).resolves.toEqual({
      results: [
        {
          ok: false,
          taskId: task.id,
          error: {
            code: "thread_ineligible",
            message: "Thread is not eligible for this BB project",
          },
        },
      ],
    });
    expect(store.tasks.listTaskThreads(task.id)).toEqual([]);

    await harness.dispose();
  });
});

describe("delegation seed prompt", () => {
  it("captures task context and the complete report-back contract", () => {
    const project: Project = {
      id: "01J00000000000000000000001",
      name: "Tasks plugin",
      prefix: "TASK",
      nextTaskNumber: 4,
      color: "blue",
      folderId: null,
      linkedBbProjectId: "proj_tasks",
      createdAt: "2026-07-15T17:00:00.000Z",
    };
    const task: Task = {
      id: "01J00000000000000000000002",
      projectId: project.id,
      number: 1,
      key: "TASK-1",
      title: "Delegate work",
      description:
        "Implement **preset-driven** delegation.\n\nKeep the prompt useful.",
      status: "todo",
      priority: "high",
      dueDate: null,
      parentTaskId: null,
      position: 1_024,
      createdAt: "2026-07-15T17:01:00.000Z",
      updatedAt: "2026-07-15T17:01:00.000Z",
    };
    const subtask: Task = {
      ...task,
      id: "01J00000000000000000000003",
      number: 2,
      key: "TASK-2",
      title: "Add focused tests",
      status: "in_progress",
      parentTaskId: task.id,
    };
    const comments: Comment[] = [
      {
        id: "01J00000000000000000000004",
        taskId: task.id,
        kind: "user",
        authorName: "Sawyer",
        presetName: null,
        threadId: null,
        body: "Preserve the existing domain path.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:02:00.000Z",
      },
      {
        id: "01J00000000000000000000005",
        taskId: task.id,
        kind: "agent",
        authorName: "Worker",
        presetName: "Sonnet · high",
        threadId: "thr_prior",
        body: "The schema study is complete.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:03:00.000Z",
      },
    ];

    expect(
      buildSeedPrompt({
        task,
        project,
        subtasks: [subtask],
        attachments: [
          {
            id: "01J00000000000000000000006",
            fileName: "delegation-notes.md",
          },
        ],
        recentComments: comments,
        presetInstructions: "Prefer focused changes.",
        extraInstructions: "Run the backend gates.",
      }),
    ).toMatchInlineSnapshot(`
      "# TASK-1 · Delegate work

      ## Description

      Implement **preset-driven** delegation.

      Keep the prompt useful.

      ## Project context

      - Name: Tasks plugin
      - BB execution project: proj_tasks
      - Target source: tracker_project

      ## Sub-tasks

      - TASK-2 · Add focused tests (in_progress)

      ## Attachments

      - delegation-notes.md · 01J00000000000000000000006
        Fetch with: bb tasks attachment get 01J00000000000000000000006 --out <path>

      ## Recent comments

      ### Sawyer · user · 2026-07-15T17:02:00.000Z

      Preserve the existing domain path.

      ### Worker · agent · 2026-07-15T17:03:00.000Z

      The schema study is complete.

      ## Report-back contract

      You are working on task TASK-1. Use the bb tasks CLI: comment substantive updates (bb tasks comment TASK-1 --body ...), attach result artifacts, set status when done (bb tasks update TASK-1 --status in_review) or explain blockage in a comment. Your thread is already attached to the task.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
  });
});
