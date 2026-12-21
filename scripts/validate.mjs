// Checks the repository, manifests, canonical skills, generated plugin mirrors, schema, and AGENTS.md rules.
// Run with: node scripts/validate.mjs
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

let errors = 0;
const fail = (m) => { console.error('FAIL  ' + m); errors++; };
const pass = (m) => console.log('ok    ' + m);

function readJson(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    pass(path + ' is valid json');
    return data;
  } catch (e) {
    fail(path + ': ' + e.message);
    return null;
  }
}

// 1. Plugin & marketplace manifests
const market = readJson('.claude-plugin/marketplace.json');
const plugin = readJson('plugins/loopkit/.claude-plugin/plugin.json');

if (plugin && !plugin.name) fail('plugin.json has no name');
if (market && plugin) {
  const entry = (market.plugins || []).find((p) => p.name === 'loopkit');
  if (!entry) fail('marketplace.json has no loopkit entry');
  else if (entry.version !== plugin.version) fail(`version mismatch: marketplace ${entry.version} vs plugin ${plugin.version}`);
  else pass('versions match at ' + plugin.version);
}

// 2. JSON Schema validity & baseline shape checks
const schema = readJson('loop.config.schema.json');
if (schema) {
  let schemaErrors = 0;
  const schemaFail = (m) => { fail(m); schemaErrors++; };

  const autonomyEnum = schema?.properties?.autonomy?.enum || [];
  for (const mode of ['full', 'hybrid', 'review']) {
    if (!autonomyEnum.includes(mode)) schemaFail(`schema missing autonomy mode "${mode}"`);
  }
  const harnessEnum = schema?.$defs?.runner?.properties?.harness?.enum || [];
  for (const h of ['subagent', 'claude', 'codex', 'gemini', 'grok', 'qwen', 'custom']) {
    if (!harnessEnum.includes(h)) schemaFail(`schema missing runner harness "${h}"`);
  }

  const topRules = Array.isArray(schema.allOf) ? schema.allOf : [];
  const uiRule = topRules.find(
    (r) => r?.if?.properties?.ui?.const === true && Array.isArray(r?.if?.required) && r.if.required.includes('ui')
  );
  if (
    !uiRule ||
    !Array.isArray(uiRule?.then?.required) ||
    !uiRule.then.required.includes('run') ||
    !uiRule.then.required.includes('url') ||
    !(uiRule?.then?.properties?.run?.minLength >= 1) ||
    !(uiRule?.then?.properties?.url?.minLength >= 1)
  ) {
    schemaFail('schema missing conditional rule requiring non-empty run and url when ui is true');
  }

  const runnerRules = Array.isArray(schema?.$defs?.runner?.allOf) ? schema.$defs.runner.allOf : [];
  const customRule = runnerRules.find(
    (r) =>
      r?.if?.properties?.harness?.const === 'custom' &&
      Array.isArray(r?.if?.required) &&
      r.if.required.includes('harness')
  );
  if (
    !customRule ||
    !Array.isArray(customRule?.then?.required) ||
    !customRule.then.required.includes('command') ||
    !(customRule?.then?.properties?.command?.minLength >= 1)
  ) {
    schemaFail('schema missing conditional rule requiring non-empty command when runner harness is "custom"');
  }

  if (!schemaErrors) pass('schema defines autonomy modes, multi-vendor harnesses, and conditional rules');
}

// 3. Canonical skills in .agents/skills/
for (const name of ['loop-init', 'build-loop']) {
  const skillPath = `.agents/skills/${name}/SKILL.md`;
  if (!existsSync(skillPath)) { fail('missing ' + skillPath); continue; }
  const raw = readFileSync(skillPath, 'utf8');
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) { fail(skillPath + ' has no YAML frontmatter'); continue; }
  const frontmatter = fm[1];
  const metaMatch = frontmatter.match(/^metadata:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))+)/m);
  const versionMatch = metaMatch ? metaMatch[1].match(/^[ \t]+version:[ \t]*"([^"]+)"[ \t]*$/m) : null;
  if (!new RegExp(`^name:\\s*${name}\\s*$`, 'm').test(frontmatter)) {
    fail(skillPath + ' frontmatter name mismatch');
  } else if (!/^description:\s*.+$/m.test(frontmatter)) {
    fail(skillPath + ' frontmatter missing description');
  } else if (plugin?.version && (!versionMatch || versionMatch[1] !== plugin.version)) {
    fail(
      `${skillPath} metadata.version mismatch: found ${versionMatch ? `"${versionMatch[1]}"` : 'none'}, expected "${plugin.version}"`
    );
  } else {
    pass(`${skillPath} has valid SKILL.md frontmatter (version ${versionMatch ? versionMatch[1] : 'unchecked'})`);
  }
}

// 4. Plugin command mirrors match canonical skills
try {
  execFileSync(process.execPath, ['scripts/sync-plugin.mjs', '--check'], { stdio: 'inherit' });
} catch {
  fail('plugin command mirrors are out of sync');
}

// 5. AGENTS.md & CLAUDE.md pointer integrity (agent-hybridization v2)
if (!existsSync('AGENTS.md')) {
  fail('missing AGENTS.md');
} else {
  const agents = readFileSync('AGENTS.md', 'utf8');
  const bytes = Buffer.byteLength(agents, 'utf8');
  if (!agents.includes('<!-- agent-hybridization: v2 -->')) fail('AGENTS.md missing v2 hybridization marker');
  else pass('AGENTS.md has v2 hybridization marker');
  if (bytes > 24576) fail(`AGENTS.md exceeds 24 KB budget (${bytes} bytes)`);
  else pass(`AGENTS.md within 24 KB budget (${bytes} bytes)`);
}

if (!existsSync('CLAUDE.md')) {
  fail('missing CLAUDE.md stub');
} else {
  const claude = readFileSync('CLAUDE.md', 'utf8').trimStart();
  if (!claude.startsWith('@AGENTS.md')) fail('CLAUDE.md is not an @AGENTS.md stub');
  else pass('CLAUDE.md is a valid @AGENTS.md stub');
}

// 6. Required scripts & docs exist
for (const p of ['scripts/loop-gate.mjs', 'docs/adapters.md']) {
  if (!existsSync(p)) fail('missing ' + p);
  else pass(p + ' exists');
}

console.log(errors ? `\n${errors} problem(s)` : '\nall checks passed');
process.exit(errors ? 1 : 0);
