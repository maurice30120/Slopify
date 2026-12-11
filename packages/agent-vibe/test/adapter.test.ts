import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { SubprocessResult, TaskAgentContext, TaskEffort } from '@slopify/execution';
import { createVibeTaskAdapter } from '../src/index.js';

const ASSISTANT = (text: string) => JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }], outcome: { type: 'committed' } });
const NOTICE = (text: string) => JSON.stringify({ type: 'notice', level: 'info', message: text, detail: { kind: 'hook_run_started' } });
/** Une entrée `agent_result` du flux : la preuve de repli qu'un axe a réellement tourné. */
const AGENT_RESULT = (axis: string) => JSON.stringify({ type: 'agent_result', agent_path: `/root/${axis}`,
  child_session_id: `${axis}-child`, outcome: 'completed', message: null, output: `${axis} review` });
const APPROVED = `${AGENT_RESULT('standards')}\n${AGENT_RESULT('spec')}\n${ASSISTANT('approved\nSLOPIFY_RESULT={"status":"succeeded"}')}\n`;

interface FakeVibe {
  /** Flux brut du `--output streaming` de la phase implémenteur. */
  stream?: string;
  /** Code de sortie du processus headless. */
  exitCode?: number;
  /** Ressource que la sonde refuse. */
  unavailable?: 'binary' | 'skills' | 'readonly' | 'config';
  /** Identité de session écrite dans l'export implémenteur, au lieu de celle générée. */
  exportedSessionId?: string;
  /** L'export de la phase implémenteur n'est pas écrit du tout. */
  noExport?: boolean;
  /** Flux brut du revieweur. */
  reviewStream?: string;
  /** Axes nommés par l'export du revieweur. */
  reviewAxes?: readonly string[];
  /** L'export du revieweur n'est pas écrit du tout. */
  reviewNoExport?: boolean;
  /** Identité observée du revieweur. */
  reviewSessionId?: string;
  /** Le diff publié pour les revieweurs. */
  patch?: string;
  /** Effort déclaré par la tâche, que l'adaptateur traduit en niveau de raisonnement. */
  effort?: TaskEffort;
}

/** Faux `sbx` minimal : la sonde, la copie entrante, les deux phases headless et la copie sortante. */
async function fixture(t: { after(fn: () => Promise<void>): void }, options: FakeVibe = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-vibe-adapter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resultDirectory = path.join(root, 'attempt');
  const skillsStore = path.join(root, 'skills');
  const containerContextPath = path.join(resultDirectory, 'context');
  await mkdir(path.join(containerContextPath), { recursive: true });
  await mkdir(skillsStore, { recursive: true });
  await writeFile(path.join(containerContextPath, 'harness.txt'), 'Shared harness. End with SLOPIFY_RESULT={"status":"succeeded"}.');
  const prompt = 'Original approved ticket';
  const commands: string[][] = [];
  /** Chemins conteneur matérialisés par la copie entrante, et leur origine hôte. */
  const containerPaths = new Map<string, string>();
  /** Invocations headless observées, dans l'ordre. */
  const invocations: string[][] = [];
  /** Identités de session observées pour chaque revieweur. */
  const reviewSessions: string[] = [];
  const probe = (): SubprocessResult => {
    switch (options.unavailable) {
      case 'binary': return { exitCode: 127, stdout: '', stderr: 'vibe: command not found' };
      case 'skills': return { exitCode: 1, stdout: '', stderr: 'vibe: cannot read implement/SKILL.md' };
      case 'readonly': return { exitCode: 1, stdout: '', stderr: 'Official skills are writable' };
      case 'config': return { exitCode: 1, stdout: '', stderr: 'vibe: the prepared role prompt is unreadable' };
      default: return { exitCode: 0, stdout: 'vibe 3.2.3\n', stderr: '' };
    }
  };
  const command = async (a: string[]): Promise<SubprocessResult> => {
    commands.push(a);
    const ok = (stdout = ''): SubprocessResult => ({ exitCode: 0, stdout, stderr: '' });
    if (a[0] === 'kit') return ok('{}');
    if (a[0] === 'cp') {
      if (a[1].includes(':')) {
        const host = containerPaths.get(a[1].slice(a[1].indexOf(':') + 1));
        assert.ok(host, `the adapter copies out a directory it materialised: ${a[1]}`);
        await cp(host, a[2], { recursive: true });
        return ok();
      }
      containerPaths.set(a[2].slice(a[2].indexOf(':') + 1), a[1]);
      return ok();
    }
    if (a[0] === 'exec') {
      if (a.includes('mkdir')) {
        for (const directory of a.slice(a.indexOf('mkdir') + 2)) {
          const host = path.join(root, 'container', path.basename(directory));
          containerPaths.set(directory, host);
          await mkdir(host, { recursive: true });
        }
        return ok();
      }
      if (a.some(value => value.includes('vibe --version'))) return probe();
      const git = a.indexOf('git');
      if (git >= 0) return ok(options.patch ?? 'diff --git a/implemented.ts b/implemented.ts\n+export const implemented = true;\n');
      if (a.includes('vibe')) {
        invocations.push(a);
        // La chaîne implémenteur démarre sous une identité générée puis la reprend ; le revieweur
        // n'en reçoit aucune et ouvre donc une session neuve à chaque cycle.
        const resuming = a.includes('--resume');
        const reviewing = !resuming && !a.includes('--session-id');
        const sessionId = reviewing ? (options.reviewSessionId ?? randomUUID())
          : resuming ? a[a.indexOf('--resume') + 1] : a[a.indexOf('--session-id') + 1];
        if (reviewing) reviewSessions.push(sessionId);
        const output = containerPaths.get(a[a.indexOf('--output-dir') + 1])!;
        if (!(reviewing ? options.reviewNoExport : options.noExport)) {
          const axes = options.reviewAxes ?? ['standards', 'spec'];
          await writeFile(path.join(output, 'export.json'), JSON.stringify({ schema_version: 1, outcome: 'finished',
            session_id: reviewing ? sessionId : (options.exportedSessionId ?? sessionId), exit_code: 0,
            ...(reviewing ? { subagents: axes.map(axis => ({ session_id: `${axis}-child`, parent_session_id: sessionId,
              root_session_id: sessionId, agent_name: axis, agent_type: 'subagent', status: 'idle', journal_dir: null })) } : {}) }));
          await mkdir(path.join(output, 'session'), { recursive: true });
          await writeFile(path.join(output, 'session', 'meta.json'), '{"session_id":"x"}');
        }
        const stream = reviewing ? (options.reviewStream ?? APPROVED)
          : (options.stream ?? `${ASSISTANT('vibe report\nSLOPIFY_RESULT={"status":"succeeded"}')}\n`);
        return { exitCode: options.exitCode ?? 0, stdout: stream, stderr: options.exitCode ? 'vibe: the run stopped\n' : '' };
      }
      return ok();
    }
    throw new Error(`Unhandled sbx ${a.join(' ')}`);
  };
  const context: TaskAgentContext = {
    runId: 'run', taskId: 'vibe-work', attemptId: 'attempt', agent: 'vibe',
    ...(options.effort ? { effort: options.effort } : {}),
    workspacePath: path.join(root, 'workspace'), specFile: path.join(root, 'spec.md'), prompt,
    taskBaseCommit: 'base', runBaseCommit: 'base', resultDirectory,
    sandboxName: 'slopify-sandbox', containerWorkspacePath: path.join(root, 'workspace'),
    containerContextPath, skillsStore, command,
  };
  return { root, resultDirectory, context, commands, invocations, reviewSessions, containerPaths, prompt };
}

test('the Vibe kit declares the API host and a proxy-managed credential, and is validated', async t => {
  const f = await fixture(t);
  const adapter = createVibeTaskAdapter();
  const preparation = await adapter.prepare(f.context);
  const kitPath = path.join(f.resultDirectory, 'vibe-kit');
  assert.equal(preparation.createTarget, kitPath);
  assert.deepEqual(preparation.createMounts, [`${f.context.skillsStore}:ro`]);
  const kit = JSON.parse(await readFile(path.join(kitPath, 'spec.yaml'), 'utf8'));
  assert.equal(kit.schemaVersion, '2');
  assert.equal(kit.kind, 'sandbox');
  assert.equal(kit.sandbox.image, 'docker.io/sbx/vibe-image:latest');
  assert.deepEqual(kit.sandbox.entrypoint, ['vibe']);
  assert.deepEqual(kit.permissions.network.allow, ['api.mistral.ai:443']);
  assert.equal(kit.credentials[0].apiKey.name, 'MISTRAL_API_KEY');
  assert.equal(kit.credentials[0].apiKey.proxyManaged, true);
  assert.deepEqual(kit.credentials[0].apiKey.inject, [{ domain: 'api.mistral.ai', header: 'Authorization', format: 'Bearer %s' }]);
  const validation = f.commands.filter(args => args[0] === 'kit');
  assert.equal(validation.length, 1);
  assert.deepEqual(validation[0], ['kit', 'validate', kitPath, '--json']);
});

test('the Vibe headless invocation is one phase, non-interactive and session-identifying', async t => {
  const f = await fixture(t);
  const result = await createVibeTaskAdapter().run(f.context);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.diagnostics, []);
  const invocation = f.invocations[0];
  assert.equal(invocation[0], 'exec');
  assert.equal(invocation[invocation.indexOf('--output') + 1], 'streaming');
  assert.equal(invocation[invocation.indexOf('--workdir') + 1], f.context.containerWorkspacePath);
  assert.ok(invocation.includes('--auto-approve'));
  assert.ok(invocation.includes('--trust'));
  assert.ok(!invocation.includes('--append-system-prompt'), 'the CLI has no append flag; the role prompt replaces the product prompt');
  assert.ok(!invocation.includes('--model'), 'model selection belongs to #214');
  assert.ok(!invocation.includes('--thinking'), 'a task without an explicit effort invents no level');
  const sessionId = invocation[invocation.indexOf('--session-id') + 1];
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'a generated v4 identity, not a resume');
  assert.equal(f.invocations.length, 2, 'one implementer phase, then one independent review');
  assert.match(result.report, /vibe report/);
  assert.match(result.report, new RegExp(sessionId), 'the report names the durable session identity');
});

test('the role prompt carries the shared harness and the Vibe section, not the shared text itself', async t => {
  const f = await fixture(t);
  await createVibeTaskAdapter().run(f.context);
  const staged = f.commands.filter(args => args[0] === 'cp').map(args => args[1]);
  const systemPrompt = staged.find(file => file.endsWith('implementer-system-prompt.md'))!;
  const content = await readFile(systemPrompt, 'utf8');
  assert.match(content, /Shared harness\./, 'the executor keeps ownership of the shared harness text');
  assert.match(content, /Vibe/, 'the adapter appends its own section');
  assert.match(content, /SLOPIFY_RESULT/, 'the agent is told exactly what a verdict is');
  assert.match(content, /independent review follows each implementation phase/,
    'the implementer is told the review is never its own');
  const promptFile = staged.find(file => file.endsWith('prompt.txt'))!;
  assert.equal(await readFile(promptFile, 'utf8'), f.prompt, 'the ticket prompt is preserved verbatim');
});

test('the reviewer session declares two distinct read-only subagents and caps the fan-out', async t => {
  const f = await fixture(t);
  await createVibeTaskAdapter().run(f.context);
  const review = f.invocations[1];
  assert.ok(!review.includes('--session-id'), 'the reviewer takes no identity of its own');
  assert.ok(!review.includes('--resume'), 'the reviewer never resumes the implementer conversation');
  // Vibe 3.2.3 n'a aucune variable d'environnement pour ce plafond : rien n'est inventé côté argv.
  for (const command of f.commands) {
    assert.deepEqual(command.filter(value => /^VIBE_[A-Z_]+=/.test(value)), [],
      `no fabricated Vibe environment variable is passed: ${command.join(' ')}`);
  }
  for (const invocation of f.invocations) {
    assert.ok(!invocation.includes('-e'), 'no environment override is passed to the sandbox');
  }
  // Le plafond est déclaré dans la configuration de session que l'adaptateur écrit et possède.
  const sessionConfig = await readFile(path.join(f.resultDirectory, 'vibe-config', 'config.toml'), 'utf8');
  assert.match(sessionConfig, /^max_subagents = 2$/m, 'the session configuration caps the fan-out to the two axes');
  const staged = f.commands.filter(args => args[0] === 'cp').map(args => args[1]);
  assert.ok(staged.some(file => file.endsWith('vibe-config/config.toml')),
    'the session configuration is staged into the sandbox before any invocation');
  for (const axis of ['standards', 'spec']) {
    const profile = await readFile(path.join(f.resultDirectory, 'vibe-config', 'agents', `${axis}.toml`), 'utf8');
    assert.match(profile, /agent_type = "subagent"/, `${axis} is a subagent`);
    assert.match(profile, new RegExp(`display_name = "[^"]*${axis}`, 'i'));
    const tools = /enabled_tools = \[(.*)\]/.exec(profile)![1].split(',').map(tool => tool.trim().replaceAll('"', ''));
    assert.deepEqual(tools.sort(), ['grep', 'read_file', 'skill'], `${axis} can only read`);
    for (const writing of ['bash', 'write_file', 'edit', 'task', 'todo']) {
      assert.ok(!tools.includes(writing), `${axis} cannot ${writing}`);
    }
    assert.match(profile, /instructions = "[^"]*read-only/, `${axis} is told it is read-only`);
    assert.match(profile, /safety = "safe"/, `${axis} runs under the safe policy`);
  }
  // Les profils et le plafond sont installés dans la sandbox par l'adaptateur, jamais dans le dépôt.
  const installed = f.commands.filter(args => args[0] === 'exec' && args.some(value => value.includes('/agents/')));
  assert.equal(installed.length, 1, 'the profiles are installed once, before the first review');
  const script = installed[0].at(-1)!;
  assert.match(script, /home=\$\{VIBE_HOME:-\$HOME\/\.vibe\}/, 'the cap lands in the Vibe home the session reads');
  assert.match(script, /if test -e "\$home\/config\.toml"; then/, 'an existing configuration is never clobbered');
  assert.match(script, /cp '[^']*\/config\.toml' "\$home\/config\.toml"$/m,
    'the declared cap is written to the Vibe home');
  assert.ok(script.indexOf('if test -e "$home/config.toml"') < script.indexOf('cp \'/tmp/slopify-vibe-config/config.toml\''),
    'the ownership guard runs before the write');
});

test('the reviewer prompt forces the two delegations and the read-only material', async t => {
  const f = await fixture(t);
  await createVibeTaskAdapter().run(f.context);
  const reviewer = await readFile(path.join(f.resultDirectory, 'vibe-config', 'reviewer-system-prompt.md'), 'utf8');
  assert.match(reviewer, /agent "standards"/);
  assert.match(reviewer, /agent "spec"/);
  assert.match(reviewer, /exactly twice/);
  assert.match(reviewer, /Never spawn a third subagent/);
  assert.match(reviewer, /read-only/);
  assert.match(reviewer, /SLOPIFY_RESULT/);
  assert.doesNotMatch(reviewer, /Shared harness/, 'the implementer socle is not the reviewer role');
  const reviewTask = await readFile(path.join(f.resultDirectory, 'vibe-config', 'review.txt'), 'utf8');
  assert.ok(!reviewTask.includes(f.prompt), 'the ticket prompt never reaches the reviewer');
  assert.match(reviewTask, /"standards" subagent and the Spec axis to the "spec" subagent/);
  const patch = path.join(f.resultDirectory, 'vibe-review', 'change.patch');
  assert.match(await readFile(patch, 'utf8'), /diff --git/, 'the observed change is published for the reviewers');
  assert.equal((await stat(patch)).mode & 0o077, 0, 'the observed change stays private');
  assert.equal((await stat(patch)).mode & 0o222, 0, 'the observed change stays read-only for the reviewer');
  assert.match(reviewer, new RegExp(patch.replaceAll('/', '\\/')), 'the reviewer is told where the change is');
});

test('a review that proves its axes only in the stream is refused as incomplete', async t => {
  const f = await fixture(t, { reviewAxes: [] });
  const result = await createVibeTaskAdapter().run(f.context);
  assert.notEqual(result.exitCode, 0);
  assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), ['vibe_review_incomplete'],
    'the stream is never a completeness fallback');
});

test('each Vibe phase reads only its own material, never the implementer output', async t => {
  const f = await fixture(t);
  await createVibeTaskAdapter().run(f.context);
  /** Répertoires qu'une invocation peut lire en plus de son clone. */
  const readable = (args: string[]) => args.filter((value, index) => args[index - 1] === '--add-dir');
  const context = f.context.containerContextPath;
  const [implementation, review] = f.invocations;
  assert.deepEqual(readable(implementation), [context], 'the implementer reads the frozen context and nothing else');
  assert.deepEqual(readable(review), [context, path.join(f.resultDirectory, 'vibe-review')],
    'the reviewer reads the frozen context and the published change');
  const output = path.join(f.resultDirectory, 'vibe-output');
  for (const args of f.invocations) {
    for (const directory of readable(args)) {
      assert.ok(!directory.startsWith(output), `no phase is pointed at the exported evidence: ${directory}`);
    }
  }
});

for (const [label, unavailable, pattern] of [
  ['an absent binary', 'binary', /command not found/],
  ['an unreadable workflow skill', 'skills', /implement\/SKILL\.md/],
  ['a writable workflow resource', 'readonly', /writable/],
  ['an unusable prepared configuration', 'config', /role prompt/],
] as const) {
  test(`a capability probe failure on ${label} is its own diagnostic before any model call`, async t => {
    const f = await fixture(t, { unavailable });
    const result = await createVibeTaskAdapter().run(f.context);
    assert.notEqual(result.exitCode, 0);
    assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), ['vibe_capability']);
    assert.match(result.diagnostics[0].message, pattern);
    assert.equal(f.invocations.length, 0);
  });
}

for (const [label, stream, code] of [
  ['a missing verdict', `${ASSISTANT('work done')}\n`, 'agent_outcome_missing'],
  ['an invalid verdict', `${ASSISTANT('work done\nSLOPIFY_RESULT={"status":"done"}')}\n`, 'agent_outcome_invalid'],
  ['two verdicts', `${ASSISTANT('a\nSLOPIFY_RESULT={"status":"succeeded"}\nSLOPIFY_RESULT={"status":"succeeded"}')}\n`, 'agent_outcome_missing'],
  ['a failure verdict', `${ASSISTANT('blocked\nSLOPIFY_RESULT={"status":"failed","reason":"missing evidence"}')}\n`, 'agent_reported_failure'],
  ['no assistant message at all', `${NOTICE('no answer')}\n`, 'agent_outcome_missing'],
  ['a verdict only in a user entry', `${JSON.stringify({ type: 'message', role: 'user', content: [{ type: 'text', text: 'SLOPIFY_RESULT={"status":"succeeded"}' }] })}\n`, 'agent_outcome_missing'],
] as const) {
  test(`the verdict of the last assistant message is adjudicated: ${label}`, async t => {
    const f = await fixture(t, { stream });
    const result = await createVibeTaskAdapter().run(f.context);
    assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), [code], 'the existing contract, unchanged');
    assert.equal(f.invocations.length, 1, 'a broken implementer verdict never opens a review');
  });
}

test('the last assistant message wins over earlier ones', async t => {
  const f = await fixture(t, { stream:
    `${ASSISTANT('SLOPIFY_RESULT={"status":"failed","reason":"intermediate red test"}')}\n` +
    `${ASSISTANT('final\nSLOPIFY_RESULT={"status":"succeeded"}')}\n` });
  const result = await createVibeTaskAdapter().run(f.context);
  assert.deepEqual(result.diagnostics, []);
  assert.match(result.report, /final/);
  assert.doesNotMatch(result.report, /intermediate red test/);
});

test('an export that contradicts the generated session id fails distinctly', async t => {
  const f = await fixture(t, { exportedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
  const result = await createVibeTaskAdapter().run(f.context);
  assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), ['vibe_session_mismatch']);
  assert.match(result.diagnostics[0].message, /aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/);
  assert.match(result.diagnostics[0].message, new RegExp(f.invocations[0][f.invocations[0].indexOf('--session-id') + 1]));
});

test('a headless run without an export fails as an invocation failure', async t => {
  const f = await fixture(t, { noExport: true });
  const result = await createVibeTaskAdapter().run(f.context);
  assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), ['vibe_invocation_failed']);
  assert.match(result.diagnostics[0].message, /export\.json/);
});

test('a non-zero headless run is diagnosed with its exit code and observed stderr', async t => {
  const f = await fixture(t, { exitCode: 3, stream: `${NOTICE('turn limit reached')}\n` });
  const result = await createVibeTaskAdapter().run(f.context);
  assert.equal(result.exitCode, 3);
  assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), ['vibe_invocation_failed']);
  assert.match(result.diagnostics[0].message, /3/);
  assert.match(result.diagnostics[0].message, /the run stopped/);
});

test('the exported evidence is copied under the attempt with private permissions', async t => {
  const f = await fixture(t);
  await createVibeTaskAdapter().run(f.context);
  const output = path.join(f.resultDirectory, 'vibe-output', 'implement');
  const exportPath = path.join(output, 'export.json');
  assert.equal(JSON.parse(await readFile(exportPath, 'utf8')).outcome, 'finished');
  assert.equal((await stat(exportPath)).mode & 0o077, 0);
  assert.equal((await stat(path.join(output, 'session'))).mode & 0o077, 0);
  assert.equal((await stat(path.join(output, 'session', 'meta.json'))).mode & 0o077, 0);
  const copyOut = f.commands.find(args => args[0] === 'cp' && args[1].includes(':'));
  assert.deepEqual(copyOut?.slice(1), [`${f.context.sandboxName}:/tmp/slopify-vibe-output/implement`, output]);
});

// Vibe 3.2.3 n'annonce que off, low, medium, high, xhigh et max : `minimal` n'y existe pas, et
// un mot inconnu serait envoyé au fournisseur, qui le refuserait ou l'ignorerait.
for (const [effort, thinking] of [['none', 'off'], ['minimal', 'low'], ['low', 'low'], ['medium', 'medium'],
  ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']] as const) {
  test(`the ${effort} effort becomes the ${thinking} reasoning level of a new session`, async t => {
    const f = await fixture(t, { effort });
    await createVibeTaskAdapter().run(f.context);
    assert.equal(f.invocations.length, 2, 'one implementer session, one reviewer session');
    for (const invocation of f.invocations) {
      assert.equal(invocation[invocation.indexOf('--thinking') + 1], thinking, `${effort} -> ${thinking}`);
    }
  });
}
