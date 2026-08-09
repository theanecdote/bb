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

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const TASK_PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK_IDS = [
  "01HZZZZZZZZZZZZZZZZZZZZZT1",
  "01HZZZZZZZZZZZZZZZZZZZZZT2",
] as const;
const PRESET_ID = "01HZZZZZZZZZZZZZZZZZZZZZE1";
const BB_PROJECT_ID = "proj_frontend";

const project = {
  id: TASK_PROJECT_ID,
  name: "Tasks Plugin",
  prefix: "TSK",
  nextTaskNumber: 3,
  color: "blue",
  folderId: null,
  linkedBbProjectId: BB_PROJECT_ID,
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

function task(index: number, mapped = false): Task {
  return {
    id: TASK_IDS[index - 1]!,
    projectId: TASK_PROJECT_ID,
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
    linearMapped: mapped,
    executionTarget: null,
    linearSource: mapped
      ? {
          identifier: `ENG-${index}`,
          url: `https://linear.app/acme/issue/ENG-${index}`,
          active: true,
          assignee: null,
        }
      : null,
  };
}

function renderList(
  overrides: Record<string, unknown> = {},
  tasks = [task(1), task(2)],
) {
  return renderSlot(
    app.navPanels[0]!,
    { subPath: TASK_PROJECT_ID },
    {
      context: { projectId: BB_PROJECT_ID, threadId: null },
      rpc: {
        listProjects: () => ({ projects: [project] }),
        listBbProjects: () => ({
          bbProjects: [{ id: BB_PROJECT_ID, name: "Frontend" }],
        }),
        linearStatus: () => ({
          configured: true,
          viewerId: "viewer-1",
          viewerName: "viewer@example.com",
          viewerDisplayName: "Linear Viewer",
        }),
        listFolders: () => ({ folders: [] }),
        listPresets: () => ({ presets: [preset] }),
        listProviders: () => ({
          providers: [
            {
              id: "claude-code",
              name: "Claude",
              logoUrl: null,
              supportedPermissionModes: ["accept-edits"],
            },
          ],
        }),
        searchThreads: () => ({
          threads: [
            {
              id: "thr_existing",
              title: "Existing worker",
              status: "active",
              provider: { id: "codex", name: "Codex", logoUrl: null },
            },
          ],
        }),
        sidebarSummary: () => ({ projects: [] }),
        listLabels: () => ({ labels: [] }),
        listTasks: () => ({ ok: true, tasks }),
        delegateMany: () => ({ results: [] }),
        taskThreadsAttachMany: () => ({ results: [] }),
        executionTargetsSet: () => ({ results: [] }),
        executionTargetsClear: () => ({ results: [] }),
        ...overrides,
      },
    },
  );
}

async function selectAll(slot: ReturnType<typeof renderList>) {
  await slot.findByText("TSK-1");
  fireEvent.click(slot.getByRole("button", { name: "Select all displayed" }));
  await slot.findByRole("toolbar", { name: "Bulk task actions" });
}

describe("bulk assignment action bar", () => {
  it("renders only compact selection actions until a dialog opens", async () => {
    const slot = renderList();
    await selectAll(slot);
    const toolbar = slot.getByRole("toolbar", { name: "Bulk task actions" });
    expect(within(toolbar).getByText("2 selected")).toBeTruthy();
    expect(
      within(toolbar).getByRole("button", { name: "Assign agent" }),
    ).toBeTruthy();
    expect(
      within(toolbar).getByRole("button", { name: "Set project" }),
    ).toBeTruthy();
    expect(
      within(toolbar).getByRole("button", { name: "More bulk actions" }),
    ).toBeTruthy();
    expect(
      within(toolbar).getByRole("button", { name: "Clear selection" }),
    ).toBeTruthy();
    expect(within(toolbar).queryByRole("textbox")).toBeNull();
    expect(toolbar.className).toContain("items-center");
    expect(toolbar.className).not.toContain("flex-wrap");
  });

  it("starts a new thread through the existing delegate flow with provider branding", async () => {
    const delegateMany = vi.fn(() => ({
      results: TASK_IDS.map((taskId) => ({
        ok: true,
        taskId,
        threadId: `thr_${taskId}`,
        claimed: false,
      })),
    }));
    const slot = renderList({ delegateMany });
    await selectAll(slot);
    fireEvent.click(slot.getByRole("button", { name: "Assign agent" }));
    expect(
      slot
        .getByRole("tab", { name: "New thread" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    const dialog = slot.getByRole("dialog");
    expect(within(dialog).getByRole("img", { name: "Claude" })).toBeTruthy();
    expect(within(dialog).getByText("Frontend agent")).toBeTruthy();
    expect(within(dialog).getByText("claude-sonnet-5")).toBeTruthy();
    fireEvent.click(slot.getByRole("option", { name: /Frontend agent/ }));
    fireEvent.change(slot.getByLabelText("Instructions"), {
      target: { value: " Ship it " },
    });
    fireEvent.click(slot.getByRole("button", { name: "Assign & start" }));
    await waitFor(() => expect(delegateMany).toHaveBeenCalledOnce());
    expect(delegateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        taskIds: TASK_IDS,
        start: true,
        presetId: PRESET_ID,
        extraInstructions: "Ship it",
        expectedViewerId: null,
      }),
    );
  });

  it("attaches all selected tasks to an existing current-project thread", async () => {
    const taskThreadsAttachMany = vi.fn(() => ({
      results: TASK_IDS.map((taskId) => ({
        ok: true,
        taskId,
        threadId: "thr_existing",
        claimed: false,
      })),
    }));
    const searchThreads = vi.fn(() => ({
      threads: [
        {
          id: "thr_existing",
          title: "Existing worker",
          status: "active",
          provider: { id: "codex", name: "Codex", logoUrl: null },
        },
      ],
    }));
    const slot = renderList({ taskThreadsAttachMany, searchThreads });
    await selectAll(slot);
    fireEvent.click(slot.getByRole("button", { name: "Assign agent" }));
    fireEvent.mouseDown(slot.getByRole("tab", { name: "Existing thread" }));
    fireEvent.change(slot.getByRole("searchbox", { name: "Search threads" }), {
      target: { value: "worker" },
    });
    await waitFor(() =>
      expect(searchThreads).toHaveBeenLastCalledWith({
        query: "worker",
        limit: 10,
        projectId: BB_PROJECT_ID,
      }),
    );
    expect(slot.getByRole("img", { name: "Codex" })).toBeTruthy();
    expect(slot.getByText("active")).toBeTruthy();
    fireEvent.click(slot.getByRole("option", { name: /Existing worker/ }));
    fireEvent.click(slot.getByRole("button", { name: "Attach thread" }));
    await waitFor(() => expect(taskThreadsAttachMany).toHaveBeenCalledOnce());
    expect(taskThreadsAttachMany).toHaveBeenCalledWith({
      taskIds: TASK_IDS,
      threadId: "thr_existing",
      bbProjectId: BB_PROJECT_ID,
      expectedViewerId: null,
    });
  });

  it("confirms Linear ownership when setting a project", async () => {
    const executionTargetsSet = vi.fn(() => ({
      results: [
        { ok: true, taskId: TASK_IDS[0], claimed: true, ownership: "claimed" },
      ],
    }));
    const slot = renderList({ executionTargetsSet }, [task(1, true)]);
    await selectAll(slot);
    fireEvent.click(slot.getByRole("button", { name: "Set project" }));
    expect(slot.getByText("1 Linear issue → Linear Viewer")).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Set BB project"), {
      target: { value: BB_PROJECT_ID },
    });
    fireEvent.click(slot.getByRole("button", { name: "Set project" }));
    await waitFor(() =>
      expect(executionTargetsSet).toHaveBeenCalledWith({
        taskIds: [TASK_IDS[0]],
        bbProjectId: BB_PROJECT_ID,
        expectedViewerId: "viewer-1",
      }),
    );
  });

  it("preserves assignment-only and clear-target actions in overflow", async () => {
    const delegateMany = vi.fn(() => ({
      results: TASK_IDS.map((taskId) => ({ ok: true, taskId, claimed: false })),
    }));
    const executionTargetsClear = vi.fn(() => ({ results: [] }));
    const slot = renderList({ delegateMany, executionTargetsClear });
    await selectAll(slot);
    fireEvent.pointerDown(
      slot.getByRole("button", { name: "More bulk actions" }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(await slot.findByText("Assign without agent"));
    const dialog = slot.getByRole("dialog", {
      name: /Assign 2 tasks without an agent/,
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(delegateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          start: false,
          expectedViewerId: null,
        }),
      ),
    );
    expect(delegateMany.mock.calls[0]![0]).not.toHaveProperty("presetId");

    await selectAll(slot);
    fireEvent.pointerDown(
      slot.getByRole("button", { name: "More bulk actions" }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(await slot.findByText("Remove project targets"));
    await waitFor(() =>
      expect(executionTargetsClear).toHaveBeenCalledWith({ taskIds: TASK_IDS }),
    );
  });

  it("keeps keyboard selection guards and the 25-task cap", async () => {
    const many = Array.from({ length: 27 }, (_, index) => ({
      ...task((index % 2) + 1),
      id: `01HZZZZZZZZZZZZZZZZZZ${String(index).padStart(4, "0")}`,
      number: index + 1,
      key: `TSK-${index + 1}`,
    }));
    const slot = renderList({}, many);
    await slot.findByText("TSK-1");
    for (let index = 1; index <= 26; index++) {
      const row = slot.container.querySelector(
        `[data-task-key="TSK-${index}"]`,
      )!;
      fireEvent.pointerOver(row);
      fireEvent.keyDown(window, { key: "x" });
    }
    expect(slot.getByText("25 selected")).toBeTruthy();
    const editable = document.createElement("input");
    document.body.append(editable);
    editable.focus();
    fireEvent.keyDown(editable, { key: "Escape" });
    expect(slot.getByText("25 selected")).toBeTruthy();
    editable.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      slot.queryByRole("toolbar", { name: "Bulk task actions" }),
    ).toBeNull();
  });
});
