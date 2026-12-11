import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TEMPLATE_LIMITS,
  TemplateNotFoundError,
  TemplateStore,
  parseFrontmatter,
  parseTemplate,
  serializeTemplate,
  validateTemplate,
} from "../src/templates.js";
import { ValidationError } from "../src/runtime/engines.js";

const SAMPLE = `---
name: "Security Reviewer"
description: Reviews auth and input handling
engine: claude:work
skills: [code-review, "security-review", plugin:audit]
personality: { directness: 5, humor: 1 }
---

Check every external input.
`;

describe("frontmatter parsing", () => {
  it("parses scalars, flow lists and flow maps", () => {
    const t = parseTemplate("sec", SAMPLE, 1);
    expect(t).toEqual({
      slug: "sec",
      name: "Security Reviewer",
      description: "Reviews auth and input handling",
      engine: "claude:work",
      skills: ["code-review", "security-review", "plugin:audit"],
      personality: { directness: 5, humor: 1 },
      body: "Check every external input.",
      updatedAt: 1,
    });
  });

  it("parses block lists, single quotes, CRLF, a BOM and comments", () => {
    const text = "﻿---\r\nname: 'It''s me'\r\n# a comment\r\nskills:\r\n  - one\r\n  - \"two\"\r\n---\r\nBody\r\n";
    const t = parseTemplate("me", text);
    expect(t.name).toBe("It's me");
    expect(t.skills).toEqual(["one", "two"]);
    expect(t.engine).toBe("claude");
    expect(t.body).toBe("Body");
  });

  it("round-trips through serializeTemplate", () => {
    const original = parseTemplate("sec", SAMPLE, 5);
    expect(parseTemplate("sec", serializeTemplate(original), 5)).toEqual(original);
    const tricky = validateTemplate("x", { name: 'Quote " and: colon, [brackets]', body: "b" }, 7);
    expect(parseTemplate("x", serializeTemplate(tricky), 7)).toEqual(tricky);
  });

  it.each([
    ["no frontmatter", "name: x\n"],
    ["unclosed block", "---\nname: x\n"],
    ["missing name", "---\ndescription: d\n---\n"],
    ["unknown key", "---\nname: x\nmodel: opus\n---\n"],
    ["duplicate key", "---\nname: x\nname: y\n---\n"],
    ["bad line", "---\nname x\n---\n"],
    ["orphan list item", "---\n  - a\nname: x\n---\n"],
    ["bad engine", "---\nname: x\nengine: hermes\n---\n"],
    ["bad skill", "---\nname: x\nskills: [../etc]\n---\n"],
    ["bad personality key", "---\nname: x\npersonality: { charm: 3 }\n---\n"],
    ["personality out of range", "---\nname: x\npersonality: { humor: 9 }\n---\n"],
    ["unterminated list", "---\nname: x\nskills: [a, b\n---\n"],
    ["malformed double quote", '---\nname: "x\n---\n'],
  ])("rejects %s", (_label, text) => {
    expect(() => parseTemplate("t", text)).toThrow(ValidationError);
  });

  it("enforces size limits", () => {
    const bigBody = "x".repeat(TEMPLATE_LIMITS.bodyBytes + 1);
    expect(() => validateTemplate("t", { name: "n", body: bigBody })).toThrow(/body exceeds/);
    expect(() => parseTemplate("t", `---\nname: n\n---\n${"y".repeat(TEMPLATE_LIMITS.fileBytes)}`)).toThrow(
      /file exceeds/
    );
    expect(() => validateTemplate("t", { name: "n".repeat(81) })).toThrow(/name/);
    expect(() =>
      validateTemplate("t", { name: "n", skills: Array.from({ length: 33 }, (_, i) => `s${i}`) })
    ).toThrow(/at most/);
  });

  it("rejects unsafe slugs", () => {
    for (const slug of ["", "../x", "A", "-x", "a/b", "x".repeat(49)]) {
      expect(() => validateTemplate(slug, { name: "n" })).toThrow(ValidationError);
    }
  });

  it("keeps the body verbatim after the closing marker", () => {
    expect(parseFrontmatter("---\nname: n\n---\n\n## H\n\n- item\n").body).toBe("## H\n\n- item");
  });
});

describe("TemplateStore", () => {
  let dir: string;
  let store: TemplateStore;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-tpl-"));
    store = new TemplateStore(path.join(dir, "templates"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("seeds defaults once into an empty directory", async () => {
    const slugs = (await store.list()).map((t) => t.slug);
    expect(slugs).toEqual(["implementer", "researcher", "reviewer"]);
    for (const slug of slugs) await store.remove(slug);
    // A fresh store over the same directory must not bring the defaults back.
    expect(await new TemplateStore(store.dir).list()).toEqual([]);
  });

  it("does not seed a directory that already has content", async () => {
    await fs.mkdir(store.dir, { recursive: true });
    await fs.writeFile(path.join(store.dir, "mine.md"), "---\nname: Mine\n---\nbody\n");
    expect((await store.list()).map((t) => t.slug)).toEqual(["mine"]);
  });

  it("creates, updates and deletes templates", async () => {
    const created = await store.save("ops", { name: "Ops", engine: "agy", skills: ["k8s"], body: "Run ops" }, { create: true });
    expect(created).toMatchObject({ slug: "ops", engine: "agy", skills: ["k8s"] });
    await expect(store.save("ops", { name: "Ops" }, { create: true })).rejects.toThrow(/already exists/);

    await store.save("ops", { name: "Ops 2", body: "New" }, { create: false });
    expect(await store.get("ops")).toMatchObject({ name: "Ops 2", body: "New", engine: "claude" });

    await store.remove("ops");
    expect(await store.get("ops")).toBeNull();
    await expect(store.remove("ops")).rejects.toThrow(TemplateNotFoundError);
    await expect(store.save("ghost", { name: "G" }, { create: false })).rejects.toThrow(TemplateNotFoundError);
    await expect(store.require("ghost")).rejects.toThrow(TemplateNotFoundError);
  });

  it("skips malformed files in list but reports them from get", async () => {
    await store.list();
    await fs.writeFile(path.join(store.dir, "broken.md"), "no frontmatter");
    await fs.writeFile(path.join(store.dir, "Bad Name.md"), "---\nname: x\n---\n");
    expect((await store.list()).map((t) => t.slug)).not.toContain("broken");
    await expect(store.get("broken")).rejects.toThrow(ValidationError);
  });
});
