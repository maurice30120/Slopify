import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { SubprocessResult, TaskAgentContext } from '@slopify/execution';
import { createVibeTaskAdapter } from '../src/index.js';

const ASSISTANT = (text: string) => JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }], outcome: { type: 'committed' } });
const NOTICE = (text: string) => JSON.stringify({ type: 'notice', level: 'info', message: text, detail: { kind: 'hook_run_started' } });

interface FakeVibe {
  /** Flux brut du `--output streaming`. */
  stream?: string;
  /** Code de sortie du processus headless. */
  exitCode?: number;
  /** Ressource que la sonde refuse. */
  unavailable?: 'binary' | 'skills' | 'readonly' | 'config';
  /** Identité de session écrite dans l'export, au lieu de celle générée. */
  exportedSessionId?: string;
  /** L'export n'est pas écrit du tout. */
  noExport?: boolean;
}

/** Faux `sbx` minimal : la sonde, la copie entrante et l'invocation headless sont simulées. */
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
  const invocations: string[][] = [];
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
      if (a.includes('vibe')) {
        invocations.push(a);
        const sessionId = a[a.indexOf('--session-id') + 1];
        const output = containerPaths.get(a[a.indexOf('--output-dir') + 1])!;
        if (!options.noExport) {
          await writeFile(path.join(output, 'export.json'), JSON.stringify({ schema_version: 1, outcome: 'finished',
            session_id: options.exportedSessionId ?? sessionId, exit_code: 0 }));
          await mkdir(path.join(output, 'session'), { recursive: true });
          await writeFile(path.join(output, 'session', 'meta.json'), '{"session_id":"x"}');
        }
        const stream = options.stream ?? `${ASSISTANT('vibe report\nSLOPIFY_RESULT={"status":"succeeded"}')}\n`;
        return { exitCode: options.exitCode ?? 0, stdout: stream, stderr: options.exitCode ? 'vibe: the run stopped\n' : '' };
      }
      return ok();
    }
    throw new Error(`Unhandled sbx ${a.join(' ')}`);
  };
  const context: TaskAgentContext = {
    runId: 'run', taskId: 'vibe-work', attemptId: 'attempt', agent: 'vibe',
    workspacePath: path.join(root, 'workspace'), specFile: path.join(root, 'spec.md'), prompt,
    taskBaseCommit: 'base', runBaseCommit: 'base', resultDirectory,
    sandboxName: 'slopify-sandbox', containerWorkspacePath: path.join(root, 'workspace'),
    containerContextPath, skillsStore, command,
  };
  return { root, resultDirectory, context, commands, invocations, containerPaths, prompt };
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
  assert.ok(!invocation.includes('--thinking'), 'effort belongs to #211');
  const sessionId = invocation[invocation.indexOf('--session-id') + 1];
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'a generated v4 identity, not a resume');
  assert.equal(f.invocations.length, 1, 'one headless invocation per phase');
  assert.match(result.report, /vibe report/);
  assert.match(result.report, new RegExp(sessionId), 'the report names the durable session identity');
});

test('the role prompt carries the shared harness and the Vibe section, not the shared text itself', async t => {
  const f = await fixture(t);
  await createVibeTaskAdapter().run(f.context);
  const staged = f.commands.filter(args => args[0] === 'cp').map(args => args[1]);
  const systemPrompt = staged.find(file => file.endsWith('system-prompt.md'))!;
  const content = await readFile(systemPrompt, 'utf8');
  assert.match(content, /Shared harness\./, 'the executor keeps ownership of the shared harness text');
  assert.match(content, /Vibe/, 'the adapter appends its own section');
  assert.match(content, /SLOPIFY_RESULT/, 'the agent is told exactly what a verdict is');
  const promptFile = staged.find(file => file.endsWith('prompt.txt'))!;
  assert.equal(await readFile(promptFile, 'utf8'), f.prompt, 'the ticket prompt is preserved verbatim');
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
  const output = path.join(f.resultDirectory, 'vibe-output');
  const exportPath = path.join(output, 'export.json');
  assert.equal(JSON.parse(await readFile(exportPath, 'utf8')).outcome, 'finished');
  assert.equal((await stat(exportPath)).mode & 0o077, 0);
  assert.equal((await stat(path.join(output, 'session'))).mode & 0o077, 0);
  assert.equal((await stat(path.join(output, 'session', 'meta.json'))).mode & 0o077, 0);
  const copyOut = f.commands.find(args => args[0] === 'cp' && args[1].includes(':'));
  assert.deepEqual(copyOut?.slice(1), [`${f.context.sandboxName}:/tmp/slopify-vibe-output`, output]);
});
