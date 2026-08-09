// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@bb/plugin-sdk/testing/app";
import type { Task } from "../../shared/contract.js";

window.matchMedia ??= (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
});
window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../../app"));
const { BulkToolbar } = await import("./bulk-toolbar");
const { TasksRefreshProvider } = await import("../../shell/refresh");

function BulkToolbarSlot(props: React.ComponentProps<typeof BulkToolbar>) {
  return (
    <TasksRefreshProvider>
      <BulkToolbar {...props} />
    </TasksRefreshProvider>
  );
}

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK_IDS = [
  "01HZZZZZZZZZZZZZZZZZZZZZT1",
  "01HZZZZZZZZZZZZZZZZZZZZZT2",
  "01HZZZZZZZZZZZZZZZZZZZZZT3",
] as const;
const taskId = (index: number) =>
  `01HZZZZZZZZZZZZZZZZZZ${String(index).padStart(4, "0")}`;
const PRESET_ID = "01HZZZZZZZZZZZZZZZZZZZZZE1";

const project = {
  id: PROJECT_ID,
  name: "Tasks Plugin",
  prefix: "TSK",
  nextTaskNumber: 4,
  color: "blue",
  folderId: null,
  linkedBbProjectId: null,
  createdAt: "2026-08-09T00:00:00.000Z",
};
const preset = {
  id: PRESET_ID,
  name: "Frontend agent",
  providerId: "claude-code",
  modelId: "claude-sonnet-5",
  reasoningLevel: "medium",
  permissionMode: "accept-edits" as const,
  environmentKind: "project-default" as const,
  baseBranch: null,
  machineId: null,
  instructions: "",
  builtin: false,
  createdAt: "2026-08-09T00:00:00.000Z",
};

function task(index: number, linearSource: Task["linearSource"] = null): Task {
  return {
    id: TASK_IDS[index - 1] ?? taskId(index),
    projectId: PROJECT_ID,
    number: index,
    key: `TSK-${index}`,
    title: `Task ${index}`,
    description: "",
    status: "todo",
    priority: "none",
    dueDate: null,
    parentTaskId: null,
    position: index,
    createdAt: "2026-08-09T00:00:00.000Z",
    updatedAt: "2026-08-09T00:00:00.000Z",
    labelIds: [],
    linearMapped: linearSource !== null,
    executionTarget: null,
    linearSource,
  };
}

const mapped = (active: boolean, assigneeId: string | null = "other") => ({
  identifier: "ENG-1",
  url: "https://linear.app/acme/issue/ENG-1",
  active,
  assignee:
    assigneeId === null
      ? null
      : {
          id: assigneeId,
          name: "Other Owner",
          displayName: "Other Owner",
          initials: "OO",
          avatarUrl: null,
        },
});

function renderList(
  options: {
    tasks?: Task[];
    listTasks?: () => unknown;
    presets?: (typeof preset)[];
    listPresets?: () => unknown;
    delegateMany?: (input: Record<string, unknown>) => unknown;
    executionTargetsSet?: (input: Record<string, unknown>) => unknown;
    executionTargetsClear?: (input: Record<string, unknown>) => unknown;
    linearStatus?: () => unknown;
  } = {},
) {
  const tasks = options.tasks ?? [task(1), task(2)];
  return renderSlot(
    app.navPanels[0]!,
    { subPath: PROJECT_ID },
    {
      rpc: {
        listProjects: () => ({ projects: [project] }),
        listBbProjects: () => ({
          bbProjects: [{ id: "proj_frontend", name: "Frontend" }],
        }),
        linearStatus:
          options.linearStatus ??
          (() => ({
            configured: true,
            viewerId: "viewer-1",
            viewerName: "fallback@example.com",
            viewerDisplayName: "Persisted Viewer",
          })),
        listFolders: () => ({ folders: [] }),
        listPresets:
          options.listPresets ??
          (() => ({ presets: options.presets ?? [preset] })),
        sidebarSummary: () => ({ projects: [] }),
        listLabels: () => ({ labels: [] }),
        listTasks: options.listTasks ?? (() => ({ ok: true, tasks })),
        listTaskThreads: () => ({ taskThreads: [] }),
        listComments: () => ({ comments: [] }),
        listAttachments: () => ({ attachments: [] }),
        delegateMany: options.delegateMany ?? (() => ({ results: [] })),
        executionTargetsSet:
          options.executionTargetsSet ?? (() => ({ results: [] })),
        executionTargetsClear: options.executionTargetsClear ?? (() => ({})),
      },
    },
  );
}

async function selectAll(slot: ReturnType<typeof renderList>) {
  await slot.findByText("TSK-1");
  fireEvent.click(slot.getByRole("button", { name: "Select all displayed" }));
  await slot.findByRole("toolbar", { name: "Bulk task actions" });
}

function confirm(slot: ReturnType<typeof renderList>, name: string) {
  const dialog = slot.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name }));
}

describe("BulkToolbar", () => {
  it("omits agent fields for assign even when their controls have values", async () => {
    const delegateMany = vi.fn(() => ({
      results: TASK_IDS.slice(0, 2).map((taskId) => ({
        ok: true as const,
        taskId,
        claimed: true,
      })),
    }));
    const slot = renderList({ delegateMany });
    await selectAll(slot);
    fireEvent.change(slot.getByLabelText("Agent preset"), {
      target: { value: PRESET_ID },
    });
    fireEvent.change(slot.getByLabelText("Command"), {
      target: { value: "Run the focused suite" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Assign", exact: true }));
    confirm(slot, "Assign");

    await waitFor(() => expect(delegateMany).toHaveBeenCalledOnce());
    expect(delegateMany.mock.calls[0]![0]).toMatchObject({
      taskIds: TASK_IDS.slice(0, 2),
      expectedViewerId: null,
      start: false,
    });
    expect(delegateMany.mock.calls[0]![0]).not.toHaveProperty("presetId");
    expect(delegateMany.mock.calls[0]![0]).not.toHaveProperty(
      "extraInstructions",
    );
  });

  it("sends preset, command, and selected BB project for assign and start", async () => {
    const delegateMany = vi.fn(() => ({ results: [] }));
    const slot = renderList({ delegateMany });
    await selectAll(slot);
    fireEvent.change(slot.getByLabelText("Set BB project"), {
      target: { value: "proj_frontend" },
    });
    fireEvent.change(slot.getByLabelText("Agent preset"), {
      target: { value: PRESET_ID },
    });
    fireEvent.change(slot.getByLabelText("Command"), {
      target: { value: "  Ship it  " },
    });
    fireEvent.click(slot.getByRole("button", { name: "Assign & start" }));
    confirm(slot, "Assign & start");

    await waitFor(() => expect(delegateMany).toHaveBeenCalledOnce());
    expect(delegateMany.mock.calls[0]![0]).toMatchObject({
      start: true,
      expectedViewerId: null,
      presetId: PRESET_ID,
      extraInstructions: "Ship it",
      bbProjectId: "proj_frontend",
    });
  });

  it("names the persisted viewer and distinguishes mapped and local counts", async () => {
    const delegateMany = vi.fn(() => ({ results: [] }));
    const slot = renderList({
      tasks: [task(1, mapped(true)), task(2), task(3, mapped(false))],
      delegateMany,
    });
    await selectAll(slot);
    fireEvent.click(slot.getByRole("button", { name: "Assign", exact: true }));
    const dialog = slot.getByRole("dialog");
    expect(dialog.textContent).toContain(
      "1 mapped writable Linear issues will be assigned to Persisted Viewer",
    );
    expect(dialog.textContent).toContain(
      "1 local tasks are unaffected upstream",
    );
    expect(dialog.textContent).toContain("1 inactive mappings");
    confirm(slot, "Assign");
    await waitFor(() => expect(delegateMany).toHaveBeenCalledOnce());
    expect(delegateMany.mock.calls[0]![0]).toMatchObject({
      expectedViewerId: "viewer-1",
      start: false,
    });
  });

  it("shows an error toast summarizing typed partial failures", async () => {
    const delegateMany = vi.fn(() => ({
      results: [
        { ok: true as const, taskId: TASK_IDS[0], claimed: true },
        {
          ok: false as const,
          taskId: TASK_IDS[1],
          error: { code: "inactive_mapping" as const, message: "Inactive" },
        },
      ],
    }));
    const slot = renderList({ delegateMany });
    await selectAll(slot);
    fireEvent.click(slot.getByRole("button", { name: "Assign", exact: true }));
    confirm(slot, "Assign");
    expect((await slot.findByRole("status")).textContent).toContain(
      "1 assigned; 1 inactive mapping",
    );
  });

  it("opens preset creation for a context-menu start when no presets exist", async () => {
    const slot = renderList({ presets: [] });
    await selectAll(slot);
    const row = slot.container.querySelector('[data-task-key="TSK-1"]')!;
    fireEvent.contextMenu(row);
    const item = await slot.findByText("Assign & start selected");
    fireEvent.click(item);

    expect(await slot.findByRole("dialog")).toBeDefined();
    expect(slot.getByText("Create preset")).toBeDefined();
  });

  it("retains a context-menu start while presets load, then focuses the chooser and confirms after selection", async () => {
    let resolvePresets!: (value: { presets: (typeof preset)[] }) => void;
    const slot = renderList({
      listPresets: () =>
        new Promise((resolve) => {
          resolvePresets = resolve;
        }),
    });
    await selectAll(slot);
    fireEvent.contextMenu(
      slot.container.querySelector('[data-task-key="TSK-1"]')!,
    );
    fireEvent.click(await slot.findByText("Assign & start selected"));
    expect(slot.queryByRole("dialog")).toBeNull();

    resolvePresets({ presets: [preset] });
    const chooser = await slot.findByLabelText("Agent preset");
    await waitFor(() => expect(document.activeElement).toBe(chooser));
    const command = slot.getByLabelText("Command");
    command.focus();
    await slot.emitRealtime("projects:changed", {});
    await waitFor(() => expect(document.activeElement).toBe(command));
    fireEvent.change(chooser, { target: { value: PRESET_ID } });
    expect(
      await slot.findByRole("dialog", { name: /Assign and start/ }),
    ).toBeDefined();
  });

  it("abandons a pending start when selection clears before presets load", async () => {
    let resolvePresets!: (value: { presets: (typeof preset)[] }) => void;
    const slot = renderList({
      listPresets: () =>
        new Promise((resolve) => {
          resolvePresets = resolve;
        }),
    });
    await selectAll(slot);
    fireEvent.contextMenu(
      slot.container.querySelector('[data-task-key="TSK-1"]')!,
    );
    fireEvent.click(await slot.findByText("Assign & start selected"));
    fireEvent.click(slot.getByRole("button", { name: "Clear", exact: true }));
    await selectAll(slot);

    resolvePresets({ presets: [preset] });
    const chooser = await slot.findByLabelText("Agent preset");
    fireEvent.change(chooser, { target: { value: PRESET_ID } });
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });

  it("abandons a pending start when a refresh implicitly prunes the selection", async () => {
    let resolvePresets!: (value: { presets: (typeof preset)[] }) => void;
    let visibleTasks = [task(1), task(2)];
    const slot = renderList({
      listTasks: () => ({ ok: true, tasks: visibleTasks }),
      listPresets: () =>
        new Promise((resolve) => {
          resolvePresets = resolve;
        }),
    });
    await selectAll(slot);
    fireEvent.contextMenu(
      slot.container.querySelector('[data-task-key="TSK-1"]')!,
    );
    fireEvent.click(await slot.findByText("Assign & start selected"));

    visibleTasks = [];
    await slot.emitRealtime("tasks:changed", {});
    await waitFor(() =>
      expect(
        slot.queryByRole("toolbar", { name: "Bulk task actions" }),
      ).toBeNull(),
    );

    visibleTasks = [task(1), task(2)];
    await slot.emitRealtime("tasks:changed", {});
    await selectAll(slot);
    resolvePresets({ presets: [preset] });
    const chooser = await slot.findByLabelText("Agent preset");
    fireEvent.change(chooser, { target: { value: PRESET_ID } });
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });

  it("caps checkbox, Shift-range, and x-key selection at 25 and allows deselection", async () => {
    const tasks = Array.from({ length: 27 }, (_, index) => task(index + 1));

    const checkboxSlot = renderList({ tasks });
    await checkboxSlot.findByText("TSK-1");
    for (let index = 1; index <= 26; index++)
      fireEvent.click(checkboxSlot.getByLabelText(`Select TSK-${index}`));
    expect(checkboxSlot.getByText("25 selected")).toBeDefined();
    fireEvent.click(checkboxSlot.getByLabelText("Select TSK-1"));
    expect(checkboxSlot.getByText("24 selected")).toBeDefined();
    checkboxSlot.unmount();

    const rangeSlot = renderList({ tasks });
    await rangeSlot.findByText("TSK-1");
    fireEvent.click(rangeSlot.getByLabelText("Select TSK-1"));
    fireEvent.click(rangeSlot.getByLabelText("Select TSK-27"), {
      shiftKey: true,
    });
    expect(rangeSlot.getByText("25 selected")).toBeDefined();
    rangeSlot.unmount();

    const keyboardSlot = renderList({ tasks });
    await keyboardSlot.findByText("TSK-1");
    for (let index = 1; index <= 26; index++) {
      const row = keyboardSlot.container.querySelector(
        `[data-task-key="TSK-${index}"]`,
      )!;
      fireEvent.pointerOver(row);
      fireEvent.keyDown(window, { key: "x" });
    }
    expect(keyboardSlot.getByText("25 selected")).toBeDefined();
  });

  it("ignores selection shortcuts during IME composition", async () => {
    const slot = renderList();
    await slot.findByText("TSK-1");
    fireEvent.pointerOver(
      slot.container.querySelector('[data-task-key="TSK-1"]')!,
    );
    fireEvent.keyDown(window, { key: "x", isComposing: true });
    expect(
      slot.queryByRole("toolbar", { name: "Bulk task actions" }),
    ).toBeNull();
  });

  it("confirms ownership and reports bulk target success counts", async () => {
    const executionTargetsSet = vi.fn(() => ({
      results: [
        {
          ok: true as const,
          taskId: TASK_IDS[0],
          claimed: true,
          ownership: "claimed" as const,
        },
        {
          ok: true as const,
          taskId: TASK_IDS[1],
          claimed: false,
          ownership: "local" as const,
        },
      ],
    }));
    const executionTargetsClear = vi.fn(() => ({}));
    const slot = renderList({
      tasks: [task(1, mapped(true)), task(2)],
      executionTargetsSet,
      executionTargetsClear,
    });
    await selectAll(slot);
    fireEvent.change(slot.getByLabelText("Set BB project"), {
      target: { value: "proj_frontend" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Save target" }));
    expect(executionTargetsSet).not.toHaveBeenCalled();
    expect(slot.getByRole("dialog").textContent).toContain(
      "reassigned to Persisted Viewer",
    );
    confirm(slot, "Set target");
    await waitFor(() => expect(executionTargetsSet).toHaveBeenCalledOnce());
    expect(executionTargetsSet).toHaveBeenCalledWith({
      taskIds: TASK_IDS.slice(0, 2),
      bbProjectId: "proj_frontend",
      expectedViewerId: "viewer-1",
    });
    expect((await slot.findByRole("status")).textContent).toContain(
      "1 claimed, 0 unchanged, 1 local",
    );
    fireEvent.click(slot.getByRole("button", { name: "Clear targets" }));
    await waitFor(() => expect(executionTargetsClear).toHaveBeenCalledOnce());
    expect(executionTargetsClear).toHaveBeenCalledWith({
      taskIds: TASK_IDS.slice(0, 2),
    });
  });

  it("waits for viewer identity before confirming mapped ownership", async () => {
    let resolveStatus!: (value: unknown) => void;
    const slot = renderList({
      tasks: [task(1, mapped(true))],
      linearStatus: () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    });
    await selectAll(slot);
    fireEvent.change(slot.getByLabelText("Set BB project"), {
      target: { value: "proj_frontend" },
    });
    const save = slot.getByRole("button", { name: "Save target" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(save);
    expect(slot.queryByRole("dialog")).toBeNull();

    resolveStatus({
      configured: true,
      viewerId: "viewer-1",
      viewerName: "Resolved Viewer",
      viewerDisplayName: null,
    });
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    fireEvent.click(save);
    expect(slot.getByRole("dialog").textContent).toContain("Resolved Viewer");
  });

  it("closes target confirmation when a Linear refresh fails with stale identity", async () => {
    let rejectRefresh = false;
    const executionTargetsSet = vi.fn(() => ({ results: [] }));
    const slot = renderList({
      tasks: [task(1, mapped(true))],
      linearStatus: async () => {
        if (rejectRefresh) throw new Error("Linear status unavailable");
        return {
          configured: true,
          viewerId: "viewer-1",
          viewerName: "viewer@example.com",
          viewerDisplayName: "Persisted Viewer",
        };
      },
      executionTargetsSet,
    });
    await selectAll(slot);
    fireEvent.change(slot.getByLabelText("Set BB project"), {
      target: { value: "proj_frontend" },
    });
    const save = slot.getByRole("button", { name: "Save target" });
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    fireEvent.click(save);
    expect(slot.getByRole("dialog")).toBeTruthy();

    rejectRefresh = true;
    await slot.emitRealtime("linear:changed", null);
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(save);
    expect(slot.queryByRole("dialog")).toBeNull();
    expect(executionTargetsSet).not.toHaveBeenCalled();
  });

  it("closes assignment confirmation when a Linear refresh fails with stale identity", async () => {
    let rejectRefresh = false;
    const delegateMany = vi.fn(() => ({ results: [] }));
    const slot = renderList({
      tasks: [task(1, mapped(true))],
      linearStatus: async () => {
        if (rejectRefresh) throw new Error("Linear status unavailable");
        return {
          configured: true,
          viewerId: "viewer-1",
          viewerName: "viewer@example.com",
          viewerDisplayName: "Persisted Viewer",
        };
      },
      delegateMany,
    });
    await selectAll(slot);
    const assign = slot.getByRole("button", { name: "Assign", exact: true });
    await waitFor(() => expect(assign.hasAttribute("disabled")).toBe(false));
    fireEvent.click(assign);
    expect(slot.getByRole("dialog")).toBeTruthy();

    rejectRefresh = true;
    await slot.emitRealtime("linear:changed", null);
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(assign.hasAttribute("disabled")).toBe(true);
    fireEvent.click(assign);
    expect(slot.queryByRole("dialog")).toBeNull();
    expect(delegateMany).not.toHaveBeenCalled();
  });

  it("reports an unassigned mapped issue separately from other owners", async () => {
    const slot = renderList({ tasks: [task(1, mapped(true, null))] });
    await selectAll(slot);
    fireEvent.change(slot.getByLabelText("Set BB project"), {
      target: { value: "proj_frontend" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Save target" }));
    const description = slot.getByRole("dialog").textContent;
    expect(description).toContain("0 currently have another owner");
    expect(description).toContain("1 are unassigned");
  });

  it("reports target partial failures and rate-limit retry time", async () => {
    const slot = renderList({
      executionTargetsSet: () => ({
        results: [
          {
            ok: true,
            taskId: TASK_IDS[0],
            claimed: false,
            ownership: "unchanged",
          },
          {
            ok: false,
            taskId: TASK_IDS[1],
            error: {
              code: "rate_limited",
              message: "Linear rate limited",
              retryAt: "2026-08-09T01:00:00Z",
            },
          },
          {
            ok: false,
            taskId: TASK_IDS[2],
            error: {
              code: "viewer_changed",
              message: "Viewer changed",
            },
          },
        ],
      }),
    });
    await selectAll(slot);
    fireEvent.change(slot.getByLabelText("Set BB project"), {
      target: { value: "proj_frontend" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Save target" }));
    confirm(slot, "Set target");
    expect((await slot.findByRole("status")).textContent).toContain(
      "0 claimed, 1 unchanged, 0 local; 2 failed: Linear rate limited (retry at 2026-08-09T01:00:00Z); Linear viewer changed; review and confirm again",
    );
  });

  it("never calls target RPCs for an oversized direct toolbar", async () => {
    const executionTargetsSet = vi.fn(() => ({}));
    const executionTargetsClear = vi.fn(() => ({}));
    const slot = renderSlot(
      { component: BulkToolbarSlot },
      {
        tasks: Array.from({ length: 26 }, (_, index) => task(index + 1)),
        onClear: vi.fn(),
        onComplete: vi.fn(),
      },
      {
        rpc: {
          listBbProjects: () => ({
            bbProjects: [{ id: "proj_frontend", name: "Frontend" }],
          }),
          listPresets: () => ({ presets: [preset] }),
          linearStatus: () => ({ configured: false }),
          executionTargetsSet,
          executionTargetsClear,
        },
      },
    );
    fireEvent.change(await slot.findByLabelText("Set BB project"), {
      target: { value: "proj_frontend" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Save target" }));
    fireEvent.click(slot.getByRole("button", { name: "Clear targets" }));
    await Promise.resolve();
    expect(executionTargetsSet).not.toHaveBeenCalled();
    expect(executionTargetsClear).not.toHaveBeenCalled();
  });

  it("reuses an invocation ID only for an ambiguous retry", async () => {
    const calls: Record<string, unknown>[] = [];
    const delegateMany = vi.fn((input: Record<string, unknown>) => {
      calls.push(input);
      if (calls.length === 1) throw new TypeError("Failed to fetch");
      return {
        results: TASK_IDS.slice(0, 2).map((taskId) => ({
          ok: true as const,
          taskId,
          claimed: true,
        })),
      };
    });
    const slot = renderList({ delegateMany });
    await selectAll(slot);

    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(
        slot.getByRole("button", { name: "Assign", exact: true }),
      );
      confirm(slot, "Assign");
      await waitFor(() =>
        expect(delegateMany).toHaveBeenCalledTimes(attempt + 1),
      );
    }
    expect(calls[1]!.invocationId).toBe(calls[0]!.invocationId);

    await selectAll(slot);
    fireEvent.click(slot.getByRole("button", { name: "Assign", exact: true }));
    confirm(slot, "Assign");
    await waitFor(() => expect(delegateMany).toHaveBeenCalledTimes(3));
    expect(calls[2]!.invocationId).not.toBe(calls[1]!.invocationId);
  });
});
