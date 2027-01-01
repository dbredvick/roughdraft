import fs from "node:fs";
import path from "node:path";

// Codex drops every skill's description once a user has a lot of skills, so
// the name alone has to say when to use this one.
const SKILL_NAME = "plans-and-options-in-roughdraft";
// In the skill's frontmatter. A file without it was written by someone else.
const SKILL_SOURCE = "source: https://github.com/dbredvick/roughdraft";

/** Further down, a skill of the user's own may mention Roughdraft's. */
function isRoughdraftSkill(text: string): boolean {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  return frontmatter?.includes(SKILL_SOURCE) ?? false;
}

export interface InstalledSkill {
  agent: string;
  file: string;
  status: "installed" | "updated" | "unchanged" | "kept";
}

/**
 * Teaches Claude Code and Codex the planning loop with one skill file each.
 * Never touches CLAUDE.md or AGENTS.md: those belong to the user.
 */
export function installAgentSkills(options: {
  skillFile: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}): InstalledSkill[] {
  const skill = fs.readFileSync(options.skillFile, "utf8");
  const claudeDir =
    options.env.CLAUDE_CONFIG_DIR?.trim() ||
    path.join(options.homeDir, ".claude");

  return [
    { agent: "Claude Code", root: claudeDir },
    { agent: "Codex", root: path.join(options.homeDir, ".agents") },
  ].map(({ agent, root }) => {
    const file = path.join(root, "skills", SKILL_NAME, "SKILL.md");
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    // A link to a file that isn't there: writing would create it over there.
    if (
      existing === null &&
      fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      return { agent, file, status: "kept" };
    }
    if (existing === skill) return { agent, file, status: "unchanged" };
    if (existing !== null && !isRoughdraftSkill(existing)) {
      return { agent, file, status: "kept" };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, skill);
    return { agent, file, status: existing === null ? "installed" : "updated" };
  });
}
