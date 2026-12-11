import type { NotificationToast } from "@nakhoda/shared";

/**
 * Native notifications through the Web Notification API; inside the Tauri shell the notification
 * plugin backs the same API with OS notifications. Fires only when the window is not focused, since
 * an in-app toast already covers the focused case.
 */
export function maybeOsNotify(toast: NotificationToast): void {
  if (!toast.osNotify || typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;
  if (document.visibilityState === "visible" && document.hasFocus()) return;
  try {
    // tag collapses repeats per workspace, so a flapping agent cannot stack up OS notifications.
    new Notification(toast.title, { body: toast.body, tag: toast.workspaceId ?? toast.id });
  } catch (err) {
    console.warn("[nakhoda] OS notification failed", err);
  }
}

/** Browsers only show the permission prompt from a user gesture, so ask on the first click. */
export function requestOsNotifyPermissionOnFirstGesture(): () => void {
  if (typeof Notification === "undefined" || Notification.permission !== "default") return () => undefined;
  const ask = () => {
    window.removeEventListener("pointerdown", ask);
    Notification.requestPermission().catch((err: unknown) => {
      console.warn("[nakhoda] notification permission request failed", err);
    });
  };
  window.addEventListener("pointerdown", ask);
  return () => window.removeEventListener("pointerdown", ask);
}
