// Skills: markdown playbooks (Agent Skills format: a folder with SKILL.md + YAML front matter).
// Only names and descriptions go in the system prompt; the agent reads a skill when it needs it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Skill {
  name: string;
  description: string;
  path: string;
  body: string;
}

function frontMatter(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, "");
  }
  return { meta, body: m[2] };
}

export function loadSkills(dirs: string[]): Skill[] {
  const byName = new Map<string, Skill>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      const file = statSync(p).isDirectory() ? join(p, "SKILL.md") : entry.endsWith(".md") ? p : null;
      if (!file || !existsSync(file)) continue;
      const { meta, body } = frontMatter(readFileSync(file, "utf8"));
      const name = meta.name ?? entry.replace(/\.md$/, "");
      // Later dirs override earlier ones, so a shop can replace a built-in skill.
      byName.set(name, { name, description: meta.description ?? body.split("\n").find((l) => l.trim()) ?? "", path: file, body: body.trim() });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
