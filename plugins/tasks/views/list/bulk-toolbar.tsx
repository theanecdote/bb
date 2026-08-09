import { useEffect, useMemo, useRef, useState } from "react";
import { useBbContext, useRpc } from "@bb/plugin-sdk/app";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import type { CommentProvider, Preset, Task } from "../../shared/contract.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { ConfirmDialog } from "../../components/confirm-dialog.js";
import { PresetDialog, savePresetDraft } from "../manage/preset-dialog.js";
import { CommentProviderAvatar } from "../activity/provider-logo.js";
import { Button } from "@bb/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb/shared-ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb/shared-ui/dropdown-menu";
import { Icon } from "@bb/shared-ui/icon";
import { Input } from "@bb/shared-ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@bb/shared-ui/tabs";
import { Textarea } from "@bb/shared-ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@bb/shared-ui/tooltip";
import { cn } from "@bb/shared-ui/lib/utils";

export type BulkAction = "assign" | "start";
type AgentMode = "new" | "existing";

type PendingInvocation = {
  fingerprint: string;
  id: string;
  ambiguous: boolean;
};

function isAmbiguousTransportFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /network|transport|disconnect|timeout|connection|failed to fetch/i.test(
    message,
  );
}

function failureSummary(
  results: readonly { ok: boolean; error?: { code: string } }[],
): string {
  const failures = results.filter((result) => !result.ok);
  const byCode = new Map<string, number>();
  for (const result of failures) {
    const code = result.error?.code ?? "failed";
    byCode.set(code, (byCode.get(code) ?? 0) + 1);
  }
  return [...byCode]
    .map(([code, count]) => `${count} ${code.replaceAll("_", " ")}`)
    .join(", ");
}

function ProviderRow({
  provider,
  title,
  subtitle,
  selected,
  onClick,
}: {
  provider: CommentProvider;
  title: string;
  subtitle: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring",
        selected && "bg-secondary",
      )}
    >
      <CommentProviderAvatar provider={provider} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {subtitle}
        </span>
      </span>
      {selected ? <Icon name="Check" className="size-4 shrink-0" /> : null}
    </button>
  );
}

export function BulkToolbar({
  tasks,
  onClear,
  onComplete,
  requestedAction,
  onRequestedActionHandled,
}: {
  tasks: readonly Task[];
  onClear: () => void;
  onComplete: (message: string, error?: boolean) => void;
  requestedAction?: BulkAction | null;
  onRequestedActionHandled?: () => void;
}) {
  const delegationRpc = useRpc<DelegationRpcContract>();
  const tasksRpc = useTasksRpc();
  const { projectId: currentBbProjectId } = useBbContext();
  const projects = useTasksQuery(
    async (rpc) => (await rpc.call("listBbProjects")).bbProjects,
    ["projects:changed"],
  );
  const presets = useTasksQuery(
    async (rpc) => (await rpc.call("listPresets")).presets,
    ["projects:changed"],
  );
  const providers = useTasksQuery(
    async (rpc) => (await rpc.call("listProviders", {})).providers,
    ["projects:changed"],
  );
  const [threadQuery, setThreadQuery] = useState("");
  const threads = useTasksQuery(
    async (rpc) =>
      (
        await rpc.call("searchThreads", {
          query: threadQuery.trim(),
          limit: 10,
          ...(currentBbProjectId ? { projectId: currentBbProjectId } : {}),
        })
      ).threads,
    ["threads:changed"],
    [currentBbProjectId, threadQuery],
  );
  const linearStatus = useTasksQuery(
    async (rpc) => rpc.call("linearStatus", null),
    ["linear:changed"],
  );
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentMode, setAgentMode] = useState<AgentMode>("new");
  const [targetOpen, setTargetOpen] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [presetId, setPresetId] = useState("");
  const [threadId, setThreadId] = useState("");
  const [command, setCommand] = useState("");
  const [confirmAssignOnly, setConfirmAssignOnly] = useState(false);
  const [running, setRunning] = useState(false);
  const [createPresetKey, setCreatePresetKey] = useState<number | null>(null);
  const pendingInvocation = useRef<PendingInvocation | null>(null);
  const viewerId = linearStatus.data?.viewerId;
  const viewerLabel =
    linearStatus.data?.viewerDisplayName ??
    linearStatus.data?.viewerName ??
    viewerId;
  const counts = useMemo(
    () => ({
      writable: tasks.filter((task) => task.linearSource?.active).length,
      inactive: tasks.filter(
        (task) => task.linearSource && !task.linearSource.active,
      ).length,
      local: tasks.filter((task) => !task.linearSource).length,
    }),
    [tasks],
  );
  const needsViewer = counts.writable > 0;
  const viewerReady = Boolean(
    !needsViewer ||
    (!linearStatus.isLoading &&
      linearStatus.error === null &&
      viewerId?.trim() &&
      viewerLabel?.trim()),
  );
  const providerById = useMemo(
    () =>
      new Map(
        (providers.data ?? []).map((provider) => [
          provider.id,
          {
            id: provider.id,
            name: provider.name,
            logoUrl: provider.logoUrl,
          },
        ]),
      ),
    [providers.data],
  );
  const preset = presets.data?.find((item) => item.id === presetId);
  const selectedThread = threads.data?.find((item) => item.id === threadId);

  useEffect(() => {
    if (viewerReady) return;
    setAgentOpen(false);
    setTargetOpen(false);
    setConfirmAssignOnly(false);
  }, [viewerReady]);
  useEffect(() => {
    if (!requestedAction) return;
    if (requestedAction === "assign") setConfirmAssignOnly(true);
    else {
      setAgentMode("new");
      if (presets.data?.length === 0) setCreatePresetKey(Date.now());
      else setAgentOpen(true);
    }
    onRequestedActionHandled?.();
  }, [onRequestedActionHandled, presets.data, requestedAction]);

  const submitNew = async (assignOnly: boolean) => {
    if (tasks.length > 25 || (!assignOnly && !preset) || !viewerReady) return;
    const payload = {
      taskIds: tasks.map((task) => task.id),
      start: !assignOnly,
      expectedViewerId: needsViewer ? viewerId! : null,
      ...(!assignOnly ? { presetId: preset!.id } : {}),
      ...(projectId ? { bbProjectId: projectId } : {}),
      ...(!assignOnly && command.trim()
        ? { extraInstructions: command.trim() }
        : {}),
    };
    const fingerprint = JSON.stringify(payload);
    const previous = pendingInvocation.current;
    const invocationId =
      previous?.ambiguous && previous.fingerprint === fingerprint
        ? previous.id
        : crypto.randomUUID();
    pendingInvocation.current = {
      fingerprint,
      id: invocationId,
      ambiguous: false,
    };
    setRunning(true);
    try {
      const response = await delegationRpc.call("delegateMany", {
        invocationId,
        ...payload,
      });
      pendingInvocation.current = null;
      const succeeded = response.results.filter((result) => result.ok).length;
      const detail = failureSummary(response.results);
      onComplete(
        `${succeeded} ${assignOnly ? "assigned" : "started"}${detail ? `; ${detail}` : ""}`,
        detail.length > 0,
      );
      if (!detail) onClear();
      setAgentOpen(false);
      setConfirmAssignOnly(false);
    } catch (error) {
      pendingInvocation.current = isAmbiguousTransportFailure(error)
        ? { fingerprint, id: invocationId, ambiguous: true }
        : null;
      onComplete(error instanceof Error ? error.message : String(error), true);
    } finally {
      setRunning(false);
    }
  };

  const attachExisting = async () => {
    if (
      tasks.length > 25 ||
      !selectedThread ||
      !currentBbProjectId ||
      !viewerReady
    )
      return;
    setRunning(true);
    try {
      const response = await delegationRpc.call("taskThreadsAttachMany", {
        taskIds: tasks.map((task) => task.id),
        threadId: selectedThread.id,
        bbProjectId: currentBbProjectId,
        expectedViewerId: needsViewer ? viewerId! : null,
      });
      const succeeded = response.results.filter((result) => result.ok).length;
      const detail = failureSummary(response.results);
      onComplete(
        `${succeeded} attached${detail ? `; ${detail}` : ""}`,
        detail.length > 0,
      );
      if (!detail) onClear();
      setAgentOpen(false);
    } catch (error) {
      onComplete(error instanceof Error ? error.message : String(error), true);
    } finally {
      setRunning(false);
    }
  };

  const updateExecutionTargets = async (clear: boolean) => {
    if (tasks.length > 25 || (!clear && (!projectId || !viewerReady))) return;
    setRunning(true);
    try {
      if (clear) {
        await delegationRpc.call("executionTargetsClear", {
          taskIds: tasks.map((task) => task.id),
        });
        onComplete(`Removed project targets from ${tasks.length} tasks`);
      } else {
        const response = await delegationRpc.call("executionTargetsSet", {
          taskIds: tasks.map((task) => task.id),
          bbProjectId: projectId,
          expectedViewerId: needsViewer ? viewerId! : null,
        });
        const successes = response.results.filter((result) => result.ok);
        const failures = response.results.filter((result) => !result.ok);
        const ownership = (value: "claimed" | "unchanged" | "local") =>
          successes.filter((result) => result.ownership === value).length;
        const detail = failures
          .map((result) => result.error.message)
          .join("; ");
        onComplete(
          `${ownership("claimed")} claimed, ${ownership("unchanged")} unchanged, ${ownership("local")} local${detail ? `; ${failures.length} failed: ${detail}` : ""}`,
          failures.length > 0,
        );
        setTargetOpen(false);
      }
    } catch (error) {
      onComplete(error instanceof Error ? error.message : String(error), true);
    } finally {
      setRunning(false);
    }
  };

  const ownershipLine = needsViewer
    ? `${counts.writable} Linear issue${counts.writable === 1 ? "" : "s"} → ${viewerLabel ?? "authenticated viewer"}`
    : `${counts.local} local task${counts.local === 1 ? "" : "s"}`;

  return (
    <>
      <TooltipProvider delayDuration={250}>
        <div
          role="toolbar"
          aria-label="Bulk task actions"
          className="flex min-h-10 items-center gap-2 border-b border-border-hairline bg-background px-3.5 py-1.5"
        >
          <strong className="min-w-0 flex-1 truncate text-sm tabular-nums sm:flex-none">
            {tasks.length} selected
          </strong>
          <Button
            size="sm"
            className="min-w-0 gap-1.5 px-2.5"
            disabled={running || tasks.length > 25 || !viewerReady}
            onClick={() => setAgentOpen(true)}
          >
            <Icon name="AiContentGenerator01" className="size-3.5 shrink-0" />
            <span className="truncate">Assign agent</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="hidden gap-1.5 px-2.5 min-[430px]:inline-flex"
            disabled={running || tasks.length > 25 || !viewerReady}
            onClick={() => setTargetOpen(true)}
          >
            <Icon name="Folder" className="size-3.5" />
            Set project
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label="More bulk actions"
              >
                <Icon name="MoreHorizontal" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                className="min-[430px]:hidden"
                onSelect={() => setTargetOpen(true)}
              >
                <Icon name="Folder" className="size-4" /> Set project
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setConfirmAssignOnly(true)}>
                <Icon name="Check" className="size-4" /> Assign without agent
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => void updateExecutionTargets(true)}
              >
                <Icon name="X" className="size-4" /> Remove project targets
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setCreatePresetKey(Date.now())}>
                <Icon name="Plus" className="size-4" /> Create agent preset
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label="Clear selection"
                onClick={onClear}
              >
                <Icon name="X" className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Clear selection</TooltipContent>
          </Tooltip>
        </div>
      </TooltipProvider>

      <Dialog open={agentOpen} onOpenChange={setAgentOpen}>
        <DialogContent className="max-w-md gap-0 overflow-hidden p-0">
          <DialogHeader className="border-b border-border-hairline px-4 py-3 pr-10">
            <DialogTitle>Assign agent</DialogTitle>
            <DialogDescription>
              {tasks.length} task{tasks.length === 1 ? "" : "s"} selected
            </DialogDescription>
          </DialogHeader>
          <Tabs
            value={agentMode}
            onValueChange={(value) => setAgentMode(value as AgentMode)}
            className="px-4 py-3"
          >
            <TabsList className="grid h-8 w-full grid-cols-2">
              <TabsTrigger value="new" className="h-7 gap-1.5 text-xs">
                <Icon name="Plus" className="size-3.5" /> New thread
              </TabsTrigger>
              <TabsTrigger value="existing" className="h-7 gap-1.5 text-xs">
                <Icon name="MessageSquare" className="size-3.5" /> Existing
                thread
              </TabsTrigger>
            </TabsList>
            <TabsContent value="new" className="mt-3 space-y-3">
              <div
                role="listbox"
                aria-label="Agent presets"
                className="max-h-56 space-y-1 overflow-y-auto"
              >
                {(presets.data ?? []).map((item: Preset) => (
                  <ProviderRow
                    key={item.id}
                    provider={
                      providerById.get(item.providerId) ?? {
                        id: item.providerId,
                        name: item.providerId,
                        logoUrl: null,
                      }
                    }
                    title={item.name}
                    subtitle={item.modelId}
                    selected={item.id === presetId}
                    onClick={() => setPresetId(item.id)}
                  />
                ))}
                {presets.data?.length === 0 ? (
                  <div className="flex items-center justify-between gap-3 rounded-md border border-dashed border-border px-3 py-2.5">
                    <span className="text-sm text-muted-foreground">
                      No agent presets
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setCreatePresetKey(Date.now())}
                    >
                      <Icon name="Plus" className="size-3.5" /> New preset
                    </Button>
                  </div>
                ) : null}
              </div>
              <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                Instructions
                <Textarea
                  aria-label="Instructions"
                  maxLength={8000}
                  rows={2}
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                  className="min-h-16 resize-y text-sm"
                />
              </label>
            </TabsContent>
            <TabsContent value="existing" className="mt-3 space-y-2">
              <label className="relative block">
                <Icon
                  name="Search"
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  type="search"
                  aria-label="Search threads"
                  placeholder="Search threads..."
                  value={threadQuery}
                  onChange={(event) => setThreadQuery(event.target.value)}
                  className="h-8 pl-8 text-sm"
                />
              </label>
              <div
                role="listbox"
                aria-label="Eligible threads"
                className="max-h-64 space-y-1 overflow-y-auto"
              >
                {currentBbProjectId === null ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    Select a BB project first.
                  </p>
                ) : (threads.data ?? []).length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    No matching threads.
                  </p>
                ) : (
                  threads.data?.map((thread) => (
                    <button
                      key={thread.id}
                      type="button"
                      role="option"
                      aria-selected={thread.id === threadId}
                      onClick={() => setThreadId(thread.id)}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring",
                        thread.id === threadId && "bg-secondary",
                      )}
                    >
                      <Icon
                        name="MessageSquare"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <CommentProviderAvatar provider={thread.provider} />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {thread.title}
                      </span>
                      <span className="shrink-0 text-xs capitalize text-muted-foreground">
                        {thread.status}
                      </span>
                      {thread.id === threadId ? (
                        <Icon name="Check" className="size-4 shrink-0" />
                      ) : null}
                    </button>
                  ))
                )}
              </div>
            </TabsContent>
            <div className="mt-3 border-t border-border-hairline pt-3 text-xs text-muted-foreground">
              {ownershipLine}
              {counts.inactive ? ` · ${counts.inactive} inactive` : ""}
            </div>
          </Tabs>
          <DialogFooter className="border-t border-border-hairline px-4 py-3">
            <Button variant="ghost" onClick={() => setAgentOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                running ||
                !viewerReady ||
                (agentMode === "new"
                  ? !preset
                  : !selectedThread || !currentBbProjectId)
              }
              onClick={() =>
                agentMode === "new"
                  ? void submitNew(false)
                  : void attachExisting()
              }
            >
              {running
                ? "Assigning…"
                : agentMode === "new"
                  ? "Assign & start"
                  : "Attach thread"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={targetOpen} onOpenChange={setTargetOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Set project for {tasks.length} selected</DialogTitle>
          </DialogHeader>
          <select
            aria-label="Set BB project"
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
            className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm"
          >
            <option value="">Choose project…</option>
            {projects.data?.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <div className="text-xs text-muted-foreground">{ownershipLine}</div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setTargetOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={running || !projectId || !viewerReady}
              onClick={() => void updateExecutionTargets(false)}
            >
              Set project
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmAssignOnly}
        onOpenChange={setConfirmAssignOnly}
        title={`Assign ${tasks.length} tasks without an agent?`}
        confirmLabel="Assign"
        onConfirm={() => void submitNew(true)}
        description={`${ownershipLine}. No BB thread will be attached.`}
      />
      {createPresetKey !== null ? (
        <PresetDialog
          key={createPresetKey}
          open
          editing={null}
          onOpenChange={(open) => {
            if (!open) setCreatePresetKey(null);
          }}
          onSave={(draft) => savePresetDraft(tasksRpc, null, draft)}
        />
      ) : null}
    </>
  );
}
