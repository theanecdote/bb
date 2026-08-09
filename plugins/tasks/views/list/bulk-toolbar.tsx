import { useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@bb/plugin-sdk/app";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import type { Preset, Task } from "../../shared/contract.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { ConfirmDialog } from "../../components/confirm-dialog.js";
import { PresetDialog, savePresetDraft } from "../manage/preset-dialog.js";
import { Button } from "@bb/shared-ui/button";

export type BulkAction = "assign" | "start";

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
  const projects = useTasksQuery(
    async (rpc) => (await rpc.call("listBbProjects")).bbProjects,
    ["projects:changed"],
  );
  const presets = useTasksQuery(
    async (rpc) => (await rpc.call("listPresets")).presets,
    ["projects:changed"],
  );
  const linearStatus = useTasksQuery(
    async (rpc) => rpc.call("linearStatus", null),
    ["linear:changed"],
  );
  const [projectId, setProjectId] = useState("");
  const [presetId, setPresetId] = useState("");
  const [command, setCommand] = useState("");
  const [confirming, setConfirming] = useState<BulkAction | null>(null);
  const [confirmingTarget, setConfirmingTarget] = useState(false);
  const [running, setRunning] = useState(false);
  const [createPresetKey, setCreatePresetKey] = useState<number | null>(null);
  const pendingInvocation = useRef<PendingInvocation | null>(null);
  const focusedRequestedAction = useRef<BulkAction | null>(null);
  const presetSelectRef = useRef<HTMLSelectElement>(null);
  const viewerId = linearStatus.data?.viewerId;
  const viewerLabel =
    linearStatus.data?.viewerDisplayName ??
    linearStatus.data?.viewerName ??
    viewerId;
  const viewerIdentityReady = Boolean(
    !linearStatus.isLoading &&
    linearStatus.error === null &&
    viewerId?.trim() &&
    viewerLabel?.trim(),
  );
  const counts = useMemo(
    () => ({
      writable: tasks.filter((task) => task.linearSource?.active).length,
      inactive: tasks.filter(
        (task) => task.linearSource && !task.linearSource.active,
      ).length,
      local: tasks.filter((task) => !task.linearSource).length,
      reassigned: tasks.filter(
        (task) =>
          task.linearSource?.active &&
          task.linearSource.assignee !== null &&
          task.linearSource.assignee.id !== viewerId,
      ).length,
      unassigned: tasks.filter(
        (task) =>
          task.linearSource?.active && task.linearSource.assignee === null,
      ).length,
    }),
    [tasks, viewerId],
  );
  const targetNeedsViewerIdentity = counts.writable > 0;
  const canSetTarget = !targetNeedsViewerIdentity || viewerIdentityReady;
  const canAssign = !targetNeedsViewerIdentity || viewerIdentityReady;
  const project = projects.data?.find((item) => item.id === projectId);
  const preset = presets.data?.find((item) => item.id === presetId);
  useEffect(() => {
    if (!canSetTarget) setConfirmingTarget(false);
  }, [canSetTarget]);
  useEffect(() => {
    if (!canAssign) setConfirming(null);
  }, [canAssign]);
  useEffect(() => {
    if (!requestedAction) {
      focusedRequestedAction.current = null;
      return;
    }
    const loadedPresets = presets.data;
    if (requestedAction === "start") {
      if (loadedPresets === undefined) return;
      if (loadedPresets.length === 0) {
        setCreatePresetKey(Date.now());
        onRequestedActionHandled?.();
        return;
      }
      if (!preset) {
        if (focusedRequestedAction.current !== requestedAction) {
          focusedRequestedAction.current = requestedAction;
          presetSelectRef.current?.focus();
        }
        return;
      }
    }
    setConfirming(requestedAction);
    onRequestedActionHandled?.();
  }, [requestedAction, onRequestedActionHandled, preset, presets.data]);

  const updateExecutionTargets = async (clear: boolean) => {
    if (tasks.length > 25) return;
    if (!clear && !canSetTarget) return;
    setRunning(true);
    try {
      if (clear) {
        await delegationRpc.call("executionTargetsClear", {
          taskIds: tasks.map((task) => task.id),
        });
        onComplete(`Cleared ${tasks.length} task overrides`);
      } else if (projectId) {
        const response = await delegationRpc.call("executionTargetsSet", {
          taskIds: tasks.map((task) => task.id),
          bbProjectId: projectId,
          expectedViewerId: targetNeedsViewerIdentity ? viewerId! : null,
        });
        const successes = response.results.filter((result) => result.ok);
        const failures = response.results.filter((result) => !result.ok);
        const ownership = (value: "claimed" | "unchanged" | "local") =>
          successes.filter((result) => result.ownership === value).length;
        const failureSummary = failures
          .map((result) =>
            result.error.code === "viewer_changed"
              ? "Linear viewer changed; review and confirm again"
              : result.error.code === "rate_limited" && result.error.retryAt
                ? `${result.error.message} (retry at ${result.error.retryAt})`
                : result.error.message,
          )
          .join("; ");
        onComplete(
          `${ownership("claimed")} claimed, ${ownership("unchanged")} unchanged, ${ownership("local")} local${failureSummary ? `; ${failures.length} failed: ${failureSummary}` : ""}`,
          failures.length > 0,
        );
      }
    } catch (error) {
      onComplete(error instanceof Error ? error.message : String(error), true);
    } finally {
      setRunning(false);
    }
  };

  const submit = async (action: BulkAction) => {
    if (tasks.length > 25) return;
    if (action === "start" && !preset) return;
    const payload = {
      taskIds: tasks.map((task) => task.id),
      start: action === "start",
      expectedViewerId: targetNeedsViewerIdentity ? viewerId! : null,
      ...(action === "start" ? { presetId: preset!.id } : {}),
      ...(projectId ? { bbProjectId: projectId } : {}),
      ...(action === "start" && command.trim()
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
      const failures = response.results.filter((result) => !result.ok);
      const byCode = new Map<string, number>();
      for (const result of failures)
        byCode.set(result.error.code, (byCode.get(result.error.code) ?? 0) + 1);
      const detail = [...byCode]
        .map(([code, count]) => `${count} ${code.replaceAll("_", " ")}`)
        .join(", ");
      const verb = action === "start" ? "started" : "assigned";
      onComplete(
        `${succeeded} ${verb}${detail ? `; ${detail}` : ""}`,
        failures.length > 0,
      );
      if (failures.length === 0) onClear();
    } catch (error) {
      pendingInvocation.current = isAmbiguousTransportFailure(error)
        ? { fingerprint, id: invocationId, ambiguous: true }
        : null;
      onComplete(error instanceof Error ? error.message : String(error), true);
    } finally {
      setRunning(false);
    }
  };

  const viewer = viewerLabel ?? "the authenticated Linear viewer";
  const action = confirming;
  return (
    <>
      <div
        role="toolbar"
        aria-label="Bulk task actions"
        className="flex flex-wrap items-end gap-2 border-b border-border-hairline bg-background px-3.5 py-2"
      >
        <strong className="flex h-7 items-center self-end text-sm tabular-nums">
          {tasks.length} selected
        </strong>
        <label className="inline-flex flex-col gap-1 text-xs text-muted-foreground">
          Set BB project
          <select
            aria-label="Set BB project"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            className="h-7 rounded-md border border-input bg-background px-2 text-sm text-foreground"
          >
            <option value="">Resolved per task</option>
            {projects.data?.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <Button
          size="sm"
          variant="outline"
          disabled={running || !projectId || tasks.length > 25 || !canSetTarget}
          onClick={() => {
            if (canSetTarget) setConfirmingTarget(true);
          }}
        >
          Save target
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={running || tasks.length > 25}
          onClick={() => void updateExecutionTargets(true)}
        >
          Clear targets
        </Button>
        {presets.data?.length === 0 ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setCreatePresetKey(Date.now())}
          >
            Add a preset…
          </Button>
        ) : (
          <label className="inline-flex flex-col gap-1 text-xs text-muted-foreground">
            Agent
            <select
              ref={presetSelectRef}
              aria-label="Agent preset"
              value={presetId}
              onChange={(e) => setPresetId(e.target.value)}
              className="h-7 rounded-md border border-input bg-background px-2 text-sm text-foreground"
            >
              <option value="">Choose preset…</option>
              {presets.data?.map((item: Preset) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="inline-flex min-w-48 flex-1 flex-col gap-1 text-xs text-muted-foreground">
          Command
          <textarea
            aria-label="Command"
            maxLength={8000}
            rows={1}
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            className="block min-h-7 w-full resize-y rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground"
          />
        </label>
        <Button
          size="sm"
          disabled={running || tasks.length > 25 || !canAssign}
          onClick={() => {
            if (canAssign) setConfirming("assign");
          }}
        >
          Assign
        </Button>
        <Button
          size="sm"
          disabled={running || !preset || tasks.length > 25 || !canAssign}
          onClick={() => {
            if (canAssign) setConfirming("start");
          }}
        >
          {running ? "Working…" : "Assign & start"}
        </Button>
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear
        </Button>
      </div>
      <ConfirmDialog
        open={confirmingTarget}
        onOpenChange={setConfirmingTarget}
        title={`Set execution target for ${tasks.length} tasks?`}
        confirmLabel="Set target"
        onConfirm={() => void updateExecutionTargets(false)}
        description={`${counts.writable} writable mapped Linear issues will be reassigned to ${viewer}; ${counts.reassigned} currently have another owner and ${counts.unassigned} are unassigned. ${counts.local} local tasks have no Linear ownership changes. ${counts.inactive} inactive mappings cannot be claimed and may return a typed failure. Project: ${project?.name ?? "unknown"}.`}
      />
      <ConfirmDialog
        open={action !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={`${action === "start" ? "Assign and start" : "Assign"} ${tasks.length} tasks?`}
        confirmLabel={action === "start" ? "Assign & start" : "Assign"}
        onConfirm={() => {
          if (action && canAssign) void submit(action);
        }}
        description={
          <span className="space-y-2">
            <span className="block">
              {counts.writable} mapped writable Linear issues will be assigned
              to {viewer}; {counts.reassigned} currently have another owner.{" "}
              {counts.local} local tasks are unaffected upstream;{" "}
              {counts.inactive} inactive mappings will be reported individually
              and do not block safe tasks.
            </span>
            <span className="block">
              Project: {project?.name ?? "each task’s resolved target"}.{" "}
              {action === "start"
                ? `Agent: ${preset ? `${preset.name} (${preset.providerId})` : "none"}. Command: ${command.trim() || "none"}.`
                : "No agent will be started; agent and command fields are not sent."}
            </span>
          </span>
        }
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
