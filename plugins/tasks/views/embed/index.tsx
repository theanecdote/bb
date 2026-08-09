import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PluginMessageDirectiveProps,
  PluginThreadPanelProps,
} from "@bb/plugin-sdk";
import { useBbContext, useBbNavigate, useRealtime } from "@bb/plugin-sdk/app";
import { Button } from "@bb/shared-ui/button";
import { Icon } from "@bb/shared-ui/icon";
import { Skeleton } from "@bb/shared-ui/skeleton";
import type { Task } from "../../shared/contract.js";
import { listAllTasks, useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { PANEL_PATH, tasksRouteToSubPath } from "../../shell/routes.js";
import { DetailView } from "../detail/index.js";
import { PRIORITY_LABELS, STATUS_LABELS } from "../detail/meta.js";
import { PriorityIcon, StatusIcon } from "../list/icons.js";

/**
 * `::task{key="TSK-4"}` chat embeds: a single quiet row (status glyph, key,
 * title, priority glyph, open arrow). Primary click opens the task in the
 * thread side panel; the arrow opens the full Tasks app. Everything richer —
 * due date, labels, comments, threads, editing — lives in those surfaces.
 */

const TASK_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/;

type TaskEmbedState =
  | { kind: "loading" }
  | { kind: "found"; task: Task }
  | { kind: "not_found" }
  | { kind: "error" };

/**
 * Fetch a task by key and keep it fresh. Unlike `useTasksQuery`, realtime
 * refetches are payload-filtered: a resolved card refetches only for events
 * about its own task or project, so one mutation does not refetch every
 * embed mounted in a long thread. While unresolved (loading / not found /
 * error) any event refetches — the task may have just been created or
 * renamed into existence.
 */
export function useTaskEmbed(taskKey: string): {
  state: TaskEmbedState;
  retry: () => void;
} {
  const rpc = useTasksRpc();
  const [state, setState] = useState<TaskEmbedState>({ kind: "loading" });
  const seqRef = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const refresh = useCallback(() => {
    // Blank key ⇒ the caller is rendering the invalid-attributes notice and
    // this hook only runs to satisfy the rules of hooks; never fetch.
    if (taskKey === "") return;
    const seq = ++seqRef.current;
    rpc.call("getTaskByKey", { taskKey }).then(
      ({ task }) => {
        if (seq !== seqRef.current) return;
        setState(task ? { kind: "found", task } : { kind: "not_found" });
      },
      () => {
        if (seq !== seqRef.current) return;
        setState({ kind: "error" });
      },
    );
  }, [rpc, taskKey]);

  useEffect(() => {
    setState({ kind: "loading" });
    refresh();
  }, [refresh]);

  const onEvent = useCallback(
    (matches: (task: Task) => boolean) => {
      const current = stateRef.current;
      if (current.kind !== "found" || matches(current.task)) refresh();
    },
    [refresh],
  );
  useRealtime("tasks:changed", (payload) => {
    const taskId = isRecord(payload) ? payload.taskId : undefined;
    onEvent((task) => typeof taskId !== "string" || taskId === task.id);
  });
  useRealtime("projects:changed", (payload) => {
    const projectId = isRecord(payload) ? payload.projectId : undefined;
    onEvent(
      (task) => typeof projectId !== "string" || projectId === task.projectId,
    );
  });

  return { state, retry: refresh };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function taskDetailSubPath(taskKey: string): string {
  return tasksRouteToSubPath({ kind: "task", taskKey });
}

function OpenInTasksButton({
  label,
  subPath,
}: {
  label: string;
  subPath?: string;
}) {
  const navigate = useBbNavigate();
  return (
    <Button
      className="size-8 shrink-0"
      size="icon"
      variant="ghost"
      aria-label={label}
      onClick={() =>
        navigate.toPluginPanel(
          PANEL_PATH,
          subPath === undefined ? {} : { subPath },
        )
      }
    >
      <Icon name="ArrowUpRight" className="size-4" />
    </Button>
  );
}

function CardShell({
  dashed = false,
  children,
}: {
  dashed?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={
        dashed
          ? "my-3 flex h-11 items-center gap-1 rounded-lg border border-dashed border-border bg-surface-recessed-solid px-2"
          : "my-3 flex h-11 items-center gap-1 rounded-lg border border-border bg-card px-2 shadow-sm transition-colors hover:bg-state-hover"
      }
    >
      {children}
    </div>
  );
}

function embedAriaLabel(task: Task): string {
  const parts = [
    `${task.key} — ${task.title}`,
    STATUS_LABELS[task.status].toLowerCase(),
  ];
  if (task.priority !== "none") {
    parts.push(`${PRIORITY_LABELS[task.priority].toLowerCase()} priority`);
  }
  return `${parts.join(", ")} — open in side panel`;
}

export function TaskDirectiveCard({ attributes }: PluginMessageDirectiveProps) {
  const navigate = useBbNavigate();
  const taskKey = attributes.key?.trim() ?? "";
  const fallbackTitle = attributes.title?.trim() || null;
  const validKey = TASK_KEY_PATTERN.test(taskKey);
  const { state, retry } = useTaskEmbed(validKey ? taskKey : "");

  if (!validKey) {
    return (
      <div className="my-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
        Invalid task link. Expected a task key like TSK-4.
      </div>
    );
  }

  if (state.kind === "loading") {
    return (
      <CardShell>
        <div
          role="status"
          aria-label={`Loading task ${taskKey}`}
          className="flex min-w-0 flex-1 items-center gap-2 px-1"
        >
          <Skeleton className="size-3.5 shrink-0 rounded-full" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {taskKey}
          </span>
          {fallbackTitle ? (
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-muted-foreground">
              {fallbackTitle}
            </span>
          ) : (
            <Skeleton className="h-3.5 w-1/2" />
          )}
        </div>
      </CardShell>
    );
  }

  if (state.kind === "not_found") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <StatusIcon status="backlog" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {taskKey}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            {fallbackTitle
              ? `${fallbackTitle} · not found`
              : "Task not found — deleted, or its key changed"}
          </span>
        </div>
        <OpenInTasksButton label="Open Tasks" />
      </CardShell>
    );
  }

  if (state.kind === "error") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <Icon
            name="AlertCircle"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {taskKey}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            Couldn't load this task
          </span>
        </div>
        <Button variant="ghost" size="sm" className="shrink-0" onClick={retry}>
          Retry
        </Button>
      </CardShell>
    );
  }

  const { task } = state;
  const openInSidePanel = () => {
    const opened = navigate.openThreadPanel({
      actionId: "task",
      title: task.key,
      params: { taskKey: task.key },
    });
    if (!opened) {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: taskDetailSubPath(task.key),
      });
    }
  };

  return (
    <CardShell>
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        aria-label={embedAriaLabel(task)}
        onClick={openInSidePanel}
      >
        <span aria-hidden>
          <StatusIcon status={task.status} />
        </span>
        <span
          aria-hidden
          className="shrink-0 font-mono text-xs text-muted-foreground"
        >
          {task.key}
        </span>
        <span
          aria-hidden
          className="min-w-0 flex-1 truncate text-sm font-medium"
        >
          {task.title}
        </span>
        {task.priority !== "none" ? (
          <span aria-hidden className="shrink-0">
            <PriorityIcon priority={task.priority} />
          </span>
        ) : null}
      </button>
      <OpenInTasksButton
        label={`Open ${task.key} in Tasks`}
        subPath={taskDetailSubPath(task.key)}
      />
    </CardShell>
  );
}

/**
 * Thread side-panel tab opened by the directive card: the full task-detail
 * composition (editing, comments, attachments, delegation) rendered
 * panel-sized — TaskDetail's own container queries adapt the layout.
 */
function TaskPanelDetail({
  taskKey,
  onBack,
}: {
  taskKey: string;
  onBack?: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pb-2">
        {onBack ? (
          <Button
            className="size-8 shrink-0"
            size="icon"
            variant="ghost"
            aria-label="Back to project tasks"
            onClick={onBack}
          >
            <Icon name="ChevronLeft" className="size-4" />
          </Button>
        ) : null}
        <div className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
          {taskKey}
        </div>
        <OpenInTasksButton
          label={`Open ${taskKey} in Tasks`}
          subPath={taskDetailSubPath(taskKey)}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DetailView taskKey={taskKey} />
      </div>
    </div>
  );
}

function ProjectTaskList({
  bbProjectId,
  onOpen,
}: {
  bbProjectId: string;
  onOpen: (taskKey: string) => void;
}) {
  const result = useTasksQuery(
    async (rpc) => {
      const [tasks, projects] = await Promise.all([
        listAllTasks(rpc, {
          bbProjectId,
          statuses: ["backlog", "todo", "in_progress", "in_review"],
          parentTaskId: null,
          sort: "priority",
        }),
        rpc.call("listBbProjects"),
      ]);
      return {
        tasks,
        projectName:
          projects.bbProjects.find((project) => project.id === bbProjectId)
            ?.name ?? "Project tasks",
      };
    },
    ["tasks:changed", "projects:changed", "linear:changed"],
    [bbProjectId],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pb-2">
        <div className="min-w-0 flex-1 truncate text-sm font-medium">
          {result.data?.projectName ?? "Project tasks"}
        </div>
        {result.data ? (
          <span className="text-xs tabular-nums text-muted-foreground">
            {result.data.tasks.length}
          </span>
        ) : null}
        <Button
          className="size-8 shrink-0"
          size="icon"
          variant="ghost"
          aria-label="Refresh project tasks"
          disabled={result.isLoading}
          onClick={result.refresh}
        >
          <Icon name="RotateCcw" className="size-4" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {result.isLoading && !result.data ? (
          <div
            aria-label="Loading project tasks"
            role="status"
            className="space-y-2 py-3"
          >
            {Array.from({ length: 5 }, (_, index) => (
              <Skeleton key={index} className="h-9 w-full" />
            ))}
          </div>
        ) : result.error && !result.data ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            <p>Couldn't load project tasks.</p>
            <Button
              className="mt-2"
              size="sm"
              variant="outline"
              onClick={result.refresh}
            >
              Retry
            </Button>
          </div>
        ) : result.data?.tasks.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            No unfinished tasks target this BB project.
          </div>
        ) : (
          <div className="divide-y divide-border-hairline">
            {result.data?.tasks.map((task) => (
              <button
                key={task.id}
                type="button"
                className="flex w-full items-center gap-2 px-1 py-2 text-left hover:bg-state-hover"
                aria-label={`Open ${task.key}: ${task.title}`}
                onClick={() => onOpen(task.key)}
              >
                <StatusIcon status={task.status} />
                <span className="w-16 shrink-0 truncate font-mono text-xs text-muted-foreground">
                  {task.key}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm">
                  {task.title}
                </span>
                {task.priority !== "none" ? (
                  <PriorityIcon priority={task.priority} />
                ) : null}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function TaskEmbedPanelContent({ params }: PluginThreadPanelProps) {
  const context = useBbContext();
  const taskKey =
    isRecord(params) && typeof params.taskKey === "string"
      ? params.taskKey
      : null;
  const initialTaskKey =
    taskKey !== null && TASK_KEY_PATTERN.test(taskKey.trim())
      ? taskKey.trim()
      : null;
  const [selectedTaskKey, setSelectedTaskKey] = useState(initialTaskKey);

  if (selectedTaskKey !== null) {
    return (
      <TaskPanelDetail
        taskKey={selectedTaskKey}
        onBack={
          initialTaskKey === null ? () => setSelectedTaskKey(null) : undefined
        }
      />
    );
  }
  if (context.projectId === null) {
    return (
      <div className="p-3 text-sm text-muted-foreground">
        Open Tasks from a BB project to view its linked work.
      </div>
    );
  }
  return (
    <ProjectTaskList
      bbProjectId={context.projectId}
      onOpen={setSelectedTaskKey}
    />
  );
}

export function TaskEmbedPanel(props: PluginThreadPanelProps) {
  return (
    <TasksRefreshProvider>
      <TaskEmbedPanelContent {...props} />
    </TasksRefreshProvider>
  );
}
