import { createFakePluginHost, makeThreadResponse } from "@bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../api/index.js";
import { delegationRpcContract } from "./contract.js";
import { registerDelegation } from "./index.js";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposals.length) await disposals.pop()!();
});

function setup(count = 2, spawn?: (input: { projectId: string }) => Promise<{ id: string }>) {
  const host = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      projects: { list: async () => [{ id: "proj_default" }, { id: "proj_override" }] },
      threads: {
        spawn: spawn ?? (async () => ({ id: `thr_${crypto.randomUUID()}` })),
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "starting" }),
      },
    },
  });
  disposals.push(() => host.harness.dispose());
  const store = createStore(host.bb.storage.database());
  const project = store.tasks.createProject({
    name: "Tasks",
    prefix: "TSK",
    color: "blue",
    linkedBbProjectId: "proj_default",
  });
  const tasks = Array.from({ length: count }, (_, index) => store.tasks.createTask({
    projectId: project.id,
    title: `Task ${index + 1}`,
    status: "todo",
  }));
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
  registerDelegation(host.bb, store);
  return { ...host, store, tasks, preset };
}

describe("delegateMany", () => {
  it("enforces batch bounds and duplicate IDs at the contract boundary", () => {
    const input = delegationRpcContract.delegateMany.input;
    expect(() => input.parse({ invocationId: "i", taskIds: [], start: false })).toThrow();
    expect(() => input.parse({ invocationId: "i", taskIds: Array.from({ length: 26 }, (_, i) => `task_${i}`), start: false })).toThrow();
    expect(() => input.parse({ invocationId: "i", taskIds: ["task_1", "task_1"], start: false })).toThrow(/unique/);
  });

  it("assigns without spawning and assigns plus starts with a project override", async () => {
    const h = setup();
    const assigned = await h.harness.callRpc("delegateMany", {
      invocationId: "assign-only",
      taskIds: h.tasks.map((task) => task.id),
      start: false,
    });
    expect(assigned.results).toEqual(h.tasks.map((task) => ({ ok: true, taskId: task.id, claimed: false })));
    expect(h.harness.sdk.callsTo("threads.spawn")).toHaveLength(0);

    const started = await h.harness.callRpc("delegateMany", {
      invocationId: "assign-start",
      taskIds: h.tasks.map((task) => task.id),
      presetId: h.preset.id,
      bbProjectId: "proj_override",
      start: true,
    });
    expect(started.results).toHaveLength(2);
    expect(started.results.every((result) => result.ok && result.threadId)).toBe(true);
    expect(h.harness.sdk.callsTo("threads.spawn").map(([input]) => input.projectId)).toEqual([
      "proj_override",
      "proj_override",
    ]);
    expect(h.tasks.map((task) => h.store.executionTargets([task.id]).get(task.id))).toEqual([
      "proj_override",
      "proj_override",
    ]);
  });

  it("replays completed invocations, rejects changed fingerprints, and single-flights concurrent calls", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const spawn = vi.fn(async () => { await blocked; return { id: "thr_once" }; });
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
    expect(await h.harness.callRpc("delegateMany", request)).toEqual(await first);
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect(h.harness.callRpc("delegateMany", { ...request, extraInstructions: "changed" }))
      .rejects.toThrow(/different request/);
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
});
