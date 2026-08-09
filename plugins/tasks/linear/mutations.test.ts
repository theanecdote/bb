import { createFakePluginHost } from "@bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../api/index.js";
import { createLinearMappingStore } from "./store.js";
import {
  createLinearMutationBridge,
  LinearAttachmentError,
} from "./mutations.js";
import type { LinearClient, LinearIssue } from "./types.js";
import { LinearApiError } from "./client.js";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposals.length) await disposals.pop()!();
});

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "mutation-test" });
  disposals.push(() => harness.dispose());
  const database = bb.storage.database();
  const store = createStore(database);
  const mappings = createLinearMappingStore(database);
  const project = store.tasks.createProject({
    name: "People",
    prefix: "PER",
    color: "blue",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    title: "Before",
    status: "todo",
  });
  mappings.upsertTeamMapping({
    linearTeamId: "team",
    projectId: project.id,
    teamKey: "PER",
    teamName: "People",
  });
  mappings.upsertIssueMapping({
    linearIssueId: "issue",
    taskId: task.id,
    linearTeamId: "team",
    identifier: task.key,
    url: "https://linear.app/issue",
    linearStateId: "todo",
    linearUpdatedAt: "old",
    active: true,
  });
  const updated: LinearIssue = {
    id: "issue",
    identifier: task.key,
    title: "After",
    description: null,
    priority: 0,
    dueDate: null,
    url: "https://linear.app/issue",
    updatedAt: "new",
    archivedAt: null,
    assignee: { id: "viewer" },
    project: null,
    labelIds: [],
    team: { id: "team", key: "PER", name: "People" },
    state: { id: "review-a", name: "In Review", type: "started", position: 5 },
  };
  const client: LinearClient = {
    viewer: vi.fn(async () => ({ id: "viewer", name: "Viewer" })),
    viewerAssignedIssues: vi.fn(),
    activeProjectIssues: vi.fn(),
    projects: vi.fn(),
    issueLabels: vi.fn(),
    blockingRelationsByIssueIds: vi.fn(),
    issuesByIds: vi.fn(),
    teamStates: vi.fn(async () => [
      { id: "review-b", name: "Started", type: "started", position: 1 },
      { id: "review-a", name: "In Review", type: "started", position: 5 },
    ]),
    updateIssue: vi.fn(async () => updated),
    createComment: vi.fn(async () => ({ id: "comment" })),
  };
  return {
    store,
    mappings,
    task,
    updated,
    client,
    bridge: createLinearMutationBridge({ client, mappings }),
  };
}

describe("LinearMutationBridge", () => {
  it("rejects a changed viewer before updating the Linear issue", async () => {
    const h = setup();

    await expect(
      h.bridge.claimTask(h.task.id, "viewer-a"),
    ).rejects.toMatchObject({
      code: "viewer_changed",
    });
    expect(h.client.updateIssue).not.toHaveBeenCalled();
  });

  it("reuses the persisted viewer only when the API key fingerprint matches", async () => {
    const h = setup();
    h.mappings.updateSyncState({
      ...h.mappings.getSyncState(),
      viewerId: "persisted-viewer",
      apiKeyFingerprint: "fingerprint-a",
    });
    const bridge = createLinearMutationBridge({
      client: async () => ({
        generation: 1,
        client: h.client,
        apiKeyFingerprint: "fingerprint-a",
      }),
      mappings: h.mappings,
    });

    await expect(bridge.claimTask(h.task.id)).resolves.toEqual({
      claimed: true,
      viewerId: "persisted-viewer",
    });
    expect(h.client.viewer).not.toHaveBeenCalled();
    expect(h.client.updateIssue).toHaveBeenCalledWith("issue", {
      assigneeId: "persisted-viewer",
    });
  });

  it("resolves the live viewer after a fingerprint mismatch or key rotation", async () => {
    const h = setup();
    h.mappings.updateSyncState({
      ...h.mappings.getSyncState(),
      viewerId: "old-viewer",
      apiKeyFingerprint: "old-key",
    });
    const newClient = {
      ...h.client,
      viewer: vi.fn(async () => ({ id: "new-viewer", name: "New Viewer" })),
      updateIssue: vi.fn(async () => ({
        ...h.updated,
        assignee: { id: "new-viewer" },
      })),
    };
    let runtime = {
      generation: 1,
      client: h.client,
      apiKeyFingerprint: "different-key",
    };
    const bridge = createLinearMutationBridge({
      client: async () => runtime,
      mappings: h.mappings,
    });

    await bridge.claimTask(h.task.id);
    expect(h.client.viewer).toHaveBeenCalledOnce();
    expect(h.client.updateIssue).toHaveBeenCalledWith("issue", {
      assigneeId: "viewer",
    });

    runtime = {
      generation: 2,
      client: newClient,
      apiKeyFingerprint: "rotated-key",
    };
    await bridge.claimTask(h.task.id);
    expect(newClient.viewer).toHaveBeenCalledOnce();
    expect(newClient.updateIssue).toHaveBeenCalledWith("issue", {
      assigneeId: "new-viewer",
    });
  });

  it("rejects a snapshot invalidated while the live viewer is pending", async () => {
    const h = setup();
    const before = h.mappings.getIssueMappingByTask(h.task.id);
    let resolveViewer!: (viewer: { id: string; name: string }) => void;
    vi.mocked(h.client.viewer).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveViewer = resolve;
        }),
    );
    let current = true;
    const bridge = createLinearMutationBridge({
      client: async () => ({
        generation: 1,
        client: h.client,
        apiKeyFingerprint: "key-a",
      }),
      mappings: h.mappings,
      isCurrentSnapshot: () => current,
    });

    const claim = bridge.claimTask(h.task.id, "viewer-a");
    await vi.waitFor(() => expect(h.client.viewer).toHaveBeenCalledOnce());
    current = false;
    resolveViewer({ id: "viewer-a", name: "Viewer A" });

    await expect(claim).rejects.toMatchObject({ code: "viewer_changed" });
    expect(h.client.updateIssue).not.toHaveBeenCalled();
    expect(h.mappings.getIssueMappingByTask(h.task.id)).toEqual(before);
  });

  it("rejects an unchanged assignee when its viewer snapshot became stale", async () => {
    const h = setup();
    const mapping = h.mappings.getIssueMappingByTask(h.task.id)!;
    h.mappings.upsertIssueMapping({
      ...mapping,
      assignee: {
        id: "viewer-a",
        name: "Viewer A",
        displayName: "Viewer A",
        initials: "VA",
        avatarUrl: null,
      },
    });
    const before = h.mappings.getIssueMappingByTask(h.task.id);
    let resolveViewer!: (viewer: { id: string; name: string }) => void;
    vi.mocked(h.client.viewer).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveViewer = resolve;
        }),
    );
    let current = true;
    const bridge = createLinearMutationBridge({
      client: async () => ({
        generation: 1,
        client: h.client,
        apiKeyFingerprint: "key-a",
      }),
      mappings: h.mappings,
      isCurrentSnapshot: () => current,
    });

    const claim = bridge.claimTask(h.task.id, "viewer-a");
    await vi.waitFor(() => expect(h.client.viewer).toHaveBeenCalledOnce());
    current = false;
    resolveViewer({ id: "viewer-a", name: "Viewer A" });

    await expect(claim).rejects.toMatchObject({ code: "viewer_changed" });
    expect(h.client.updateIssue).not.toHaveBeenCalled();
    expect(h.mappings.getIssueMappingByTask(h.task.id)).toEqual(before);
  });

  it("does not persist a claim when the snapshot rotates during the write", async () => {
    const h = setup();
    const before = h.mappings.getIssueMappingByTask(h.task.id);
    let resolveUpdate!: (issue: LinearIssue) => void;
    vi.mocked(h.client.updateIssue).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    let current = true;
    const bridge = createLinearMutationBridge({
      client: async () => ({
        generation: 1,
        client: h.client,
        apiKeyFingerprint: "key-a",
      }),
      mappings: h.mappings,
      isCurrentSnapshot: () => current,
    });

    const claim = bridge.claimTask(h.task.id, "viewer");
    await vi.waitFor(() => expect(h.client.updateIssue).toHaveBeenCalledOnce());
    current = false;
    resolveUpdate(h.updated);

    await expect(claim).rejects.toMatchObject({ code: "viewer_changed" });
    expect(h.mappings.getIssueMappingByTask(h.task.id)).toEqual(before);
  });

  it("does not change the mapping when an upstream claim fails", async () => {
    const h = setup();
    const before = h.mappings.getIssueMappingByTask(h.task.id);
    vi.mocked(h.client.updateIssue).mockRejectedValueOnce(new Error("failed"));

    await expect(h.bridge.claimTask(h.task.id)).rejects.toMatchObject({
      code: "linear_write_failed",
    });
    expect(h.mappings.getIssueMappingByTask(h.task.id)).toEqual(before);
  });

  it("returns a typed inactive-mapping error before resolving a claim viewer", async () => {
    const h = setup();
    h.mappings.setIssueMappingActive(h.task.id, false);

    await expect(h.bridge.claimTask(h.task.id)).rejects.toMatchObject({
      code: "inactive_mapping",
    });
    expect(h.client.viewer).not.toHaveBeenCalled();
    expect(h.client.updateIssue).not.toHaveBeenCalled();
  });

  it("awaits Linear before a synchronous commit and records deterministic in_review state", async () => {
    const h = setup();
    const prepared = await h.bridge.prepareTaskMutation(
      h.task,
      { status: "in_review" },
      "agent",
    );
    expect(h.store.tasks.getTask(h.task.id)?.status).toBe("todo");
    expect(h.client.updateIssue).toHaveBeenCalledWith("issue", {
      stateId: "review-a",
    });
    h.store.transaction(() => prepared.commit(h.store.tasks));
    expect(h.store.tasks.getTask(h.task.id)?.status).toBe("in_review");
    expect(h.mappings.getIssueMappingByTask(h.task.id)?.linearStateId).toBe(
      "review-a",
    );
  });

  it("clears cached workflow states when credentials rotate", async () => {
    const h = setup();
    await h.bridge.prepareTaskMutation(
      h.task,
      { status: "in_review" },
      "agent",
    );
    h.bridge.clearWorkflowStateCache();
    await h.bridge.prepareTaskMutation(
      h.task,
      { status: "in_review" },
      "agent",
    );
    expect(h.client.teamStates).toHaveBeenCalledTimes(2);
  });

  it("binds overlapping state lookup and mutation to one client generation", async () => {
    const h = setup();
    let releaseOld!: (
      states: Awaited<ReturnType<LinearClient["teamStates"]>>,
    ) => void;
    vi.mocked(h.client.teamStates).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseOld = resolve;
        }),
    );
    const newClient: LinearClient = {
      ...h.client,
      teamStates: vi.fn(async () => [
        { id: "new-review", name: "In Review", type: "started", position: 1 },
      ]),
      updateIssue: vi.fn(async () => ({
        ...h.updated,
        state: {
          id: "new-review",
          name: "In Review",
          type: "started",
          position: 1,
        },
      })),
    };
    let runtime = { generation: 1, client: h.client };
    const bridge = createLinearMutationBridge({
      client: async () => runtime,
      mappings: h.mappings,
    });

    const first = bridge.prepareTaskMutation(
      h.task,
      { status: "in_review" },
      "agent",
    );
    await vi.waitFor(() => expect(h.client.teamStates).toHaveBeenCalledOnce());
    runtime = { generation: 2, client: newClient };
    bridge.clearWorkflowStateCache();
    releaseOld([
      { id: "old-review", name: "In Review", type: "started", position: 1 },
    ]);
    await first;
    expect(h.client.updateIssue).toHaveBeenCalledWith("issue", {
      stateId: "old-review",
    });
    expect(newClient.updateIssue).not.toHaveBeenCalled();

    await bridge.prepareTaskMutation(h.task, { status: "in_review" }, "agent");
    expect(newClient.teamStates).toHaveBeenCalledOnce();
    expect(newClient.updateIssue).toHaveBeenCalledWith("issue", {
      stateId: "new-review",
    });
    expect(h.client.teamStates).toHaveBeenCalledOnce();
  });

  it("leaves BB unchanged when Linear rejects and bypasses echo for linear-sync", async () => {
    const h = setup();
    vi.mocked(h.client.updateIssue).mockRejectedValueOnce(
      new Error("secret upstream detail"),
    );
    await expect(
      h.bridge.prepareTaskMutation(h.task, { title: "Rejected" }, "cli"),
    ).rejects.toMatchObject({ code: "linear_write_failed" });
    expect(h.store.tasks.getTask(h.task.id)?.title).toBe("Before");
    const inbound = await h.bridge.prepareTaskMutation(
      h.task,
      { title: "Inbound" },
      "linear-sync",
    );
    inbound.commit(h.store.tasks);
    expect(h.store.tasks.getTask(h.task.id)?.title).toBe("Inbound");
    expect(h.client.updateIssue).toHaveBeenCalledTimes(1);
  });

  it("refuses outbound edits and comments from an inactive historical mapping", async () => {
    const h = setup();
    h.mappings.setIssueMappingActive(h.task.id, false);
    await expect(
      h.bridge.prepareTaskMutation(h.task, { title: "Stale edit" }, "user"),
    ).rejects.toMatchObject({
      code: "inactive_mapping",
      message: expect.stringContaining("read-only historical"),
    });
    await expect(
      h.bridge.prepareUserComment(h.task.id, "stale comment", "user"),
    ).rejects.toMatchObject({ code: "inactive_mapping" });
    expect(h.client.updateIssue).not.toHaveBeenCalled();
    expect(h.client.createComment).not.toHaveBeenCalled();
    expect(() => h.bridge.assertAttachmentAllowed(h.task.id)).toThrow(
      LinearAttachmentError,
    );
    expect(h.bridge.isMappedTask(h.task.id)).toBe(true);
  });

  it("preserves Linear rate limiting and retry metadata", async () => {
    const h = setup();
    vi.mocked(h.client.updateIssue).mockRejectedValueOnce(
      new LinearApiError(
        "LINEAR_RATE_LIMITED",
        "Linear is rate limited. Try again later.",
        new Date("2026-08-08T01:00:00Z"),
      ),
    );
    await expect(
      h.bridge.prepareTaskMutation(h.task, { title: "Later" }, "user"),
    ).rejects.toMatchObject({
      code: "linear_rate_limited",
      message: "Linear is rate limited. Try again later.",
      retryAt: "2026-08-08T01:00:00.000Z",
    });
  });

  it("normalizes mapped titles before comparing and writing to Linear", async () => {
    const h = setup();
    await h.bridge.prepareTaskMutation(h.task, { title: "  After  " }, "user");
    expect(h.client.updateIssue).toHaveBeenCalledWith("issue", {
      title: "After",
    });
  });

  it("records mutation diagnostics without erasing sync retry state", () => {
    const h = setup();
    h.mappings.updateSyncState({
      lastSuccessfulSyncAt: "2026-08-08T00:00:00.000Z",
      lastAttemptAt: "2026-08-08T00:05:00.000Z",
      lastError: "Linear is rate limited. Try again later.",
      lastErrorCode: "LINEAR_RATE_LIMITED",
      retryAt: "2026-08-08T01:00:00.000Z",
    });

    h.bridge.recordSyncDiagnostic(
      "LINEAR_RATE_LIMITED",
      "A mapped write was rate limited.",
      "2026-08-08T02:00:00.000Z",
    );

    expect(h.mappings.getSyncState()).toEqual({
      viewerId: null,
      viewerName: null,
      viewerDisplayName: null,
      apiKeyFingerprint: null,
      lastSuccessfulSyncAt: "2026-08-08T00:00:00.000Z",
      lastAttemptAt: "2026-08-08T00:05:00.000Z",
      lastError: "A mapped write was rate limited.",
      lastErrorCode: "LINEAR_RATE_LIMITED",
      retryAt: "2026-08-08T02:00:00.000Z",
    });
  });

  it("writes user comments only and rejects mapped attachment references", async () => {
    const h = setup();
    await expect(
      h.bridge.prepareUserComment(
        h.task.id,
        "see /api/v1/plugins/tasks/http/attachments/download?x=1",
        "user",
      ),
    ).rejects.toBeInstanceOf(LinearAttachmentError);
    expect(() => h.bridge.assertAttachmentAllowed(h.task.id)).toThrow(
      LinearAttachmentError,
    );
    const prepared = await h.bridge.prepareUserComment(
      h.task.id,
      "hello",
      "user",
    );
    prepared.commit(h.store.tasks, {
      taskId: h.task.id,
      kind: "user",
      authorName: "Me",
      presetName: null,
      threadId: null,
      body: "hello",
      notifiedCount: 0,
    });
    expect(h.client.createComment).toHaveBeenCalledWith("issue", "hello");
  });
});
