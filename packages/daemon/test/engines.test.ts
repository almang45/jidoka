import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNEL_ENV_VARS } from "../src/delivery/channels.js";
import { buildAgentEnv, strippedEnvVars } from "../src/runtime/engines.js";

const agentEnv = (): Record<string, string> =>
  buildAgentEnv({ engine: "shell", workspaceId: "ws-1", socketPath: "/tmp/jd.sock", serverUrl: "http://127.0.0.1:0" });

describe("agent env", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("never passes delivery channel secrets to agents", () => {
    for (const name of CHANNEL_ENV_VARS) vi.stubEnv(name, `value-of-${name}`);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    vi.stubEnv("UNRELATED_VAR", "kept");
    const env = agentEnv();
    for (const name of CHANNEL_ENV_VARS) expect(env).not.toHaveProperty(name);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).toMatchObject({ UNRELATED_VAR: "kept", NAKHODA_WORKSPACE: "ws-1" });
  });

  it("strips channel secrets even when the API key is opted in", () => {
    vi.stubEnv("NAKHODA_USE_API_KEY", "1");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    vi.stubEnv("NAKHODA_TELEGRAM_BOT_TOKEN", "123:abc");
    const env = agentEnv();
    expect(env.ANTHROPIC_API_KEY).toBe("sk-test");
    expect(env).not.toHaveProperty("NAKHODA_TELEGRAM_BOT_TOKEN");
    expect(strippedEnvVars()).toEqual([...CHANNEL_ENV_VARS]);
  });
});
