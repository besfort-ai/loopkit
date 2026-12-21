// Generates plugins/loopkit/commands/*.md mirrors from canonical .agents/skills/*/SKILL.md.
// Run: node scripts/sync-plugin.mjs [--check]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const SKILLS = ['loop-init', 'build-loop'];
const checkOnly = process.argv.includes('--check');

function parseSkill(raw, skillName) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) throw new Error(`${skillName}: missing YAML frontmatter`);
  const descMatch = match[1].match(/^description:\s*(.+)$/m);
  if (!descMatch) throw new Error(`${skillName}: frontmatter missing description`);
  const description = descMatch[1].trim();
  const body = match[2].trimStart().replace(/\r\n/g, '\n');
  return [
    '---',
    `description: ${description}`,
    '---',
    '',
    `<!-- Generated from .agents/skills/${skillName}/SKILL.md by scripts/sync-plugin.mjs. Do not edit directly. -->`,
    '',
    body,
  ].join('\n');
}

let drift = 0;
for (const name of SKILLS) {
  const src = `.agents/skills/${name}/SKILL.md`;
  const dst = `plugins/loopkit/commands/${name}.md`;
  if (!existsSync(src)) {
    console.error(`FAIL  missing canonical skill ${src}`);
    drift++;
    continue;
  }
  const expected = parseSkill(readFileSync(src, 'utf8'), name);
  if (checkOnly) {
    const actual = existsSync(dst) ? readFileSync(dst, 'utf8').replace(/\r\n/g, '\n') : null;
    if (actual !== expected) {
      console.error(`FAIL  ${dst} is out of sync with ${src} (run: node scripts/sync-plugin.mjs)`);
      drift++;
    } else {
      console.log(`ok    ${dst} matches ${src}`);
    }
  } else {
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, expected, 'utf8');
    console.log(`wrote ${dst} from ${src}`);
  }
}

if (drift) process.exit(1);
