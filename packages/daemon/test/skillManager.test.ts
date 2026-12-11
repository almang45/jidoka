import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

const {
  SkillManager,
  SkillNotFoundError,
  SkillshareCommandError,
  SkillshareUnavailableError,
  createRunner,
  parseCheck,
  parseSkillName,
  parseSkillSource,
  readOutcome,
  skillshareEnv,
} = await import("../src/ops/skillManager.js");
const { ValidationError } = await import("../src/runtime/engines.js");
const { startServer } = await import("../src/server.js");

type Runner = import("../src/ops/skillManager.js").SkillshareRunner;
type RunResult = import("../src/ops/skillManager.js").RunResult;

const ok = (json: unknown): RunResult => ({ code: 0, stdout: JSON.stringify(json), stderr: "" });
const SYNC_OK = ok({ targets: 2, linked: 6, pruned: 1 });

async function writeSkill(root: string, folder: string, name = folder): Promise<void> {
  await fs.mkdir(path.join(root, folder), { recursive: true });
  await fs.writeFile(path.join(root, folder, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\nbody\n`);
}

/** Runner that answers per skillshare subcommand and records every call. */
function fakeRunner(answers: Partial<Record<string, RunResult>>) {
  const calls: string[][] = [];
  const run: Runner = async (_bin, args) => {
    calls.push(args);
    const answer = answers[args[0]];
    if (!answer) throw new Error(`unexpected skillshare ${args[0]}`);
    return answer;
  };
  return { run, calls };
}

describe("skillshare input parsing", () => {
  it("accepts repo, URL and path sources and rejects flag-like or control input", () => {
    expect(parseSkillSource("  anthropics/skills/skills/pdf ")).toBe("anthropics/skills/skills/pdf");
    expect(parseSkillSource("git@github.com:me/skills.git")).toBe("git@github.com:me/skills.git");
    expect(parseSkillSource("~/My Skills/one")).toBe("~/My Skills/one");
    for (const bad of [42, "", " ", "--force", "-y", "a\nb", "x".repeat(513)]) {
      expect(() => parseSkillSource(bad)).toThrow(ValidationError);
    }
  });

  it("accepts folder names only, no globs, paths or flags", () => {
    expect(parseSkillName("pdf-tools_v2.1")).toBe("pdf-tools_v2.1");
    expect(parseSkillName("_team-repo")).toBe("_team-repo");
    for (const bad of [undefined, "", "-all", "core-*", "a/b", "../x", ".hidden", "a b"]) {
      expect(() => parseSkillName(bad)).toThrow(ValidationError);
    }
  });
});

describe("skillshare process", () => {
  it("disables git and ssh prompts, keeping an explicit ssh command and the agent override", () => {
    const env = skillshareEnv({ PATH: "/bin" }, "/run/agent.sock");
    expect(env).toMatchObject({
      PATH: "/bin",
      NO_COLOR: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
      SSH_AUTH_SOCK: "/run/agent.sock",
    });
    expect(skillshareEnv({ GIT_SSH_COMMAND: "ssh -i key", SSH_AUTH_SOCK: "/a" }, undefined)).toMatchObject({
      GIT_SSH_COMMAND: "ssh -i key",
      SSH_AUTH_SOCK: "/a",
    });
  });

  it("kills a hung run and everything it started, then reports the timeout", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-skillshare-hang-"));
    try {
      const bin = path.join(dir, "skillshare");
      const marker = path.join(dir, "child-alive");
      // The grandchild would touch the marker after the kill if the process group survived.
      await fs.writeFile(bin, `#!/bin/sh\n(sleep 1; touch "${marker}") &\nsleep 30\n`, { mode: 0o755 });
      const started = Date.now();
      expect(await createRunner(200)(bin, ["sync"])).toEqual({ code: null, stdout: "", stderr: "" });
      expect(Date.now() - started).toBeLessThan(5000);
      await new Promise((r) => setTimeout(r, 1200));
      await expect(fs.stat(marker)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects when the binary cannot start", async () => {
    await expect(createRunner()("/nonexistent/skillshare", ["sync"])).rejects.toThrow(/ENOENT/);
  });
});

describe("readOutcome", () => {
  it("returns the JSON body of a clean run", () => {
    expect(readOutcome("sync", ok({ targets: 1 }))).toEqual({ targets: 1 });
  });

  it("explains failures with skillshare's own reason, stderr, or the exit code", () => {
    expect(() =>
      readOutcome("uninstall", { code: 1, stdout: JSON.stringify({ error: "no valid skills", failed: ["x: not found"] }), stderr: "" })
    ).toThrow("skillshare uninstall failed: no valid skills; x: not found");
    expect(() => readOutcome("sync", { code: 2, stdout: "", stderr: "\u001b[31mconfig missing\u001b[0m\n" })).toThrow(
      "skillshare sync exited with code 2: config missing"
    );
    expect(() => readOutcome("install", { code: null, stdout: "", stderr: "" })).toThrow("skillshare install was stopped (timeout)");
    expect(() => readOutcome("install", { code: 0, stdout: "[]", stderr: "" })).toThrow(SkillshareCommandError);
    const long = readOutcome.bind(null, "sync", { code: 1, stdout: "", stderr: "e".repeat(1000) });
    expect(long).toThrow(/…e{400}$/);
  });
});

describe("parseCheck", () => {
  it("keeps named rows from tracked repos and skills", () => {
    expect(
      parseCheck({
        tracked_repos: [{ name: "_team", status: "behind" }],
        skills: [{ name: "pdf", status: "update_available" }, { name: "x", status: "modified", message: "local changes" }, { status: "?" }, null],
      })
    ).toEqual([
      { name: "_team", status: "behind" },
      { name: "pdf", status: "update_available" },
      { name: "x", status: "modified", message: "local changes" },
    ]);
    expect(parseCheck({})).toEqual([]);
  });
});

describe("SkillManager", () => {
  let home: string;
  let dataDir: string;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-skills-home-"));
    dataDir = path.join(home, "data");
  });

  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });

  const manager = (run: Runner, bin: string | null = "/opt/skillshare") => new SkillManager(dataDir, run, async () => bin, home);

  it("reports whether skillshare is installed", async () => {
    expect(await manager(vi.fn()).state()).toEqual({ skillshare: true, nakhodaSkillsDir: path.join(dataDir, "skills") });
    expect(await manager(vi.fn(), null).state()).toMatchObject({ skillshare: false, error: expect.stringContaining("not installed") });
  });

  it("installs, then syncs every target", async () => {
    const { run, calls } = fakeRunner({ install: ok({ skills: [{ name: "pdf" }, "xlsx"], skipped: ["docx"] }), sync: SYNC_OK });
    expect(await manager(run).install("anthropics/skills")).toEqual({
      action: "install",
      message: "Installed pdf, xlsx; skipped docx",
      synced: true,
    });
    expect(calls).toEqual([
      ["install", "anthropics/skills", "-g", "--json"],
      ["sync", "-g", "--json"],
    ]);
  });

  it("reports a change whose sync failed without hiding the change", async () => {
    const { run } = fakeRunner({ install: ok({ skills: [] }), sync: { code: 1, stdout: "", stderr: "target missing" } });
    expect(await manager(run).install("me/skills")).toEqual({
      action: "install",
      message: "Nothing new installed; skillshare sync exited with code 1: target missing",
      synced: false,
    });
  });

  it("updates one skill or all of them", async () => {
    const { run, calls } = fakeRunner({ update: ok({ updated: 1, skipped: 2, security_failed: 1 }), sync: SYNC_OK });
    expect((await manager(run).update("pdf")).message).toBe("Updated 1 skill, skipped 2, 1 blocked by the security audit");
    expect((await manager(run).update(undefined)).message).toBe("Updated 1 skill, skipped 2, 1 blocked by the security audit");
    expect(calls.filter((c) => c[0] === "update")).toEqual([
      ["update", "pdf", "-g", "--json"],
      ["update", "--all", "-g", "--json"],
    ]);
    const { run: quiet } = fakeRunner({ update: ok({ updated: 2 }), sync: SYNC_OK });
    expect((await manager(quiet).update("")).message).toBe("Updated 2 skills, skipped 0");
  });

  it("syncs and checks on request", async () => {
    const { run } = fakeRunner({ sync: SYNC_OK, check: ok({ skills: [{ name: "pdf", status: "up_to_date" }] }) });
    const skills = manager(run);
    expect(await skills.sync()).toEqual({ action: "sync", message: "Synced to 2 targets (6 linked, 1 pruned)", synced: true });
    expect(await skills.check()).toEqual([{ name: "pdf", status: "up_to_date" }]);
  });

  it("runs one skillshare command at a time, even after a failure", async () => {
    let active = 0;
    let peak = 0;
    const run: Runner = async (_bin, args) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return args[0] === "check" ? { code: 1, stdout: "", stderr: "offline" } : SYNC_OK;
    };
    const skills = manager(run);
    const results = await Promise.allSettled([skills.check(), skills.sync(), skills.sync()]);
    expect(peak).toBe(1);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  });

  it("is unavailable without skillshare, or when it cannot start", async () => {
    await expect(manager(vi.fn(), null).sync()).rejects.toBeInstanceOf(SkillshareUnavailableError);
    const broken = manager(async () => {
      throw new Error("EACCES");
    });
    await expect(broken.sync()).rejects.toThrow("skillshare sync could not start: EACCES");
  });

  it("removes a skillshare skill by its folder, and a Nakhoda skill by deleting it", async () => {
    await writeSkill(path.join(home, ".config", "skillshare", "skills"), "pdf-folder", "pdf");
    await writeSkill(path.join(dataDir, "skills"), "mine");
    const { run, calls } = fakeRunner({ uninstall: ok({ removed: ["pdf-folder"] }), sync: SYNC_OK });
    const skills = manager(run);

    expect(await skills.remove("pdf")).toEqual({
      action: "uninstall",
      message: "Removed pdf-folder (kept in skillshare's trash for 7 days)",
      synced: true,
    });
    expect(calls[0]).toEqual(["uninstall", "pdf-folder", "-g", "--json"]);

    expect(await skills.remove("mine")).toEqual({ action: "remove", message: `Deleted ${path.join(dataDir, "skills", "mine")}`, synced: false });
    await expect(fs.stat(path.join(dataDir, "skills", "mine"))).rejects.toThrow();
  });

  it("leaves skills owned by other tools alone", async () => {
    await writeSkill(path.join(home, ".agents", "skills"), "ask");
    await writeSkill(path.join(home, ".gemini", "config", "skills"), "gem");
    const skills = manager(vi.fn());
    await expect(skills.remove("ask")).rejects.toThrow("comes from ~/.agents/skills");
    await expect(skills.remove("gem")).rejects.toThrow("comes from ~/.gemini/config/skills");
    await expect(skills.remove("ghost")).rejects.toBeInstanceOf(SkillNotFoundError);
    await expect(skills.remove(7)).rejects.toBeInstanceOf(ValidationError);
    expect(await fs.readFile(path.join(home, ".agents", "skills", "ask", "SKILL.md"), "utf8")).toContain("ask");
  });

  it("runs the real binary with stdin closed and reads its JSON", async () => {
    const bin = path.join(home, "skillshare");
    await fs.writeFile(bin, `#!/bin/sh\nread -r line && exit 9\necho '{"targets":1,"linked":2,"pruned":0}'\n`, { mode: 0o755 });
    const skills = new SkillManager(dataDir, undefined, async () => bin, home);
    expect(await skills.sync()).toMatchObject({ message: "Synced to 1 target (2 linked, 0 pruned)" });
  });
});

describe("skills API", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  let baseUrl: string;

  const post = (pathname: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${pathname}`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.harness.store.getToken()}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-skills-api-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("routes each action to the skill manager", async () => {
    const { run, calls } = fakeRunner({
      install: ok({ skills: ["pdf"] }),
      update: ok({ updated: 0 }),
      sync: SYNC_OK,
      check: ok({ skills: [{ name: "pdf", status: "up_to_date" }] }),
    });
    server.harness.skills = new SkillManager(dir, run, async () => "/opt/skillshare", dir);

    const state = await fetch(`${baseUrl}/api/skills/manager`, { headers: { authorization: `Bearer ${server.harness.store.getToken()}` } });
    expect(await state.json()).toMatchObject({ skillshare: true });
    expect(await (await post("/api/skills/install", { source: "me/pdf" })).json()).toMatchObject({ action: "install", synced: true });
    expect(await (await post("/api/skills/update", { name: "pdf" })).json()).toMatchObject({ action: "update" });
    expect(await (await post("/api/skills/sync")).json()).toMatchObject({ action: "sync" });
    expect(await (await post("/api/skills/check")).json()).toEqual([{ name: "pdf", status: "up_to_date" }]);
    expect(calls.map((c) => c[0])).toEqual(["install", "sync", "update", "sync", "sync", "check"]);
  });

  it("maps failures to status codes", async () => {
    server.harness.skills = new SkillManager(
      dir,
      async () => ({ code: 1, stdout: JSON.stringify({ error: "source path does not exist" }), stderr: "" }),
      async () => "/opt/skillshare",
      dir
    );
    const failed = await post("/api/skills/install", { source: "~/nope" });
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({ code: "skillshare_failed", error: expect.stringContaining("source path does not exist") });
    expect((await post("/api/skills/install", { source: "--force" })).status).toBe(400);
    expect((await post("/api/skills/remove", { name: "ghost" })).status).toBe(404);

    server.harness.skills = new SkillManager(dir, vi.fn(), async () => null, dir);
    const missing = await post("/api/skills/sync");
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ code: "skillshare_unavailable" });
  });
});
