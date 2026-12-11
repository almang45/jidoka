import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AvailableUpdate, Updater } from "../src/updater";
import { UpdateBanner } from "../src/components/UpdateBanner";

function fakeUpdater(over: Partial<Updater> = {}) {
  let trayListener: (() => void) | undefined;
  const unlisten = vi.fn();
  const updater: Updater = {
    enabled: vi.fn(async () => true),
    check: vi.fn(async () => null),
    onCheckRequest: vi.fn(async (listener: () => void) => {
      trayListener = listener;
      return unlisten;
    }),
    stopDaemon: vi.fn(async () => undefined),
    relaunch: vi.fn(async () => undefined),
    ...over,
  };
  const tray = () => act(() => trayListener?.());
  return { updater, tray, unlisten };
}

const update = (over: Partial<AvailableUpdate> = {}): AvailableUpdate => ({
  version: "0.3.0",
  currentVersion: "0.2.0",
  notes: "Faster startup",
  install: vi.fn(async (onProgress: (d: number, t: number | null) => void) => {
    onProgress(512 * 1024, 1024 * 1024);
  }),
  ...over,
});

beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => undefined));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("UpdateBanner", () => {
  it("does nothing when the build has no updater key", async () => {
    const { updater } = fakeUpdater({ enabled: vi.fn(async () => false) });
    render(<UpdateBanner updater={updater} />);
    await waitFor(() => expect(updater.enabled).toHaveBeenCalled());
    expect(updater.check).not.toHaveBeenCalled();
    expect(updater.onCheckRequest).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers an update found on launch, installs it, stops the daemon and relaunches", async () => {
    const found = update();
    const { updater } = fakeUpdater({ check: vi.fn(async () => found) });
    render(<UpdateBanner updater={updater} />);
    expect(await screen.findByText("Nakhoda 0.3.0 is available (you have 0.2.0).")).toBeTruthy();
    expect(screen.getByText("Faster startup")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Download & restart" }));
    await waitFor(() => expect(updater.relaunch).toHaveBeenCalled());
    expect(found.install).toHaveBeenCalled();
    expect(vi.mocked(updater.stopDaemon).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(updater.relaunch).mock.invocationCallOrder[0]);
    expect(screen.getByText("Restarting into Nakhoda 0.3.0…")).toBeTruthy();
  });

  it("shows download progress with and without a known size", async () => {
    let report: ((d: number, t: number | null) => void) | undefined;
    let finish: (() => void) | undefined;
    const found = update({
      install: (onProgress) =>
        new Promise<void>((resolve) => {
          report = onProgress;
          finish = resolve;
        }),
    });
    const { updater } = fakeUpdater({ check: vi.fn(async () => found) });
    render(<UpdateBanner updater={updater} />);
    fireEvent.click(await screen.findByRole("button", { name: "Download & restart" }));
    act(() => report?.(3 * 1_048_576, 4 * 1_048_576));
    expect(screen.getByText("Installing Nakhoda 0.3.0. Downloading… 75%")).toBeTruthy();
    act(() => report?.(1_572_864, null));
    expect(screen.getByText("Installing Nakhoda 0.3.0. Downloading… 1.5 MB")).toBeTruthy();
    await act(async () => finish?.());
    await waitFor(() => expect(updater.relaunch).toHaveBeenCalled());
  });

  it("keeps the old version running when the install fails, and explains a failed restart", async () => {
    const broken = update({ install: vi.fn(async () => Promise.reject(new Error("signature mismatch"))) });
    const { updater, tray } = fakeUpdater({
      check: vi.fn<Updater["check"]>().mockResolvedValueOnce(broken).mockResolvedValue(update()),
      relaunch: vi.fn(async () => Promise.reject(new Error("exec failed"))),
    });
    render(<UpdateBanner updater={updater} />);
    fireEvent.click(await screen.findByRole("button", { name: "Download & restart" }));
    expect(await screen.findByText("Update failed: signature mismatch. Nakhoda 0.2.0 is still running.")).toBeTruthy();
    expect(updater.stopDaemon).not.toHaveBeenCalled();

    tray();
    fireEvent.click(await screen.findByRole("button", { name: "Download & restart" }));
    expect(await screen.findByText(/Nakhoda 0.3.0 is installed but could not restart \(exec failed\)/)).toBeTruthy();
    fireEvent.click(screen.getByTitle("Dismiss"));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("answers a tray check with up to date or the error, but stays silent on automatic failures", async () => {
    const { updater, tray } = fakeUpdater({
      check: vi
        .fn<Updater["check"]>()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("404 latest.json")),
    });
    render(<UpdateBanner updater={updater} />);
    await waitFor(() => expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("check_failed")));
    expect(screen.queryByRole("status")).toBeNull();

    tray();
    expect(await screen.findByText("Nakhoda is up to date.")).toBeTruthy();
    tray();
    expect(await screen.findByText("Update check failed: 404 latest.json")).toBeTruthy();
  });

  it("does not re-offer a postponed version automatically, but does when asked", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { updater, tray } = fakeUpdater({ check: vi.fn(async () => update()) });
    render(<UpdateBanner updater={updater} intervalMs={1000} />);
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    expect(screen.queryByRole("status")).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(updater.check).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("status")).toBeNull();

    tray();
    expect(await screen.findByText("Nakhoda 0.3.0 is available (you have 0.2.0).")).toBeTruthy();
  });

  it("keeps an install running when a check that started earlier resolves", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolveLate: ((u: AvailableUpdate | null) => void) | undefined;
    let finishInstall: (() => void) | undefined;
    const found = update({
      install: vi.fn(() => new Promise<void>((resolve) => (finishInstall = resolve))),
    });
    const { updater, tray } = fakeUpdater({
      check: vi
        .fn<Updater["check"]>()
        .mockResolvedValueOnce(found)
        .mockImplementationOnce(() => new Promise((resolve) => (resolveLate = resolve)))
        .mockResolvedValue(found),
    });
    render(<UpdateBanner updater={updater} intervalMs={1000} />);
    await screen.findByRole("button", { name: "Download & restart" });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(updater.check).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Download & restart" }));
    await act(async () => resolveLate?.(found));
    tray();
    expect(screen.queryByRole("button", { name: "Download & restart" })).toBeNull();
    expect(screen.getByText(/Installing Nakhoda 0.3.0/)).toBeTruthy();
    expect(updater.check).toHaveBeenCalledTimes(2);
    expect(found.install).toHaveBeenCalledTimes(1);

    await act(async () => finishInstall?.());
    await waitFor(() => expect(updater.relaunch).toHaveBeenCalled());
  });

  it("ignores a tray request while a check is running and unsubscribes on unmount", async () => {
    let resolveCheck: ((u: AvailableUpdate | null) => void) | undefined;
    const { updater, tray, unlisten } = fakeUpdater({
      check: vi.fn(() => new Promise<AvailableUpdate | null>((resolve) => (resolveCheck = resolve))),
    });
    const view = render(<UpdateBanner updater={updater} />);
    await waitFor(() => expect(updater.onCheckRequest).toHaveBeenCalled());
    tray();
    expect(updater.check).toHaveBeenCalledTimes(1);
    await act(async () => resolveCheck?.(null));
    view.unmount();
    expect(unlisten).toHaveBeenCalled();
  });

  it("logs a failed start-up and stops listening if unmounted while subscribing", async () => {
    const failing = fakeUpdater({ enabled: vi.fn(async () => Promise.reject(new Error("no ipc"))) });
    render(<UpdateBanner updater={failing.updater} />);
    await waitFor(() => expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("init_failed")));

    let subscribed: ((stop: () => void) => void) | undefined;
    const stop = vi.fn();
    const slow = fakeUpdater({ onCheckRequest: vi.fn(() => new Promise<() => void>((resolve) => (subscribed = resolve))) });
    const view = render(<UpdateBanner updater={slow.updater} />);
    await waitFor(() => expect(slow.updater.onCheckRequest).toHaveBeenCalled());
    view.unmount();
    await act(async () => subscribed?.(stop));
    expect(stop).toHaveBeenCalled();
  });
});
