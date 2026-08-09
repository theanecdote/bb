import { createFakePluginHost } from "@bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../api/index.js";
import { DEFAULT_COLOR } from "../shared/project-metadata.js";
import { createLinearMappingStore } from "./store.js";
import {
  createLinearSyncService,
  matchLinearProjectsToBbProjects,
} from "./sync.js";
import { LinearApiError, LinearRequestCanceled } from "./client.js";
import type { LinearClient, LinearIssue } from "./types.js";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposals.length) await disposals.pop()!();
});

function issue(overrides: Partial<LinearIssue> = {}): LinearIssue {
  return {
    id: "issue-1",
    identifier: "PER-2165",
    title: "Projected",
    description: "Markdown",
    priority: 2,
    dueDate: "2026-08-20",
    url: "https://linear.app/PER-2165",
    updatedAt: "2026-08-08T00:00:00.000Z",
    archivedAt: null,
    assignee: { id: "viewer" },
    project: null,
    labelIds: [],
    team: { id: "team-per", key: "PER", name: "People" },
    state: { id: "started", name: "Started", type: "started", position: 1 },
    ...overrides,
  };
}

function setup(active: LinearIssue[] = [issue()]) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "linear-sync-test",
  });
  disposals.push(() => harness.dispose());
  const database = bb.storage.database();
  const store = createStore(database);
  const mappings = createLinearMappingStore(database);
  const client: LinearClient = {
    viewer: vi.fn(async () => ({ id: "viewer", name: "Viewer" })),
    viewerAssignedIssues: vi.fn(async () => ({
      viewerId: "viewer",
      viewerName: "Viewer",
      viewerDisplayName: "Viewer Display",
      issues: active,
    })),
    projects: vi.fn(async () =>
      [
        ...new Map(
          active
            .filter((item) => item.project)
            .map((item) => [item.project!.id, item.project!]),
        ).values(),
      ].map((project) => ({
        ...project,
        icon: null,
        color: "#5e6ad2",
      })),
    ),
    activeProjectIssues: vi.fn(async () => []),
    issueLabels: vi.fn(async () => [
      ...new Map(
        active.flatMap((item) =>
          item.labelIds.map((labelId) => [
            labelId,
            { id: labelId, name: labelId, color: "#bec2c8", team: null },
          ]),
        ),
      ).values(),
    ]),
    blockingRelationsByIssueIds: vi.fn(async () => []),
    issuesByIds: vi.fn(async () => []),
    teamStates: vi.fn(async () => []),
    updateIssue: vi.fn(),
    createComment: vi.fn(),
  };
  const taskEvents = vi.fn(),
    projectEvents = vi.fn(),
    warn = vi.fn();
  const listBbProjects = vi.fn(
    async () => [] as { id: string; name: string }[],
  );
  const service = createLinearSyncService({
    client,
    mappings,
    store,
    listBbProjects,
    warn,
    publishTaskChanged: taskEvents,
    publishProjectChanged: projectEvents,
    now: () => new Date("2026-08-08T12:00:00.000Z"),
  });
  return {
    database,
    store,
    mappings,
    client,
    service,
    listBbProjects,
    taskEvents,
    projectEvents,
    warn,
  };
}

describe("Linear project exact name matching", () => {
  it("matches case-insensitively without changing other characters", () => {
    expect(
      matchLinearProjectsToBbProjects(
        [
          { id: "linear-1", name: "CAFÉ" },
          { id: "linear-2", name: "Product" },
          { id: "linear-3", name: "Product " },
          { id: "linear-4", name: "Cafe\u0301" },
        ],
        [
          { id: "proj_cafe", name: "café" },
          { id: "proj_product", name: "product" },
        ],
      ),
    ).toEqual([
      { linearProjectId: "linear-1", bbProjectId: "proj_cafe" },
      { linearProjectId: "linear-2", bbProjectId: "proj_product" },
    ]);
  });

  it("does not match absent or duplicate case-folded BB project names", () => {
    expect(
      matchLinearProjectsToBbProjects(
        [
          { id: "linear-1", name: "Duplicate" },
          { id: "linear-2", name: "Missing" },
        ],
        [
          { id: "proj_one", name: "duplicate" },
          { id: "proj_two", name: "DUPLICATE" },
        ],
      ),
    ).toEqual([]);
  });
});

describe("Linear projection and reconciliation", () => {
  it("imports active project issues that are not assigned to the viewer", async () => {
    const h = setup([]);
    const rosterIssue = issue({
      id: "roster-issue",
      identifier: "PER-2185",
      assignee: null,
      project: { id: "roster", name: "Roster" },
    });
    vi.mocked(h.client.projects).mockResolvedValue([
      { id: "roster", name: "Roster", icon: null, color: "#eb5757" },
    ]);
    vi.mocked(h.client.activeProjectIssues).mockResolvedValue([rosterIssue]);

    expect((await h.service.sync()).ok).toBe(true);
    const project = h.store.tasks.listProjects()[0]!;
    expect(h.store.tasks.listTasks({ projectId: project.id })).toEqual([
      expect.objectContaining({ key: "PER-2185" }),
    ]);
    expect(h.mappings.getActiveIssueMapping("roster-issue")).toMatchObject({
      linearProjectId: "roster",
    });
    expect(h.mappings.listLinearProjects()).toEqual({
      projects: [
        expect.objectContaining({
          id: "roster",
          name: "Roster",
          issueCount: 1,
        }),
      ],
      withoutProjectCount: 0,
    });
  });

  it("maps fields and states, preserves no-op revisions, and logs unknown states once", async () => {
    const unknown = issue({
      state: { id: "mystery", name: "Mystery", type: "future", position: 1 },
    });
    const h = setup([unknown]);
    expect((await h.service.sync()).ok).toBe(true);
    const project = h.store.tasks.listProjects()[0]!;
    const task = h.store.tasks.listTasks({ projectId: project.id })[0]!;
    expect(project).toMatchObject({ prefix: "PER", color: DEFAULT_COLOR });
    expect(task).toMatchObject({
      key: "PER-2165",
      description: "Markdown",
      priority: "high",
      dueDate: "2026-08-20",
      status: "backlog",
    });
    const cursor = h.store.tasks.listTasksPage({
      projectId: project.id,
      limit: 1,
    }).nextCursor;
    await h.service.sync();
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.taskEvents).toHaveBeenCalledTimes(2);
    expect(() =>
      h.store.tasks.listTasksPage({
        projectId: project.id,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      }),
    ).not.toThrow();
  });

  it("validates the complete snapshot before creating any team", async () => {
    const h = setup([
      issue(),
      issue({
        id: "bad",
        identifier: "bad-1",
        team: { id: "bad", key: "bad", name: "Bad" },
      }),
    ]);
    await expect(h.service.sync()).resolves.toMatchObject({
      ok: false,
      error: { code: "LINEAR_MAPPING_ERROR" },
    });
    expect(h.store.tasks.listProjects()).toHaveLength(0);
    expect(h.service.getStatus()).toMatchObject({
      viewerName: null,
      activeIssueCount: 0,
    });
  });

  it("rejects local prefix drift but adopts a remote team name change", async () => {
    const active = [issue()];
    const h = setup(active);
    expect((await h.service.sync()).ok).toBe(true);
    const project = h.store.tasks.listProjects()[0]!;

    h.store.tasks.updateProject(project.id, { prefix: "LOCAL" });
    await expect(h.service.sync()).resolves.toMatchObject({
      ok: false,
      error: { code: "LINEAR_MAPPING_ERROR" },
    });

    h.store.tasks.updateProject(project.id, { prefix: "PER" });
    active[0] = issue({
      team: { id: "team-per", key: "PER", name: "People Operations" },
    });
    expect((await h.service.sync()).ok).toBe(true);
    expect(h.store.tasks.getProject(project.id)?.name).toBe(
      "People Operations",
    );
    expect(h.mappings.getTeamMapping("team-per")?.teamName).toBe(
      "People Operations",
    );
  });

  it("preserves in_review for an unchanged state id and replaces it when state id changes", async () => {
    const active = [issue()];
    const h = setup(active);
    await h.service.sync();
    const task = h.store.tasks.listTasks()[0]!;
    h.store.tasks.updateTask(task.id, { status: "in_review" });
    active[0] = issue({ updatedAt: "2026-08-09T00:00:00.000Z" });
    await h.service.sync();
    expect(h.store.tasks.getTask(task.id)?.status).toBe("in_review");
    active[0] = issue({
      updatedAt: "2026-08-10T00:00:00.000Z",
      state: { id: "done", name: "Done", type: "completed", position: 2 },
    });
    await h.service.sync();
    expect(h.store.tasks.getTask(task.id)?.status).toBe("done");
  });

  it("projects issues by Linear project and follows project moves", async () => {
    const active = [issue({ project: { id: "project-a", name: "Alpha" } })];
    const h = setup(active);
    await h.service.sync();
    const task = h.store.tasks.listTasks()[0]!;
    expect(h.mappings.getIssueMappingByTask(task.id)).toMatchObject({
      linearProjectId: "project-a",
      linearProjectName: "Alpha",
    });
    expect(h.mappings.listLinearProjects()).toEqual({
      projects: [
        {
          id: "project-a",
          name: "Alpha",
          icon: null,
          color: "#5e6ad2",
          issueCount: 1,
        },
      ],
      withoutProjectCount: 0,
    });

    active[0] = issue({
      project: { id: "project-b", name: "Beta" },
      updatedAt: "2026-08-09T00:00:00.000Z",
    });
    await h.service.sync();
    expect(h.mappings.listLinearProjects()).toEqual({
      projects: [
        {
          id: "project-b",
          name: "Beta",
          icon: null,
          color: "#5e6ad2",
          issueCount: 1,
        },
      ],
      withoutProjectCount: 0,
    });
    expect(h.store.tasks.listTasks({ linearProjectId: "project-a" })).toEqual(
      [],
    );
    expect(h.store.tasks.listTasks({ linearProjectId: "project-b" })).toEqual([
      expect.objectContaining({ id: task.id }),
    ]);
  });

  it("imports the complete project and label catalogs plus blocking relations", async () => {
    const dependency = issue({
      id: "issue-2",
      identifier: "PER-2166",
      title: "Dependency",
    });
    const active = [
      issue({
        project: { id: "project-a", name: "Alpha" },
        labelIds: ["label-api"],
      }),
      dependency,
    ];
    const h = setup(active);
    vi.mocked(h.client.projects).mockResolvedValue([
      { id: "project-a", name: "Alpha", icon: "Ship", color: "#eb5757" },
      { id: "project-empty", name: "Roster", icon: null, color: "#eb5757" },
    ]);
    vi.mocked(h.client.issueLabels).mockResolvedValue([
      {
        id: "label-api",
        name: "API",
        color: "#4F46E5",
        team: null,
      },
      {
        id: "label-unused",
        name: "Unused",
        color: "#bec2c8",
        team: { id: "team-per" },
      },
    ]);
    vi.mocked(h.client.blockingRelationsByIssueIds).mockResolvedValue([
      {
        linearIssueId: "issue-1",
        blocks: [],
        blockedBy: [
          {
            id: dependency.id,
            identifier: dependency.identifier,
            title: dependency.title,
            url: dependency.url,
          },
        ],
      },
    ]);

    expect((await h.service.sync()).ok).toBe(true);
    expect(h.mappings.listLinearProjects()).toEqual({
      projects: [
        {
          id: "project-a",
          name: "Alpha",
          icon: "Ship",
          color: "#eb5757",
          issueCount: 1,
        },
        {
          id: "project-empty",
          name: "Roster",
          icon: null,
          color: "#eb5757",
          issueCount: 0,
        },
      ],
      withoutProjectCount: 1,
    });
    const task = h.store.tasks.getTaskByKey("PER-2165")!;
    expect(h.store.tasks.listLabels(task.projectId)).toEqual([
      expect.objectContaining({ name: "API", color: "#4F46E5" }),
      expect.objectContaining({ name: "Unused", color: "#bec2c8" }),
    ]);
    expect(h.store.tasks.listLabelsForTask(task.id)).toEqual([
      expect.objectContaining({ name: "API" }),
    ]);
    expect(h.mappings.listBlockingRelationsByTask(task.id)).toEqual([
      expect.objectContaining({
        direction: "blocked_by",
        identifier: "PER-2166",
        taskKey: "PER-2166",
      }),
    ]);
  });

  it("reconciles terminal state before archive and later reactivates the same task", async () => {
    const active = [issue()];
    const h = setup(active);
    await h.service.sync();
    const task = h.store.tasks.listTasks()[0]!;
    active.splice(0);
    vi.mocked(h.client.issuesByIds).mockResolvedValueOnce([
      issue({
        archivedAt: "2026-08-09T00:00:00Z",
        state: { id: "done", name: "Done", type: "completed", position: 2 },
      }),
    ]);
    await h.service.sync();
    expect(h.store.tasks.getTask(task.id)?.status).toBe("done");
    expect(h.mappings.getActiveIssueMapping("issue-1")).toBeUndefined();
    active.push(issue());
    await h.service.sync();
    expect(h.mappings.getActiveIssueMapping("issue-1")?.taskId).toBe(task.id);
  });

  it("preserves the old mapped task and creates one active mapping after a cross-team move", async () => {
    const active = [issue()];
    const h = setup(active);
    await h.service.sync();
    const oldTask = h.store.tasks.listTasks()[0]!;

    active[0] = issue({
      identifier: "ENG-42",
      team: { id: "team-eng", key: "ENG", name: "Engineering" },
      updatedAt: "2026-08-09T00:00:00.000Z",
    });
    expect(await h.service.sync()).toMatchObject({ ok: true, createdTasks: 1 });
    const tasks = h.store.tasks.listTasks();
    expect(tasks).toHaveLength(2);
    const newTask = tasks.find((task) => task.id !== oldTask.id)!;
    expect(newTask.key).toBe("ENG-42");
    expect(h.mappings.getIssueMappingByTask(oldTask.id)).toMatchObject({
      linearIssueId: "issue-1",
      identifier: "PER-2165",
      active: false,
    });
    expect(h.mappings.getIssueMappingByTask(newTask.id)).toMatchObject({
      linearIssueId: "issue-1",
      identifier: "ENG-42",
      active: true,
    });
    expect(h.mappings.getActiveIssueMapping("issue-1")?.taskId).toBe(
      newTask.id,
    );

    expect(await h.service.sync()).toMatchObject({
      ok: true,
      createdTasks: 0,
      updatedTasks: 0,
    });
    expect(h.store.tasks.listTasks()).toHaveLength(2);
    expect(h.mappings.listActiveIssueMappings()).toHaveLength(1);
  });

  it("returns one promise for concurrent calls and records safe failures", async () => {
    const h = setup([]);
    let release!: () => void;
    vi.mocked(h.client.viewerAssignedIssues).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ viewerId: "viewer", viewerName: "Viewer", issues: [] });
        }),
    );
    const first = h.service.sync(),
      second = h.service.sync();
    expect(first).toBe(second);
    release();
    await first;
    vi.mocked(h.client.viewerAssignedIssues).mockRejectedValueOnce(
      new Error("secret details"),
    );
    const failed = await h.service.sync();
    expect(failed).toMatchObject({
      ok: false,
      error: { message: "Linear synchronization failed" },
    });
    expect(h.warn).toHaveBeenCalledWith("Linear sync internal failure: Error");
    expect(h.warn).not.toHaveBeenCalledWith(expect.stringContaining("secret"));
    vi.mocked(h.client.viewerAssignedIssues).mockRejectedValueOnce(
      Object.assign(new Error("database details"), { code: "SQLITE_BUSY" }),
    );
    await h.service.sync();
    expect(h.warn).toHaveBeenCalledWith(
      "Linear sync internal failure: Error (SQLITE_BUSY)",
    );
    vi.mocked(h.client.viewerAssignedIssues).mockRejectedValueOnce(
      "raw secret",
    );
    await h.service.sync();
    expect(h.warn).toHaveBeenCalledWith(
      "Linear sync internal failure: non-error rejection",
    );
    expect(h.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("raw secret"),
    );
    expect(h.service.getStatus().lastSuccessfulSyncAt).toBe(
      "2026-08-08T12:00:00.000Z",
    );
  });

  it("persists typed failure status across recreation without changing successful data", async () => {
    const h = setup([]);
    await h.service.sync();
    const success = h.service.getStatus().lastSuccessfulSyncAt;
    vi.mocked(h.client.viewerAssignedIssues).mockRejectedValueOnce(
      new LinearApiError(
        "LINEAR_RATE_LIMITED",
        "Linear is rate limited. Try again later.",
        new Date("2026-08-08T13:00:00.000Z"),
      ),
    );
    await h.service.sync();
    const recreated = createLinearSyncService({
      client: h.client,
      mappings: h.mappings,
      store: h.store,
      listBbProjects: h.listBbProjects,
    });
    expect(recreated.getStatus()).toMatchObject({
      lastSuccessfulSyncAt: success,
      retryAt: "2026-08-08T13:00:00.000Z",
      lastError: {
        code: "LINEAR_RATE_LIMITED",
        message: "Linear is rate limited. Try again later.",
      },
    });
  });

  it("refreshes derived targets on sync without changing task overrides", async () => {
    const active = [
      issue({ project: { id: "linear-product", name: "Product" } }),
    ];
    const h = setup(active);
    const transaction = vi.spyOn(h.store, "transaction");
    h.listBbProjects.mockImplementationOnce(async () => {
      expect(transaction).not.toHaveBeenCalled();
      return [{ id: "proj_product", name: "product" }];
    });

    expect((await h.service.sync()).ok).toBe(true);
    expect(h.client.updateIssue).not.toHaveBeenCalled();
    const task = h.store.tasks.listTasks()[0]!;
    const tracker = h.store.tasks.getProject(task.projectId)!;
    h.store.tasks.updateProject(tracker.id, {
      linkedBbProjectId: "proj_tracker",
    });
    expect(h.store.resolvedExecutionTargets([task.id]).get(task.id)).toEqual({
      bbProjectId: "proj_product",
      source: "linear_project",
    });

    h.store.setExecutionTarget(task.id, "proj_override");
    h.listBbProjects.mockResolvedValue([
      { id: "proj_product", name: "Renamed product" },
    ]);
    expect((await h.service.sync()).ok).toBe(true);
    expect(h.store.executionTargets([task.id]).get(task.id)).toBe(
      "proj_override",
    );
    expect(h.store.resolvedExecutionTargets([task.id]).get(task.id)).toEqual({
      bbProjectId: "proj_override",
      source: "task",
    });

    h.store.setExecutionTarget(task.id, null);
    expect(h.store.resolvedExecutionTargets([task.id]).get(task.id)).toEqual({
      bbProjectId: "proj_tracker",
      source: "tracker_project",
    });
    expect(h.listBbProjects).toHaveBeenCalledTimes(2);
  });

  it("persists viewer identity and key fingerprint for status after service recreation", async () => {
    const h = setup([]);
    const service = createLinearSyncService({
      client: async () => ({
        client: h.client,
        apiKeyFingerprint: "fingerprint-a",
      }),
      mappings: h.mappings,
      store: h.store,
      listBbProjects: h.listBbProjects,
    });
    await service.sync();

    expect(h.mappings.getSyncState()).toMatchObject({
      viewerId: "viewer",
      viewerName: "Viewer",
      viewerDisplayName: "Viewer Display",
      apiKeyFingerprint: "fingerprint-a",
    });
    const successfulAt = h.mappings.getSyncState().lastSuccessfulSyncAt;
    const reloadedMappings = createLinearMappingStore(h.database);
    const recreated = createLinearSyncService({
      client: h.client,
      mappings: reloadedMappings,
      store: h.store,
      listBbProjects: h.listBbProjects,
    });
    expect(recreated.getStatus()).toMatchObject({
      viewerId: "viewer",
      viewerName: "Viewer",
      viewerDisplayName: "Viewer Display",
      lastSuccessfulSyncAt: successfulAt,
    });
  });

  it("does not persist caller cancellation as an API failure", async () => {
    const h = setup([]);
    vi.mocked(h.client.viewerAssignedIssues).mockRejectedValueOnce(
      new LinearRequestCanceled(),
    );
    await expect(h.service.sync(AbortSignal.abort())).rejects.toBeInstanceOf(
      LinearRequestCanceled,
    );
    expect(h.mappings.getSyncState()).toMatchObject({
      lastAttemptAt: null,
      lastError: null,
      lastErrorCode: null,
    });
  });

  it("uses one client snapshot for the complete flight and forwards its signal", async () => {
    const h = setup([]);
    const controller = new AbortController();
    const first = h.client;
    const second = { ...h.client, viewerAssignedIssues: vi.fn() };
    let selected: LinearClient = first;
    let release!: () => void;
    vi.mocked(first.viewerAssignedIssues).mockImplementationOnce((signal) => {
      expect(signal).toBe(controller.signal);
      return new Promise((resolve) => {
        release = () =>
          resolve({ viewerId: "viewer", viewerName: "Viewer", issues: [] });
      });
    });
    const service = createLinearSyncService({
      client: async () => selected,
      mappings: h.mappings,
      store: h.store,
      listBbProjects: h.listBbProjects,
    });
    const flight = service.sync(controller.signal);
    await vi.waitFor(() =>
      expect(first.viewerAssignedIssues).toHaveBeenCalledOnce(),
    );
    selected = second;
    expect(service.sync()).toBe(flight);
    release();
    await flight;
    expect(second.viewerAssignedIssues).not.toHaveBeenCalled();
  });

  it("discards a completed snapshot after its credential generation changes", async () => {
    const h = setup();
    let currentGeneration = 1;
    let release!: () => void;
    vi.mocked(h.client.viewerAssignedIssues).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              viewerId: "viewer-a",
              viewerName: "A",
              issues: [issue()],
            });
        }),
    );
    const service = createLinearSyncService({
      client: async () => ({
        generation: currentGeneration,
        apiKeyFingerprint: `key-${currentGeneration}`,
        client: h.client,
      }),
      isCurrentSnapshot: (snapshot) =>
        snapshot.generation === currentGeneration,
      mappings: h.mappings,
      store: h.store,
      listBbProjects: h.listBbProjects,
    });

    const oldFlight = service.sync();
    await vi.waitFor(() =>
      expect(h.client.viewerAssignedIssues).toHaveBeenCalledOnce(),
    );
    currentGeneration = 2;
    h.mappings.clearViewerIdentity();
    release();
    await expect(oldFlight).resolves.toMatchObject({ ok: false });
    expect(h.mappings.getSyncState().viewerId).toBeNull();
    expect(h.store.tasks.listTasks({})).toHaveLength(0);

    vi.mocked(h.client.viewerAssignedIssues).mockResolvedValueOnce({
      viewerId: "viewer-b",
      viewerName: "B",
      issues: [],
    });
    await expect(service.sync()).resolves.toMatchObject({ ok: true });
    expect(h.mappings.getSyncState()).toMatchObject({
      viewerId: "viewer-b",
      apiKeyFingerprint: "key-2",
    });
  });

  it("discards an old credential request failure before mutating sync state", async () => {
    const h = setup();
    let currentGeneration = 1;
    let rejectOldRequest!: (error: Error) => void;
    vi.mocked(h.client.viewerAssignedIssues).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOldRequest = reject;
        }),
    );
    const service = createLinearSyncService({
      client: async () => ({
        generation: currentGeneration,
        apiKeyFingerprint: `key-${currentGeneration}`,
        client: h.client,
      }),
      isCurrentSnapshot: (snapshot) =>
        snapshot.generation === currentGeneration,
      mappings: h.mappings,
      store: h.store,
      listBbProjects: h.listBbProjects,
      warn: h.warn,
    });

    const oldFlight = service.sync();
    await vi.waitFor(() =>
      expect(h.client.viewerAssignedIssues).toHaveBeenCalledOnce(),
    );
    currentGeneration = 2;
    h.mappings.clearViewerIdentity();
    rejectOldRequest(
      Object.assign(new Error("old key rejected"), {
        rejectedCredentials: true,
      }),
    );

    await expect(oldFlight).resolves.toMatchObject({ ok: false });
    expect(service.getStatus()).toMatchObject({
      viewerId: null,
      viewerName: null,
      viewerDisplayName: null,
      activeIssueCount: 0,
      lastAttemptAt: null,
      lastError: null,
    });
    expect(service.rejectedCredentials()).toBe(false);
    expect(h.mappings.getSyncState()).toMatchObject({
      viewerId: null,
      apiKeyFingerprint: null,
      lastAttemptAt: null,
      lastError: null,
    });
    expect(h.store.tasks.listProjects()).toHaveLength(0);
    expect(h.store.tasks.listTasks({})).toHaveLength(0);
    expect(h.mappings.listLinearProjects().projects).toHaveLength(0);
    expect(h.warn).not.toHaveBeenCalled();

    vi.mocked(h.client.viewerAssignedIssues).mockResolvedValueOnce({
      viewerId: "viewer-b",
      viewerName: "B",
      viewerDisplayName: "Viewer B",
      issues: [],
    });
    await expect(service.sync()).resolves.toMatchObject({ ok: true });
    expect(service.getStatus()).toMatchObject({
      viewerId: "viewer-b",
      viewerName: "B",
      lastError: null,
    });
    expect(h.mappings.getSyncState().apiKeyFingerprint).toBe("key-2");
  });
});
