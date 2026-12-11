import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[];

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("team API client", () => {
  it("adds a team member through /api/team", async () => {
    await api.addTeamMember({ name: "Lead", role: "lead", engine: "claude" });
    expect(calls[0]).toMatchObject({ method: "POST", body: { name: "Lead" } });
    expect(calls[0].url.endsWith("/api/team")).toBe(true);
  });

  it("reads and saves member memory with an encoded id", async () => {
    await api.getMemberMemory("member/1");
    await api.saveMemberMemory("member/1", "notes");
    expect(calls[0].url.endsWith("/api/team/member%2F1/memory")).toBe(true);
    expect(calls[1]).toMatchObject({ method: "POST", body: { content: "notes" } });
  });

  it("assigns, starts and reviews jobs by member id", async () => {
    await api.addJob({ title: "Fix", instructions: "Do it", memberId: "member-lead" });
    await api.startJob("job-1");
    await api.reviewJob("job-1", "send_back", "again");
    expect(calls[0].body).toMatchObject({ memberId: "member-lead" });
    expect(calls[1].url.endsWith("/api/jobs/job-1/start")).toBe(true);
    expect(calls[2].body).toEqual({ decision: "send_back", feedback: "again" });
  });
});
