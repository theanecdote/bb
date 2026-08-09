import {
  createFakePluginHost,
  makeThreadResponse,
} from "@bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../api/index.js";
import type { LinearMutationBridge } from "../linear/mutations.js";
import {
  LinearMutationError,
  LinearViewerChangedError,
} from "../linear/mutations.js";
import { delegationRpcContract } from "./contract.js";
import { registerDelegation } from "./index.js";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposals.length) await disposals.pop()!();
});

function setup(
  count = 2,
  spawn?: (input: { projectId: string }) => Promise<{ id: string }>,
  mutations?: LinearMutationBridge,
  linearSources?: Parameters<typeof createStore>[2],
) {
  const host = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      projects: {
        list: async () => [{ id: "proj_default" }, { id: "proj_override" }],
      },
      threads: {
        spawn: spawn ?? (async () => ({ id: `thr_${crypto.randomUUID()}` })),
        get: async ({ threadId }) =>
          makeThreadResponse({ id: threadId, status: "starting" }),
      },
    },
  });
  disposals.push(() => host.harness.dispose());
  const store = createStore(
    host.bb.storage.database(),
    () => false,
    linearSources,
  );
  const project = store.tasks.createProject({
    name: "Tasks",
    prefix: "TSK",
    color: "blue",
    linkedBbProjectId: "proj_default",
  });
  const tasks = Array.from({ length: count }, (_, index) =>
    store.tasks.createTask({
      projectId: project.id,
      title: `Task ${index + 1}`,
      status: "todo",
    }),
  );
  const preset = store.tasks.createPreset({
    name: "Worker",
    providerId: "claude-code",
    modelId: "sonnet",
    reasoningLevel: "high",
    permissionMode: "full",
    environmentKind: "project-default",
    baseBranch: null,
    machineId: null,
    instructions: "Be focused.",
    builtin: false,
  });
  registerDelegation(host.bb, store, mutations);
  return { ...host, store, project, tasks, preset };
}

describe("delegateMany", () => {
  it("enforces batch bounds and duplicate IDs at the contract boundary", () => {
    const input = delegationRpcContract.delegateMany.input;
    expect(() =>
      input.parse({
        invocationId: "i",
        taskIds: [],
        expectedViewerId: null,
        start: false,
      }),
    ).toThrow();
    expect(() =>
      input.parse({
        invocationId: "i",
        expectedViewerId: null,
        taskIds: Array.from({ length: 26 }, (_, i) => `task_${i}`),
        start: false,
      }),
    ).toThrow();
    expect(() =>
      input.parse({
        invocationId: "i",
        expectedViewerId: null,
        taskIds: ["task_1", "task_1"],
        start: false,
      }),
    ).toThrow(/unique/);
    const taskId = setup(1).tasks[0]!.id;
    expect(() =>
      input.parse({
        invocationId: "i",
        expectedViewerId: null,
        taskIds: [taskId],
        start: false,
        presetId: taskId,
      }),
    ).toThrow(/not allowed/);
    expect(() =>
      input.parse({
        invocationId: "i",
        expectedViewerId: null,
        taskIds: [taskId],
        start: false,
        extraInstructions: "ignored",
      }),
    ).toThrow(/not allowed/);
    expect(() =>
      input.parse({
        invocationId: "i",
        taskIds: [taskId],
        expectedViewerId: null,
        start: true,
      }),
    ).toThrow(/required/);
  });

  it("lists, sets, and clears validated execution targets", async () => {
    const claimTask = vi.fn(async () => ({
      claimed: true,
      viewerId: "viewer",
    }));
    const h = setup(1, undefined, { claimTask } as LinearMutationBridge);
    const taskId = h.tasks[0]!.id;
    expect(
      await h.harness.callRpc("executionTargetsList", { taskIds: [taskId] }),
    ).toEqual({
      results: [
        {
          taskId,
          target: { bbProjectId: "proj_default", source: "tracker_project" },
        },
      ],
    });
    expect(
      await h.harness.callRpc("executionTargetsSet", {
        taskIds: [taskId],
        bbProjectId: "proj_override",
        expectedViewerId: "viewer",
      }),
    ).toEqual({
      results: [{ ok: true, taskId, claimed: true, ownership: "claimed" }],
    });
    expect(h.store.executionTargets([taskId]).get(taskId)).toBe(
      "proj_override",
    );
    await h.harness.callRpc("executionTargetsClear", { taskIds: [taskId] });
    expect(h.store.executionTargets([taskId]).has(taskId)).toBe(false);
    expect(
      await h.harness.callRpc("executionTargetsList", { taskIds: [taskId] }),
    ).toEqual({
      results: [
        {
          taskId,
          target: { bbProjectId: "proj_default", source: "tracker_project" },
        },
      ],
    });
    expect(claimTask).toHaveBeenCalledTimes(1);
    expect(
      await h.harness.callRpc("executionTargetsSet", {
        taskIds: [taskId],
        bbProjectId: "proj_deleted",
        expectedViewerId: "viewer",
      }),
    ).toEqual({
      results: [
        {
          ok: false,
          taskId,
          error: {
            code: "spawn_target_invalid",
            message: "BB project is unavailable: proj_deleted",
          },
        },
      ],
    });
  });

  it("keeps an absent valid task ID ordered and only persists the valid task", async () => {
    const claimTask = vi.fn(async () => ({
      claimed: true,
      viewerId: "viewer",
    }));
    const h = setup(1, undefined, { claimTask } as LinearMutationBridge);
    const taskId = h.tasks[0]!.id;
    const absentTaskId = "01K00000000000000000000000";
    const setExecutionTarget = vi.spyOn(h.store, "setExecutionTarget");

    const result = await h.harness.callRpc("executionTargetsSet", {
      taskIds: [taskId, absentTaskId],
      bbProjectId: "proj_override",
      expectedViewerId: "viewer",
    });

    expect(result.results).toEqual([
      {
        ok: true,
        taskId,
        claimed: true,
        ownership: "claimed",
      },
      {
        ok: false,
        taskId: absentTaskId,
        error: {
          code: "task_not_found",
          message: `Task not found: ${absentTaskId}`,
        },
      },
    ]);
    expect(claimTask).toHaveBeenCalledOnce();
    expect(claimTask).toHaveBeenCalledWith(taskId, "viewer");
    expect(setExecutionTarget).toHaveBeenCalledOnce();
    expect(setExecutionTarget).toHaveBeenCalledWith(taskId, "proj_override");
    expect(h.store.executionTargets([taskId, absentTaskId])).toEqual(
      new Map([[taskId, "proj_override"]]),
    );
  });

  it("rejects an unavailable explicit assign-only project before claims or target writes", async () => {
    const claimTask = vi.fn();
    const h = setup(2, undefined, {
      claimTask,
    } as unknown as LinearMutationBridge);
    const setExecutionTarget = vi.spyOn(h.store, "setExecutionTarget");

    const result = await h.harness.callRpc("delegateMany", {
      invocationId: "invalid-assign-project",
      expectedViewerId: null,
      taskIds: h.tasks.map((task) => task.id),
      bbProjectId: "proj_unavailable",
      start: false,
    });

    expect(result.results).toEqual(
      h.tasks.map((task) => ({
        ok: false,
        taskId: task.id,
        error: {
          code: "spawn_target_invalid",
          message: "BB project is unavailable: proj_unavailable",
        },
      })),
    );
    expect(claimTask).not.toHaveBeenCalled();
    expect(setExecutionTarget).not.toHaveBeenCalled();
  });

  it("preflights a later inactive mapping before execution-target claims or writes", async () => {
    let inactiveTaskId = "";
    const claimTask = vi.fn();
    const h = setup(
      2,
      undefined,
      { claimTask } as unknown as LinearMutationBridge,
      (taskIds) =>
        new Map(
          taskIds
            .filter((taskId) => taskId === inactiveTaskId)
            .map((taskId) => [
              taskId,
              {
                identifier: "OLD-1",
                url: "https://linear.app/old",
                active: false,
                assignee: null,
              },
            ]),
        ),
    );
    inactiveTaskId = h.tasks[1]!.id;
    const setExecutionTarget = vi.spyOn(h.store, "setExecutionTarget");

    expect(
      await h.harness.callRpc("executionTargetsSet", {
        taskIds: h.tasks.map((task) => task.id),
        bbProjectId: "proj_override",
        expectedViewerId: null,
      }),
    ).toEqual({
      results: [
        {
          ok: true,
          taskId: h.tasks[0]!.id,
          claimed: false,
          ownership: "local",
        },
        {
          ok: false,
          taskId: h.tasks[1]!.id,
          error: {
            code: "inactive_mapping",
            message: "This task has an inactive historical Linear mapping",
          },
        },
      ],
    });
    // Preflight is complete before mutation, but valid tasks still proceed.
    expect(claimTask).toHaveBeenCalledOnce();
    expect(setExecutionTarget).toHaveBeenCalledOnce();
  });

  it("returns completed, failed, and later successful target writes", async () => {
    const claimTask = vi.fn(async () => {
      if (claimTask.mock.calls.length === 2)
        throw new LinearMutationError("linear_write_failed", "Linear rejected");
      return { claimed: true, viewerId: "viewer" };
    });
    const h = setup(3, undefined, { claimTask } as LinearMutationBridge);

    const result = await h.harness.callRpc("executionTargetsSet", {
      taskIds: h.tasks.map((task) => task.id),
      bbProjectId: "proj_override",
      expectedViewerId: "viewer",
    });

    expect(result.results).toEqual([
      {
        ok: true,
        taskId: h.tasks[0]!.id,
        claimed: true,
        ownership: "claimed",
      },
      {
        ok: false,
        taskId: h.tasks[1]!.id,
        error: { code: "linear_write_failed", message: "Linear rejected" },
      },
      {
        ok: true,
        taskId: h.tasks[2]!.id,
        claimed: true,
        ownership: "claimed",
      },
    ]);
  });

  it("stops target writes at the first rate limit and includes retryAt", async () => {
    const retryAt = "2026-08-09T12:00:00.000Z";
    const claimTask = vi.fn(async () => {
      if (claimTask.mock.calls.length === 2)
        throw new LinearMutationError(
          "linear_rate_limited",
          "Linear is rate limited",
          retryAt,
        );
      return { claimed: false, viewerId: "viewer" };
    });
    const h = setup(4, undefined, { claimTask } as LinearMutationBridge);

    const result = await h.harness.callRpc("executionTargetsSet", {
      taskIds: h.tasks.map((task) => task.id),
      bbProjectId: "proj_override",
      expectedViewerId: "viewer",
    });

    expect(result.results[0]).toMatchObject({
      ok: true,
      ownership: "unchanged",
    });
    expect(result.results.slice(1)).toEqual(
      h.tasks.slice(1).map((task) => ({
        ok: false,
        taskId: task.id,
        error: {
          code: "rate_limited",
          message: "Linear is rate limited",
          retryAt,
        },
      })),
    );
    expect(claimTask).toHaveBeenCalledTimes(2);
    expect(h.store.executionTargets(h.tasks.map((task) => task.id)).size).toBe(
      1,
    );
  });

  it("does not persist a target when the displayed Linear viewer changed", async () => {
    const claimTask = vi.fn(async () => {
      throw new LinearViewerChangedError();
    });
    const h = setup(1, undefined, { claimTask } as LinearMutationBridge);

    const result = await h.harness.callRpc("executionTargetsSet", {
      taskIds: [h.tasks[0]!.id],
      bbProjectId: "proj_override",
      expectedViewerId: "viewer-a",
    });

    expect(result.results[0]).toMatchObject({
      ok: false,
      error: { code: "viewer_changed" },
    });
    expect(h.store.executionTargets([h.tasks[0]!.id]).size).toBe(0);
  });

  it("assigns without spawning and assigns plus starts with a project override", async () => {
    const h = setup();
    const assigned = await h.harness.callRpc("delegateMany", {
      invocationId: "assign-only",
      expectedViewerId: null,
      taskIds: h.tasks.map((task) => task.id),
      start: false,
    });
    expect(assigned.results).toEqual(
      h.tasks.map((task) => ({ ok: true, taskId: task.id, claimed: false })),
    );
    expect(h.harness.sdk.callsTo("threads.spawn")).toHaveLength(0);

    const started = await h.harness.callRpc("delegateMany", {
      invocationId: "assign-start",
      expectedViewerId: null,
      taskIds: h.tasks.map((task) => task.id),
      presetId: h.preset.id,
      bbProjectId: "proj_override",
      start: true,
    });
    expect(started.results).toHaveLength(2);
    expect(
      started.results.every((result) => result.ok && result.threadId),
    ).toBe(true);
    expect(
      h.harness.sdk.callsTo("threads.spawn").map(([input]) => input.projectId),
    ).toEqual(["proj_override", "proj_override"]);
    expect(
      h.tasks.map((task) => h.store.executionTargets([task.id]).get(task.id)),
    ).toEqual(["proj_override", "proj_override"]);
  });

  it("pins bulk assignment to the confirmed Linear viewer", async () => {
    const claimTask = vi.fn(async () => {
      throw new LinearViewerChangedError();
    });
    const h = setup(1, undefined, {
      claimTask,
    } as unknown as LinearMutationBridge);

    const result = await h.harness.callRpc("delegateMany", {
      invocationId: "viewer-pinned-assignment",
      expectedViewerId: "viewer-a",
      taskIds: [h.tasks[0]!.id],
      start: false,
    });

    expect(claimTask).toHaveBeenCalledWith(h.tasks[0]!.id, "viewer-a");
    expect(result.results).toEqual([
      {
        ok: false,
        taskId: h.tasks[0]!.id,
        error: {
          code: "viewer_changed",
          message:
            "The authenticated Linear viewer changed; review and confirm again.",
        },
      },
    ]);
  });

  it("preflights unlinked assign-only tasks before any claim", async () => {
    const claimTask = vi.fn();
    const h = setup(2, undefined, {
      claimTask,
    } as unknown as LinearMutationBridge);
    h.store.tasks.updateProject(h.project.id, { linkedBbProjectId: null });

    const result = await h.harness.callRpc("delegateMany", {
      invocationId: "assign-only-unlinked",
      expectedViewerId: null,
      taskIds: h.tasks.map((task) => task.id),
      start: false,
    });

    expect(result.results).toEqual(
      h.tasks.map((task) => ({
        ok: false,
        taskId: task.id,
        error: {
          code: "project_not_linked",
          message: 'Task project "Tasks" is not linked to a bb project',
        },
      })),
    );
    expect(claimTask).not.toHaveBeenCalled();
  });

  it("replays completed invocations, rejects changed fingerprints, and single-flights concurrent calls", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spawn = vi.fn(async () => {
      await blocked;
      return { id: "thr_once" };
    });
    const h = setup(1, spawn);
    const request = {
      invocationId: "stable-id",
      expectedViewerId: null,
      taskIds: [h.tasks[0]!.id],
      presetId: h.preset.id,
      start: true,
      extraInstructions: "original",
    };
    const first = h.harness.callRpc("delegateMany", request);
    const concurrent = h.harness.callRpc("delegateMany", request);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    release();
    expect(await concurrent).toEqual(await first);
    expect(await h.harness.callRpc("delegateMany", request)).toEqual(
      await first,
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    const invocation = h.bb.storage
      .database()
      .prepare<
        [string],
        { preset_id: string }
      >("SELECT preset_id FROM delegation_invocations WHERE invocation_id = ?")
      .get(request.invocationId);
    expect(invocation?.preset_id).toBe(h.preset.id);
    await expect(
      h.harness.callRpc("delegateMany", {
        ...request,
        extraInstructions: "changed",
      }),
    ).rejects.toThrow(/different request/);
  });

  it("runs at most three starts concurrently", async () => {
    let active = 0;
    let maximum = 0;
    const h = setup(8, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { id: `thr_${crypto.randomUUID()}` };
    });
    const result = await h.harness.callRpc("delegateMany", {
      invocationId: "bounded",
      expectedViewerId: null,
      taskIds: h.tasks.map((task) => task.id),
      presetId: h.preset.id,
      start: true,
    });
    expect(result.results).toHaveLength(8);
    expect(maximum).toBe(3);
  });

  it("stops claiming newly queued tasks after the first rate limit without retryAt", async () => {
    const claimTask = vi.fn(async (taskId: string) => {
      if (claimTask.mock.calls.length === 1)
        throw new LinearMutationError(
          "linear_rate_limited",
          "Linear is rate limited",
        );
      return { claimed: true, viewerId: "viewer" };
    });
    const mutations = { claimTask } as LinearMutationBridge;
    const h = setup(8, undefined, mutations);

    const result = await h.harness.callRpc("delegateMany", {
      invocationId: "rate-limit-no-retry-at",
      expectedViewerId: null,
      taskIds: h.tasks.map((task) => task.id),
      start: false,
    });

    expect(claimTask.mock.calls.length).toBeLessThanOrEqual(3);
    expect(result.results.slice(3)).toEqual(
      h.tasks.slice(3).map((task) => ({
        ok: false,
        taskId: task.id,
        error: { code: "rate_limited", message: "Linear is rate limited" },
      })),
    );
    expect(result.results[0]).toMatchObject({
      ok: false,
      error: { code: "rate_limited" },
    });
  });

  it("retains a successful claim and requested target when spawning fails", async () => {
    const claimTask = vi.fn(async () => ({
      claimed: true,
      viewerId: "viewer",
    }));
    const h = setup(
      1,
      async () => {
        throw new Error("spawn unavailable");
      },
      { claimTask } as LinearMutationBridge,
    );

    const result = await h.harness.callRpc("delegateMany", {
      invocationId: "claim-before-spawn-failure",
      expectedViewerId: null,
      taskIds: [h.tasks[0]!.id],
      presetId: h.preset.id,
      bbProjectId: "proj_override",
      start: true,
    });

    expect(result.results).toEqual([
      {
        ok: false,
        taskId: h.tasks[0]!.id,
        error: { code: "spawn_failed", message: "spawn unavailable" },
      },
    ]);
    expect(claimTask).toHaveBeenCalledWith(h.tasks[0]!.id, null);
    expect(h.store.executionTargets([h.tasks[0]!.id]).get(h.tasks[0]!.id)).toBe(
      "proj_override",
    );
  });
});
