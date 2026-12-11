import type { AgentEngine, WorkspaceStatus } from "@nakhoda/shared";
import { isClaudeEngine } from "../runtime/engines.js";

/**
 * Screen rules: the status fallback for engines without hooks (agy, shell, or claude with hooks off).
 * Evaluated once a tmux pane has gone quiet, against the bottom of the visible screen and the pane's
 * foreground process. First matching rule wins, so order rules from most to least specific.
 */

export type EngineFamily = "claude" | "agy" | "shell";

export interface ScreenRule {
  id: string;
  engines: readonly EngineFamily[];
  status: WorkspaceStatus;
  description: string;
  /** Matched against the last non-empty line ("last") or the bottom SCREEN_TAIL_LINES lines ("tail"). */
  screen?: { pattern: RegExp; scope: "last" | "tail" };
  /** Matched against tmux #{pane_current_command}. */
  foreground?: RegExp;
  /** Rule applies only when the foreground command does NOT match. */
  foregroundNot?: RegExp;
}

export interface ScreenRuleMatch {
  status: WorkspaceStatus;
  rule: string;
  detail: string;
}

export const SCREEN_TAIL_LINES = 15;

const SHELLS = /^-?(?:ba|z|fi|da|k|tc|c)?sh$/;

export const SCREEN_RULES: readonly ScreenRule[] = [
  // ---- needs you ----
  {
    id: "claude:permission-prompt",
    engines: ["claude"],
    status: "blocked",
    description: "Claude permission dialog is open",
    screen: { pattern: /Do you want to (?:proceed|make this edit|create|allow)|Would you like to proceed/i, scope: "tail" },
  },
  {
    id: "claude:trust-dialog",
    engines: ["claude"],
    status: "blocked",
    description: "Claude asks whether to trust the working folder",
    screen: { pattern: /Yes, I trust this folder|Do you trust the files/i, scope: "tail" },
  },
  {
    id: "agy:confirmation",
    engines: ["agy"],
    status: "blocked",
    description: "Antigravity is asking for confirmation",
    screen: {
      pattern: /Allow execution|Apply this change|Do you want to|Waiting for (?:user )?confirmation|\(y\/n\)|\[y\/N\]|\[Y\/n\]/i,
      scope: "tail",
    },
  },
  {
    id: "shell:input-prompt",
    engines: ["shell"],
    status: "blocked",
    description: "A command is waiting for an answer or a password",
    screen: {
      pattern: /\[y\/N\]|\[Y\/n\]|\(y\/n\)|\(yes\/no(?:\/\[fingerprint\])?\)|(?:password|passphrase)[^:]*:\s*$|Press (?:any key|enter|return)/i,
      scope: "last",
    },
  },
  // ---- error ----
  {
    id: "claude:api-error",
    engines: ["claude"],
    status: "error",
    description: "Claude reported an API error",
    screen: { pattern: /API Error/, scope: "tail" },
  },
  {
    id: "agy:api-error",
    engines: ["agy"],
    status: "error",
    description: "Antigravity reported an API or quota error",
    screen: { pattern: /API Error|quota exceeded|RESOURCE_EXHAUSTED/i, scope: "tail" },
  },
  // ---- still working (quiet but busy) ----
  {
    id: "claude:spinner",
    engines: ["claude"],
    status: "working",
    description: "Claude shows its interrupt hint, so a turn is running",
    screen: { pattern: /esc to interrupt/i, scope: "tail" },
  },
  {
    id: "agy:spinner",
    engines: ["agy"],
    status: "working",
    description: "Antigravity shows its cancel hint, so a turn is running",
    screen: { pattern: /esc to (?:cancel|interrupt)/i, scope: "tail" },
  },
  {
    id: "shell:foreground-process",
    engines: ["shell"],
    status: "working",
    description: "A non-shell process holds the terminal",
    foregroundNot: SHELLS,
  },
  {
    id: "shell:prompt",
    engines: ["shell"],
    status: "idle",
    description: "The shell is back at its prompt",
    foreground: SHELLS,
  },
];

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

export function engineFamily(engine: AgentEngine): EngineFamily {
  if (isClaudeEngine(engine)) return "claude";
  return engine === "agy" ? "agy" : "shell";
}

/** Bottom `lines` non-empty lines of a capture, escape sequences and trailing blanks removed. */
export function screenTail(capture: string, lines = SCREEN_TAIL_LINES): string[] {
  return capture
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(-lines);
}

function ruleMatches(rule: ScreenRule, tail: string[], foreground: string): boolean {
  if (rule.foreground && !rule.foreground.test(foreground)) return false;
  if (rule.foregroundNot && (!foreground || rule.foregroundNot.test(foreground))) return false;
  if (rule.screen) {
    const text = rule.screen.scope === "last" ? (tail[tail.length - 1] ?? "") : tail.join("\n");
    if (!rule.screen.pattern.test(text)) return false;
  }
  return true;
}

/**
 * First matching rule for this engine; with no match, a quiet agent pane means its turn ended
 * ("done") and a quiet shell is "idle".
 */
export function evaluateScreenRules(
  engine: AgentEngine,
  capture: string,
  foreground: string,
  rules: readonly ScreenRule[] = SCREEN_RULES
): ScreenRuleMatch {
  const family = engineFamily(engine);
  const tail = screenTail(capture);
  for (const rule of rules) {
    if (!rule.engines.includes(family)) continue;
    if (ruleMatches(rule, tail, foreground)) {
      return { status: rule.status, rule: rule.id, detail: rule.description };
    }
  }
  return family === "shell"
    ? { status: "idle", rule: "shell:quiet", detail: "Output went quiet" }
    : { status: "done", rule: `${family}:quiet`, detail: "Output went quiet with no prompt or spinner on screen" };
}
