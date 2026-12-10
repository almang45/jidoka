import { vi } from "vitest";
import type { Workspace } from "@jidoka/shared";
import type { ChatTurnCallbacks } from "../src/runtime/chatRunner.js";

// The real module, not the mock: importing it normally from inside its own vi.mock factory deadlocks.
const { ChatBusyError } = await vi.importActual<typeof import("../src/runtime/chatRunner.js")>(
  "../src/runtime/chatRunner.js"
);

/** Stand-ins for the process-spawning runtimes; wire them in with vi.mock in each test file. */
export class MockTmuxBackend {
  listSessions = vi.fn(async (): Promise<Array<{ name: string; currentCommand: string; activity: number }>> => []);
  createSession = vi.fn(async (_options: {
    sessionName: string;
    cwd: string;
    command: string[];
    sessionEnv?: Record<string, string>;
  }): Promise<void> => undefined);
  ensureSession = vi.fn(async (_options: {
    sessionName: string;
    cwd: string;
    command: string[];
    sessionEnv?: Record<string, string>;
  }): Promise<boolean> => false);
  hasSession = vi.fn(async (_name: string): Promise<boolean> => false);
  sendText = vi.fn(async (_name: string, _text: string, _enter?: boolean): Promise<void> => undefined);
  interrupt = vi.fn(async (_name: string): Promise<void> => undefined);
  killSession = vi.fn(async (_name: string): Promise<void> => undefined);
  captureScreen = vi.fn(async (_name: string, _lines?: number): Promise<string> => "tmux screen");
}

export class MockHerdrBackend {
  bin = vi.fn(async (): Promise<string | null> => "/usr/bin/hc");
  isAvailable = vi.fn(async (): Promise<boolean> => false);
  listTerminals = vi.fn(async (): Promise<unknown[] | null> => []);
  spawn = vi.fn(async (_options: {
    command: string[];
    cwd: string;
    name: string;
    env?: Record<string, string>;
    sessionEnv?: Record<string, string>;
  }): Promise<string> => "hc-addr-1");
  send = vi.fn(async (_address: string, _text: string): Promise<void> => undefined);
  interrupt = vi.fn(async (_address: string): Promise<void> => undefined);
  read = vi.fn(async (_address: string): Promise<string> => "herdr screen");
  kill = vi.fn(async (_address: string): Promise<void> => undefined);
}

export interface RecordedTurn {
  workspace: Workspace;
  prompt: string;
  opts: { systemPrompt?: string };
  cb: ChatTurnCallbacks;
}

/** Mirrors ChatRunner's one-turn-per-workspace contract; tests end turns through the recorded callbacks. */
export class MockChatRunner {
  readonly turns: RecordedTurn[] = [];
  private readonly active = new Set<string>();

  isRunning = vi.fn((workspaceId: string): boolean => this.active.has(workspaceId));
  interrupt = vi.fn((workspaceId: string): boolean => this.active.has(workspaceId));
  killAll = vi.fn((): void => undefined);
  runTurn = vi.fn(
    (workspace: Workspace, prompt: string, opts: { systemPrompt?: string }, cb: ChatTurnCallbacks): void => {
      if (this.active.has(workspace.id)) throw new ChatBusyError(workspace.id);
      this.active.add(workspace.id);
      const settle = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A): void => {
        this.active.delete(workspace.id);
        fn(...args);
      };
      this.turns.push({
        workspace,
        prompt,
        opts,
        cb: {
          ...cb,
          onComplete: settle(cb.onComplete),
          onInterrupted: settle(cb.onInterrupted),
          onError: settle(cb.onError),
        },
      });
      // The real runner flips the workspace to working before spawning.
      cb.onUpdateWorkspace({ status: "working", activity: "Running claude…" });
    }
  );
}

export class MockOpsManager {
  snapshot = vi.fn(async (_workspaces: unknown): Promise<unknown> => ({ stub: true }));
  readWorktrees = vi.fn(async (_force?: boolean): Promise<unknown[]> => []);
}
