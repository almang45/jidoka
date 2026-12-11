import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { SkillEntry } from "@nakhoda/shared";

interface SkillRoot {
  dir: string;
  source: SkillEntry["source"];
}

function extractFrontmatter(content: string): { name?: string; description?: string } {
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const yaml = m[1];
  const name = yaml.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  let desc = yaml
    .match(/^description:\s*(.+)$/m)?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, "");
  if (desc === "|" || desc === ">" || desc === "|-" || desc === ">-") {
    const blockMatch = yaml.match(/^description:\s*[|>]-?\n((?:[ \t]+.+\n?)+)/m);
    if (blockMatch) {
      desc = blockMatch[1]
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" ");
    } else {
      desc = undefined;
    }
  }
  return { name, description: desc };
}

export async function discoverSkills(nakhodaDataDir: string, home: string = os.homedir()): Promise<SkillEntry[]> {
  const roots: SkillRoot[] = [
    { dir: path.join(home, ".config", "skillshare", "skills"), source: "skillshare" },
    { dir: path.join(home, ".agents", "skills"), source: "agents" },
    { dir: path.join(home, ".gemini", "config", "skills"), source: "gemini" },
    { dir: path.join(nakhodaDataDir, "skills"), source: "nakhoda" },
  ];

  const seen = new Set<string>();
  const results: SkillEntry[] = [];

  for (const root of roots) {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(root.dir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      const skillFile = path.join(root.dir, entry, "SKILL.md");
      try {
        const content = await fs.readFile(skillFile, "utf8");
        const meta = extractFrontmatter(content);
        const name = meta.name || entry;
        if (seen.has(name)) continue;
        seen.add(name);
        results.push({
          name,
          description: meta.description || "Skill instructions",
          path: skillFile,
          source: root.source,
        });
      } catch {
        // not a skill folder
      }
    }
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}
