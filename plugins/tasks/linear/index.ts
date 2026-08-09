import type { BbPluginApi } from "@bb/plugin-sdk";
import { createHash } from "node:crypto";
import type { TasksApiStore } from "../api/index.js";
import { publishProjectsChanged, publishTasksChanged } from "../api/index.js";
import { createLinearClient } from "./client.js";
import {
  createLinearMutationBridge,
  type LinearClientSnapshot,
} from "./mutations.js";
import type { LinearMappingStore } from "./store.js";
import {
  createLinearSyncService,
  type LinearSyncResult,
  type LinearSyncStatus,
} from "./sync.js";
import type { LinearClient } from "./types.js";

const POLL_MS = 5 * 60 * 1000;
const needsConfiguration = (message: string) =>
  Object.assign(new Error(message), { name: "NeedsConfigurationError" });

export interface LinearRuntime {
  mutations: ReturnType<typeof createLinearMutationBridge>;
  status(): Promise<LinearSyncStatus & { configured: boolean }>;
  sync(signal?: AbortSignal): Promise<LinearSyncResult>;
  projects(): ReturnType<LinearMappingStore["listLinearProjects"]>;
  relations(
    taskId: string,
  ): ReturnType<LinearMappingStore["listBlockingRelationsByTask"]>;
}

export function registerLinearIntegration(
  bb: BbPluginApi,
  store: TasksApiStore,
  mappings: LinearMappingStore,
): LinearRuntime {
  const settings = bb.settings.define({
    linearApiKey: {
      type: "string",
      label: "Linear API key",
      description:
        "Personal API key used to synchronize assigned issues and active project issues.",
      secret: true,
    },
  });
  let cached: { key: string; snapshot: LinearClientSnapshot } | null = null;
  let clientGeneration = 0;

  const configuredKey = async () =>
    (await settings.get()).linearApiKey?.trim() || null;
  const getClientSnapshot = async (): Promise<LinearClientSnapshot> => {
    const key = await configuredKey();
    if (!key)
      throw needsConfiguration(
        "Configure the Linear API key and reload the plugin.",
      );
    if (cached?.key === key) return cached.snapshot;
    const snapshot = {
      generation: clientGeneration,
      apiKeyFingerprint: createHash("sha256").update(key).digest("hex"),
      client: createLinearClient({ apiKey: key }),
    };
    cached = { key, snapshot };
    return snapshot;
  };
  const service = createLinearSyncService({
    // Resolve once at the start of a flight so key rotation cannot mix clients.
    client: getClientSnapshot,
    mappings,
    store,
    publishProjectChanged: (id) => publishProjectsChanged(bb, id),
    publishTaskChanged: (taskId, projectId) =>
      publishTasksChanged(bb, taskId, projectId),
    warn: (message) => bb.log.warn(message),
  });
  const mutations = createLinearMutationBridge({
    client: getClientSnapshot,
    mappings,
  });
  settings.onChange(() => {
    cached = null;
    clientGeneration += 1;
    mutations.clearWorkflowStateCache();
  });

  const sync = async (signal?: AbortSignal) => {
    if (!(await configuredKey()))
      throw needsConfiguration(
        "Configure the Linear API key and reload the plugin.",
      );
    const result = await service.sync(signal);
    if (service.rejectedCredentials())
      bb.status.needsConfiguration(
        "The Linear API key was rejected. Configure a valid key and reload the plugin.",
      );
    bb.realtime.publish("linear:changed", null);
    return result;
  };
  bb.background.service("linear-sync", {
    async start(signal) {
      if (!(await configuredKey())) {
        bb.status.needsConfiguration(
          "Configure the Linear API key and reload the plugin.",
        );
        throw needsConfiguration(
          "Configure the Linear API key and reload the plugin.",
        );
      }
      while (!signal.aborted) {
        const status = service.getStatus();
        if (!status.retryAt || Date.parse(status.retryAt) <= Date.now()) {
          try {
            const result = await sync(signal);
            if (service.rejectedCredentials())
              throw needsConfiguration(
                "The Linear API key was rejected. Configure a valid key and reload the plugin.",
              );
            if (!result.ok)
              bb.log.warn(
                `Linear sync failed: ${result.error?.message ?? "Unknown error"}`,
              );
          } catch (error) {
            if ((error as { name?: string }).name === "NeedsConfigurationError")
              throw error;
            bb.log.warn("Linear sync failed; retrying on the next tick");
          }
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          const timer = setTimeout(resolve, POLL_MS);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    },
  });

  return {
    mutations,
    sync,
    projects: () => mappings.listLinearProjects(),
    relations: (taskId) => mappings.listBlockingRelationsByTask(taskId),
    async status() {
      const configured = Boolean(await configuredKey());
      if (!configured)
        bb.status.needsConfiguration(
          "Configure the Linear API key and reload the plugin.",
        );
      return { configured, ...service.getStatus() };
    },
  };
}
