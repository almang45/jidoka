import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const listen = vi.fn();
const check = vi.fn();
const relaunch = vi.fn();
const emit = vi.fn();
const getVersion = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen, emit }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch }));

const { OPEN_SETTINGS_EVENT, UPDATE_CHECK_EVENT, desktopVersion, isDesktop, onOpenSettings, requestUpdateCheck, tauriUpdater } =
  await import("../src/updater");

afterEach(() => {
  vi.resetAllMocks();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe("tauriUpdater", () => {
  it("detects the desktop shell", () => {
    expect(isDesktop()).toBe(false);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(isDesktop()).toBe(true);
  });

  it("asks the shell whether the updater loaded, and stops the daemon through it", async () => {
    invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(undefined);
    expect(await tauriUpdater.enabled()).toBe(true);
    await tauriUpdater.stopDaemon();
    expect(invoke.mock.calls).toEqual([["updater_enabled"], ["stop_daemon"]]);
  });

  it("returns null when no update exists", async () => {
    check.mockResolvedValue(null);
    expect(await tauriUpdater.check()).toBeNull();
  });

  it("wraps an update and reports cumulative download progress", async () => {
    const downloadAndInstall = vi.fn(async (onEvent: (e: unknown) => void) => {
      onEvent({ event: "Started", data: { contentLength: 100 } });
      onEvent({ event: "Progress", data: { chunkLength: 40 } });
      onEvent({ event: "Progress", data: { chunkLength: 60 } });
      onEvent({ event: "Finished" });
    });
    check.mockResolvedValue({ version: "0.3.0", currentVersion: "0.2.0", body: "notes", downloadAndInstall });
    const update = await tauriUpdater.check();
    expect(update).toMatchObject({ version: "0.3.0", currentVersion: "0.2.0", notes: "notes" });
    const progress: Array<[number, number | null]> = [];
    await update?.install((d, t) => progress.push([d, t]));
    expect(progress).toEqual([
      [0, 100],
      [40, 100],
      [100, 100],
      [100, 100],
    ]);
  });

  it("treats a missing length or notes as unknown", async () => {
    check.mockResolvedValue({
      version: "0.3.0",
      currentVersion: "0.2.0",
      downloadAndInstall: async (onEvent: (e: unknown) => void) => onEvent({ event: "Started", data: {} }),
    });
    const update = await tauriUpdater.check();
    expect(update?.notes).toBeUndefined();
    const seen: Array<number | null> = [];
    await update?.install((_d, t) => seen.push(t));
    expect(seen).toEqual([null]);
  });

  it("listens for tray requests and relaunches through the process plugin", async () => {
    const unlisten = vi.fn();
    listen.mockImplementation(async (_event: string, handler: () => void) => {
      handler();
      return unlisten;
    });
    const listener = vi.fn();
    expect(await tauriUpdater.onCheckRequest(listener)).toBe(unlisten);
    expect(listen).toHaveBeenCalledWith(UPDATE_CHECK_EVENT, expect.any(Function));
    expect(listener).toHaveBeenCalled();
    await tauriUpdater.relaunch();
    expect(relaunch).toHaveBeenCalled();
  });
});

describe("settings page helpers", () => {
  it("requests an update check through the same event as the menus", async () => {
    await requestUpdateCheck();
    expect(emit).toHaveBeenCalledWith(UPDATE_CHECK_EVENT);
  });

  it("listens for Settings… from the native menus", async () => {
    const stop = vi.fn();
    listen.mockResolvedValue(stop);
    const listener = vi.fn();
    expect(await onOpenSettings(listener)).toBe(stop);
    expect(listen).toHaveBeenCalledWith(OPEN_SETTINGS_EVENT, expect.any(Function));
    (listen.mock.calls[0][1] as () => void)();
    expect(listener).toHaveBeenCalledOnce();
  });

  it("reads the app version only on desktop", async () => {
    expect(await desktopVersion()).toBeNull();
    expect(getVersion).not.toHaveBeenCalled();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    getVersion.mockResolvedValue("0.3.0");
    expect(await desktopVersion()).toBe("0.3.0");
  });
});
