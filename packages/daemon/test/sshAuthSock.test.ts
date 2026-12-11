import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureGitSshAuthSock, gitSshAuthSockOverride } from "../src/git/sshAuthSock.js";
import { runGit } from "../src/git/gitExec.js";
import { buildAgentEnv, strippedEnvVars } from "../src/runtime/engines.js";

describe("NAKHODA_SSH_AUTH_SOCK", () => {
  let tmp: string;
  let server: net.Server | null = null;
  let logged: string[];

  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    // Short base dir: unix socket paths are limited to ~104 bytes on macOS.
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jd-sock-")));
    logged = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      logged.push(String(chunk));
      return true;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await configureGitSshAuthSock("");
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function listen(): Promise<string> {
    const sock = path.join(tmp, "agent.sock");
    server = net.createServer();
    await new Promise<void>((resolve) => server?.listen(sock, resolve));
    return sock;
  }

  const warned = (): string[] => logged.filter((line) => line.includes('"ssh_auth_sock_ignored"'));

  it("is unset by default", async () => {
    expect(await configureGitSshAuthSock(undefined)).toBeUndefined();
    expect(await configureGitSshAuthSock("   ")).toBeUndefined();
    expect(gitSshAuthSockOverride()).toBeUndefined();
    expect(warned()).toEqual([]);
  });

  it("reads the variable from the environment and accepts an existing unix socket", async () => {
    const sock = await listen();
    vi.stubEnv("NAKHODA_SSH_AUTH_SOCK", sock);
    expect(await configureGitSshAuthSock()).toBe(sock);
    expect(gitSshAuthSockOverride()).toBe(sock);
  });

  it("accepts a symlink to a socket", async () => {
    const sock = await listen();
    const link = path.join(tmp, "link.sock");
    await fs.symlink(sock, link);
    expect(await configureGitSshAuthSock(link)).toBe(link);
  });

  it.each([
    ["relative", () => "agent.sock", "not an absolute path"],
    ["missing", () => path.join(tmp, "missing.sock"), "does not exist"],
    ["a regular file", () => path.join(tmp, "plain"), "not a unix socket"],
    ["a directory", () => tmp, "not a unix socket"],
  ])("ignores %s paths with a structured warning", async (_kind, value, reason) => {
    await fs.writeFile(path.join(tmp, "plain"), "x");
    expect(await configureGitSshAuthSock(value())).toBeUndefined();
    expect(gitSshAuthSockOverride()).toBeUndefined();
    const [line] = warned();
    expect(JSON.parse(line)).toMatchObject({ level: "warn", component: "git", variable: "NAKHODA_SSH_AUTH_SOCK", reason });
  });

  it("an invalid value replaces an earlier valid one instead of keeping it", async () => {
    await configureGitSshAuthSock(await listen());
    await configureGitSshAuthSock(path.join(tmp, "missing.sock"));
    expect(gitSshAuthSockOverride()).toBeUndefined();
  });

  it("git commands run with SSH_AUTH_SOCK set to the override", async () => {
    vi.stubEnv("SSH_AUTH_SOCK", "/inherited/agent.sock");
    const printSock = ["-c", 'alias.sock=!printf %s "$SSH_AUTH_SOCK"', "sock"];
    expect(await runGit(printSock, { cwd: tmp })).toBe("/inherited/agent.sock");
    const sock = await listen();
    await configureGitSshAuthSock(sock);
    expect(await runGit(printSock, { cwd: tmp })).toBe(sock);
  });

  it("never leaks into agent environments", async () => {
    const sock = await listen();
    vi.stubEnv("SSH_AUTH_SOCK", "/inherited/agent.sock");
    vi.stubEnv("NAKHODA_SSH_AUTH_SOCK", sock);
    await configureGitSshAuthSock();
    const env = buildAgentEnv({ engine: "shell", workspaceId: "ws-1", socketPath: "/s", serverUrl: "http://x" });
    expect(env.SSH_AUTH_SOCK).toBe("/inherited/agent.sock");
    expect(env.NAKHODA_SSH_AUTH_SOCK).toBeUndefined();
    expect(strippedEnvVars()).toContain("NAKHODA_SSH_AUTH_SOCK");
    vi.stubEnv("NAKHODA_SSH_AUTH_SOCK", undefined);
    expect(strippedEnvVars()).not.toContain("NAKHODA_SSH_AUTH_SOCK");
  });
});
