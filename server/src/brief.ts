import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isGeneral, type Project } from './projects.js';

// What an agent is told about the project it works in, added to its system prompt. Claude Code
// already loads CLAUDE.md and the git status; this names the project as the control centre knows
// it, and for a repo with no CLAUDE.md gives it what does describe the repo: its AGENTS.md, or the
// start of its README, and what's at the top level.

const AGENTS_CHARS = 8000;
const README_CHARS = 4000;
const TOP_LEVEL = 40;

/** A file's text, cut to `max` characters, or null if it isn't there or can't be read. */
function readStart(file: string, max: number): string | null {
  try {
    const text = readFileSync(file, 'utf8').trim();
    if (!text) return null;
    return text.length > max ? `${text.slice(0, max)}\n… [cut: read the file for the rest]` : text;
  } catch {
    return null;
  }
}

function hasClaudeMd(dir: string): boolean {
  return ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md'].some((f) => existsSync(path.join(dir, f)));
}

function topLevel(dir: string): string | null {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (!entries.length) return null;
    const shown = entries.slice(0, TOP_LEVEL).join(', ');
    return entries.length > TOP_LEVEL ? `${shown}, and ${entries.length - TOP_LEVEL} more` : shown;
  } catch {
    return null;
  }
}

export function projectBrief(project: Project): string {
  if (isGeneral(project)) {
    return 'You are in the user\'s home folder, the control centre\'s "General" space for questions and for checking on this Mac, not a single code repo.';
  }
  const lines = [`You are working in the project "${project.name}" at ${project.path}.`];
  if (project.description.trim()) lines.push(`The user describes it as: ${project.description.trim()}`);
  if (hasClaudeMd(project.path)) return lines.join(' ');

  const agents = readStart(path.join(project.path, 'AGENTS.md'), AGENTS_CHARS);
  const readmeName = agents ? null : ['README.md', 'readme.md', 'Readme.md', 'README'].find((f) => existsSync(path.join(project.path, f)));
  const readme = readmeName ? readStart(path.join(project.path, readmeName), README_CHARS) : null;
  const files = topLevel(project.path);

  const parts = [lines.join(' '), 'It has no CLAUDE.md, so here is what describes it. Read further before relying on anything you are unsure of.'];
  if (agents) parts.push(`Its AGENTS.md (instructions for coding agents; follow them as you would a CLAUDE.md):\n<agents-md>\n${agents}\n</agents-md>`);
  else if (readme) parts.push(`The start of its ${readmeName}:\n<readme>\n${readme}\n</readme>`);
  if (files) parts.push(`At the top level: ${files}.`);
  return parts.join('\n\n');
}
