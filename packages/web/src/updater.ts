// Must match UPDATE_CHECK_EVENT in src-tauri/src/lib.rs (the tray's "Check for Updates…").
export const UPDATE_CHECK_EVENT = "nakhoda://check-for-updates";

export interface AvailableUpdate {
  version: string;
  currentVersion: string;
  notes?: string;
  /** Downloads, verifies the signature and installs; total is null when the server sends no length. */
  install(onProgress: (downloaded: number, total: number | null) => void): Promise<void>;
}

/** The desktop shell's updater, behind an interface so the banner can be tested without Tauri. */
export interface Updater {
  /** False when the build has no updater public key, so checks would always fail. */
  enabled(): Promise<boolean>;
  check(): Promise<AvailableUpdate | null>;
  /** Subscribes to update checks requested from the tray; returns the unsubscribe function. */
  onCheckRequest(listener: () => void): Promise<() => void>;
  /** Stops the daemon sidecar so the relaunched version can bind its port; tmux sessions keep running. */
  stopDaemon(): Promise<void>;
  relaunch(): Promise<void>;
}

export const isDesktop = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// Imported lazily so the browser/PWA build never loads Tauri modules.
export const tauriUpdater: Updater = {
  async enabled() {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<boolean>("updater_enabled");
  },
  async check() {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check();
    if (!update) return null;
    return {
      version: update.version,
      currentVersion: update.currentVersion,
      ...(update.body ? { notes: update.body } : {}),
      install: async (onProgress) => {
        let downloaded = 0;
        let total: number | null = null;
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") total = event.data.contentLength ?? null;
          if (event.event === "Progress") downloaded += event.data.chunkLength;
          onProgress(downloaded, total);
        });
      },
    };
  },
  async onCheckRequest(listener) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen(UPDATE_CHECK_EVENT, () => listener());
  },
  async stopDaemon() {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("stop_daemon");
  },
  async relaunch() {
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  },
};

// Must match OPEN_SETTINGS_EVENT in src-tauri/src/lib.rs (app menu and tray "Settings…").
export const OPEN_SETTINGS_EVENT = "nakhoda://open-settings";

/** Runs a user-requested update check through the banner, the same flow as the menu's "Check for Updates…". */
export async function requestUpdateCheck(): Promise<void> {
  const { emit } = await import("@tauri-apps/api/event");
  await emit(UPDATE_CHECK_EVENT);
}

/** Subscribes to "Settings…" from the native menus; returns the unsubscribe function. */
export async function onOpenSettings(listener: () => void): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen(OPEN_SETTINGS_EVENT, () => listener());
}

/** Desktop app version, or null in the browser. */
export async function desktopVersion(): Promise<string | null> {
  if (!isDesktop()) return null;
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}
