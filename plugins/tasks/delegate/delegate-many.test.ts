import {
  createFakePluginHost,
  makeThreadResponse,
} from "@bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../api/index.js";
import type { LinearMutationBridge } from "../linear/mutations.js";
import { LinearMutationError } from "../linear/mutations.js";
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
  return { ...host, store, tasks, preset };
}

describe("delegateMany", () => {
  it("enforces batch bounds and duplicate IDs at the contract boundary", () => {
    const input = delegationRpcContract.delegateMany.input;
    expect(() =>
      input.parse({ invocationId: "i", taskIds: [], start: false }),
    ).toThrow();
    expect(() =>
      input.parse({
        invocationId: "i",
        taskIds: Array.from({ length: 26 }, (_, i) => `task_${i}`),
        start: false,
      }),
    ).toThrow();
    expect(() =>
      input.parse({
        invocationId: "i",
        taskIds: ["task_1", "task_1"],
        start: false,
      }),
    ).toThrow(/unique/);
    const taskId = setup(1).tasks[0]!.id;
    expect(() =>
      input.parse({
        invocationId: "i",
        taskIds: [taskId],
        start: false,
        presetId: taskId,
      }),
    ).toThrow(/not allowed/);
    expect(() =>
      input.parse({
        invocationId: "i",
        taskIds: [taskId],
        start: false,
        extraInstructions: "ignored",
      }),
    ).toThrow(/not allowed/);
    expect(() =>
      input.parse({ invocationId: "i", taskIds: [taskId], start: true }),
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
    await h.harness.callRpc("executionTargetsSet", {
      taskIds: [taskId],
      bbProjectId: "proj_override",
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
    await expect(
      h.harness.callRpc("executionTargetsSet", {
        taskIds: [taskId],
        bbProjectId: "proj_deleted",
      }),
    ).rejects.toThrow(/unavailable/);
  });

  it("rejects an unavailable explicit assign-only project before claims or target writes", async () => {
    const claimTask = vi.fn();
    const h = setup(2, undefined, {
      claimTask,
    } as unknown as LinearMutationBridge);
    const setExecutionTarget = vi.spyOn(h.store, "setExecutionTarget");

    const result = await h.harness.callRpc("delegateMany", {
      invocationId: "invalid-assign-project",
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

    await expect(
      h.harness.callRpc("executionTargetsSet", {
        taskIds: h.tasks.map((task) => task.id),
        bbProjectId: "proj_override",
      }),
    ).rejects.toThrow(/inactive historical Linear mapping/);
    expect(claimTask).not.toHaveBeenCalled();
    expect(setExecutionTarget).not.toHaveBeenCalled();
  });

  it("assigns without spawning and assigns plus starts with a project override", async () => {
    const h = setup();
    const assigned = await h.harness.callRpc("delegateMany", {
      invocationId: "assign-only",
      taskIds: h.tasks.map((task) => task.id),
      start: false,
    });
    expect(assigned.results).toEqual(
      h.tasks.map((task) => ({ ok: true, taskId: task.id, claimed: false })),
    );
    expect(h.harness.sdk.callsTo("threads.spawn")).toHaveLength(0);

    const started = await h.harness.callRpc("delegateMany", {
      invocationId: "assign-start",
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
    expect(claimTask).toHaveBeenCalledWith(h.tasks[0]!.id);
    expect(h.store.executionTargets([h.tasks[0]!.id]).get(h.tasks[0]!.id)).toBe(
      "proj_override",
    );
  });
});
