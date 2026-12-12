import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEscape } from "../src/escape";

afterEach(cleanup);

const esc = (target: Window | Element = window) => fireEvent.keyDown(target, { key: "Escape" });

describe("useEscape", () => {
  it("closes only the most recently opened overlay, and an underneath one last", () => {
    const page = vi.fn();
    const drawer = vi.fn();
    const dialog = vi.fn();
    renderHook(() => useEscape(true, drawer));
    renderHook(() => useEscape(true, dialog));
    renderHook(() => useEscape(true, page, true));
    esc();
    expect(dialog).toHaveBeenCalledOnce();
    expect(drawer).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  });

  it("moves to the next one once the top closes", () => {
    const first = vi.fn();
    const second = vi.fn();
    renderHook(() => useEscape(true, first));
    const top = renderHook(({ open }) => useEscape(open, second), { initialProps: { open: true } });
    top.rerender({ open: false });
    esc();
    expect(second).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledOnce();
  });

  it("leaves Escape to a focused terminal and to fields that handled it", () => {
    const close = vi.fn();
    renderHook(() => useEscape(true, close));
    const term = document.createElement("div");
    term.className = "xterm";
    const textarea = document.createElement("textarea");
    term.appendChild(textarea);
    document.body.appendChild(term);
    esc(textarea);
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(close).not.toHaveBeenCalled();
    term.remove();
  });

  it("calls the latest close function", () => {
    const a = vi.fn();
    const b = vi.fn();
    const hook = renderHook(({ fn }) => useEscape(true, fn), { initialProps: { fn: a } });
    hook.rerender({ fn: b });
    esc();
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledOnce();
  });
});
