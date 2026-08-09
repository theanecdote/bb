import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@bb/plugin-sdk/testing";
import plugin from "../server";
import { createLinearClient } from "./client.js";
import { createLinearClientSnapshotCache } from "./index.js";

afterEach(() => vi.unstubAllGlobals());

describe("Linear production lifecycle", () => {
  it("re-reads settings when credentials rotate during a snapshot read", async () => {
    let configuredKey = "old-key";
    let resolveOldRead!: (key: string | null) => void;
    const readConfiguredKey = vi
      .fn<() => Promise<string | null>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOldRead = resolve;
          }),
      )
      .mockImplementation(async () => configuredKey);
    const createdKeys: string[] = [];
    const snapshots = createLinearClientSnapshotCache(
      readConfiguredKey,
      (key) => {
        createdKeys.push(key);
        return createLinearClient({ apiKey: key });
      },
    );

    const pending = snapshots.get();
    await vi.waitFor(() => expect(readConfiguredKey).toHaveBeenCalledOnce());
    configuredKey = "new-key";
    snapshots.invalidate();
    resolveOldRead("old-key");

    const current = await pending;
    expect(current.generation).toBe(1);
    expect(createdKeys).toEqual(["new-key"]);
    expect(await snapshots.get()).toBe(current);
    expect(snapshots.isCurrent(current)).toBe(true);
    expect(readConfiguredKey).toHaveBeenCalledTimes(3);
  });

  it("registers a secret, strict safe RPC, configuration status, and one service", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    expect(
      harness.registrations.settingsDescriptors.linearApiKey,
    ).toMatchObject({ secret: true, type: "string" });
    expect(
      harness.registrations.services.filter(
        ({ name }) => name === "linear-sync",
      ),
    ).toHaveLength(1);
    const status = await harness.callRpc("linearStatus", null);
    expect(status).toMatchObject({
      configured: false,
      viewerName: null,
      activeIssueCount: 0,
    });
    expect(JSON.stringify(status)).not.toContain("linearApiKey");
    expect(harness.needsConfigurationMessages).toHaveLength(1);
    await harness.dispose();
  });

  it("contains unauthorized credentials and accepts key rotation", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }],
          }),
          { status: 400 },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const { bb, harness } = createFakePluginHost({
      settings: { linearApiKey: "secret-one" },
    });
    await plugin(bb);
    const first = await harness.callRpc("linearSyncNow", null);
    expect(first).toMatchObject({
      ok: false,
      error: { code: "LINEAR_API_ERROR" },
    });
    expect(JSON.stringify(first)).not.toContain("secret-one");
    expect(harness.needsConfigurationMessages.at(-1)).toContain("rejected");
    await harness.setSettings({ linearApiKey: "secret-two" });
    await harness.callRpc("linearSyncNow", null);
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({
      Authorization: "secret-two",
    });
    await harness.dispose();
  });

  it("clears persisted viewer identity and publishes when the API key changes", async () => {
    const { bb, harness } = createFakePluginHost({
      settings: { linearApiKey: "secret-one" },
    });
    await plugin(bb);
    const db = bb.storage.database();
    db.prepare(
      `
      UPDATE linear_sync_state SET
        viewer_id = ?, viewer_name = ?, viewer_display_name = ?,
        api_key_fingerprint = ?, last_successful_sync_at = ?
      WHERE id = 1
    `,
    ).run(
      "viewer-one",
      "viewer@example.com",
      "Viewer One",
      "old-fingerprint",
      "2026-08-09T00:00:00.000Z",
    );

    await harness.setSettings({ linearApiKey: "secret-two" });

    expect(await harness.callRpc("linearStatus", null)).toMatchObject({
      viewerId: null,
      viewerName: null,
      viewerDisplayName: null,
      lastSuccessfulSyncAt: "2026-08-09T00:00:00.000Z",
    });
    expect(
      db
        .prepare(
          "SELECT api_key_fingerprint FROM linear_sync_state WHERE id = 1",
        )
        .get(),
    ).toEqual({ api_key_fingerprint: null });
    expect(harness.realtimeSignals.at(-1)).toEqual({
      channel: "linear:changed",
      payload: null,
    });
    db.close();
    await harness.dispose();
  });

  it("terminates the background service after rejected credentials without polling again", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }],
          }),
          { status: 400 },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const { bb, harness } = createFakePluginHost({
      settings: { linearApiKey: "rejected-secret" },
    });
    await plugin(bb);

    await harness.runService("linear-sync").done;
    expect(fetch).toHaveBeenCalledOnce();
    expect(harness.needsConfigurationMessages.at(-1)).toContain("rejected");
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(fetch).toHaveBeenCalledOnce();

    await harness.dispose();
    vi.useRealTimers();
  });
});
