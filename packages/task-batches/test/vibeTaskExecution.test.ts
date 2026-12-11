import { TaskBatchService } from './taskBatchTestService.js';
import assert from 'node:assert/strict';
import { configureRecreatedWorkers } from './recreatedWorkerFixture.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { SubprocessExecutor, SubprocessResult } from '@slopify/execution';

/** Clé factice exportée dans l'environnement : aucune preuve persistée ne doit la contenir. */
const SENTINEL_KEY = 'sk-slopify-sentinel-209';

function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** Une entrée `message` du flux `--output streaming`, seule source du verdict machine. */
function message(role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({ type: 'message', role, content: [{ type: 'text', text }], outcome: { type: 'committed' } });
}

/** Une entrée `notice` du flux : du bruit légitime qui ne porte aucun verdict. */
function notice(text: string): string {
  return JSON.stringify({ type: 'notice', level: 'info', message: text, detail: { kind: 'hook_run_started' } });
}

const succeeded = `${message('assistant', 'vibe-work report\nSLOPIFY_RESULT={"status":"succeeded"}')}\n`;

interface FakeVibe {
  /** Flux brut écrit sur stdout ; par défaut un message assistant porteur d'un verdict réussi. */
  stream?: string;
  /** Ressource indisponible : la sonde de capacité échoue avant tout appel modèle. */
  unavailable?: 'binary' | 'skills' | 'readonly' | 'config';
  /** Identité de session que l'export contredit. */
  contradictSession?: string;
  exitCode?: number;
}

async function fixture(t: { after(fn: () => Promise<void>): void }, options: FakeVibe = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-vibe-'));
  const previousKey = process.env.MISTRAL_API_KEY;
  process.env.MISTRAL_API_KEY = SENTINEL_KEY;
  t.after(async () => {
    if (previousKey === undefined) delete process.env.MISTRAL_API_KEY;
    else process.env.MISTRAL_API_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'host');
  execFileSync('git', ['init', '-q', repo]);
  await configureRecreatedWorkers(repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repo, 'base.txt'), 'committed base');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const head = git(repo, 'rev-parse', 'HEAD');
  await writeFile(path.join(repo, 'base.txt'), 'dirty user content');
  const skills = path.join(root, 'official skills');
  for (const skill of ['implement', 'tdd', 'code-review']) {
    await mkdir(path.join(skills, skill), { recursive: true });
    await writeFile(path.join(skills, skill, 'SKILL.md'), `Official ${skill} skill`);
  }
  await writeFile(path.join(root, 'spec.md'), '# Approved full specification');
  const prompt = '$implement\nOriginal approved Vibe ticket';
  const batchFile = path.join(root, 'batch.json');
  await writeFile(batchFile, JSON.stringify({
    specFile: 'spec.md',
    tasks: [{ id: 'vibe-work', prompt, agent: 'vibe', source: '01.md', dependsOn: [] }],
  }));
  const calls: string[][] = [];
  /** Chemins conteneur réellement matérialisés par le faux sbx, et leur racine hôte. */
  const containerPaths = new Map<string, string>();
  const sandboxes = new Map<string, string>();
  const launched: string[][] = [];
  let sandbox = '';
  let removed = false;
  const realGit = (args: string[], cwd: string): SubprocessResult => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  const probe = (): SubprocessResult => {
    switch (options.unavailable) {
      case 'binary': return { exitCode: 127, stdout: '', stderr: 'vibe: command not found' };
      case 'skills': return { exitCode: 1, stdout: '', stderr: 'vibe: cannot read implement/SKILL.md' };
      case 'readonly': return { exitCode: 1, stdout: '', stderr: 'Official skills are writable' };
      case 'config': return { exitCode: 1, stdout: '', stderr: 'vibe: the prepared role prompt is unreadable' };
      default: return { exitCode: 0, stdout: 'vibe 3.2.3\n', stderr: '' };
    }
  };
  const execute: SubprocessExecutor = async request => {
    if (request.command === 'git') return realGit(request.args, request.cwd!);
    calls.push(request.args);
    const a = request.args;
    const ok = (stdout = ''): SubprocessResult => ({ exitCode: 0, stdout, stderr: '' });
    if (a[0] === 'version') return ok('sbx 0.47.0');
    if (a.includes('--help')) return ok('--clone --skills --json');
    if (a[0] === 'skills') return ok(JSON.stringify({ store: skills, skills: ['implement', 'tdd', 'code-review'] }));
    if (a[0] === 'kit') return ok('{}');
    if (a[0] === 'ls') return ok('[]');
    if (a[0] === 'create') {
      const name = a[a.indexOf('--name') + 1];
      sandbox = path.join(root, name);
      execFileSync('git', ['clone', '-q', request.cwd!, sandbox]);
      git(request.cwd!, 'remote', 'add', `sandbox-${name}`, sandbox);
      sandboxes.set(name, sandbox);
      return ok();
    }
    if (a[0] === 'rm') { removed = true; return ok(); }
    if (a[0] === 'cp') {
      const source = a[1];
      if (source.includes(':')) {
        const container = source.slice(source.indexOf(':') + 1);
        const host = containerPaths.get(container);
        assert.ok(host, `the adapter copies out a directory it materialised: ${container}`);
        await cp(host, a[2], { recursive: true });
        return ok();
      }
      containerPaths.set(a[2].slice(a[2].indexOf(':') + 1), source);
      return ok();
    }
    if (a[0] === 'exec') {
      const name = a.find(value => sandboxes.has(value));
      const cwd = (name && sandboxes.get(name)) || sandbox;
      const index = a.indexOf('git');
      if (index >= 0) return realGit(a.slice(index + 1), cwd);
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
        launched.push(a);
        const sessionId = a[a.indexOf('--session-id') + 1];
        const promptFile = containerPaths.get(a[a.indexOf('--prompt-file') + 1]);
        assert.ok(promptFile, 'the ticket prompt is staged inside the sandbox');
        assert.equal(await readFile(promptFile, 'utf8'), prompt);
        const systemPromptFile = containerPaths.get(a[a.indexOf('--system-prompt-file') + 1]);
        assert.ok(systemPromptFile, 'the role prompt is staged inside the sandbox');
        assert.match(await readFile(systemPromptFile, 'utf8'), /SLOPIFY_RESULT=/);
        const outputDirectory = containerPaths.get(a[a.indexOf('--output-dir') + 1]);
        assert.ok(outputDirectory, 'the export directory exists inside the sandbox');
        await writeFile(path.join(outputDirectory, 'export.json'), JSON.stringify({
          schema_version: 1, vibe_version: '3.2.3', outcome: options.exitCode ? 'infrastructure_failure' : 'finished',
          stop_reason: null, error: options.exitCode ? { message: 'model API unavailable', code: 'provider_error' } : null,
          session_id: options.contradictSession ?? sessionId,
          usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 0, total_tokens: 12 },
          cost_usd: 0.01, steps: 2, journal_dir: 'session',
          started_at: '2026-12-11T11:55:12.313934Z', ended_at: '2026-12-11T11:55:16.784104Z',
          limits: { max_turns: null, max_price: null, max_tokens: null, time_limit_s: null },
          exit_code: options.exitCode ?? 0,
        }, null, 2));
        await mkdir(path.join(outputDirectory, 'session', 'journal'), { recursive: true });
        await writeFile(path.join(outputDirectory, 'session', 'meta.json'), JSON.stringify({ session_id: options.contradictSession ?? sessionId }));
        await writeFile(path.join(outputDirectory, 'session', 'journal', '0000000000000001.jsonl'), '{"type":"projection_delta"}\n');
        await writeFile(path.join(cwd, 'implemented.txt'), 'vibe implementation result');
        const stdout = options.stream ?? succeeded;
        request.onOutput?.('stdout', stdout);
        return { exitCode: options.exitCode ?? 0, stdout, stderr: options.exitCode ? 'vibe: the run stopped\n' : '' };
      }
      return ok();
    }
    throw new Error(`Unhandled sbx ${a.join(' ')}`);
  };
  const service = () => new TaskBatchService({ repositoryPath: repo, storePath: path.join(root, 'runs'), subprocessExecutor: execute });
  return { root, repo, head, skills, batchFile, prompt, calls, execute, service, launched, sandboxes,
    get removed() { return removed; } };
}

/** Toute preuve persistée de la tentative : le seul contrôle de secrets dont #209 a besoin. */
async function evidenceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
}

const isRestrictive = (mode: number) => (mode & 0o077) === 0;

test('one Vibe task publishes a durable checkpoint, its raw streams, its report and its exported session', async t => {
  const f = await fixture(t);
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'succeeded');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:implemented.txt`), 'vibe implementation result');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.head);
  assert.equal(await readFile(path.join(f.repo, 'base.txt'), 'utf8'), 'dirty user content');
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.checkpoint?.bundlePath);
  const directory = path.dirname(attempt.stdoutPath!);
  assert.match(await readFile(attempt.stdoutPath!, 'utf8'), /vibe-work report/);
  assert.match(await readFile(attempt.reportPath!, 'utf8'), /vibe-work report/);
  assert.equal(f.removed, true);

  const kitPath = f.calls.find(a => a[0] === 'kit')!;
  assert.equal(kitPath[1], 'validate', 'the generated kit is validated before the sandbox exists');
  const kit = JSON.parse(await readFile(path.join(directory, 'vibe-kit', 'spec.yaml'), 'utf8'));
  assert.equal(kit.sandbox.image, 'docker.io/sbx/vibe-image:latest');
  assert.equal(kit.sandbox.entrypoint[0], 'vibe');
  assert.deepEqual(kit.permissions.network.allow, ['api.mistral.ai:443'], 'the API host is the only network exception');
  assert.equal(kit.credentials[0].apiKey.proxyManaged, true);
  assert.equal(kit.credentials[0].apiKey.value, undefined, 'the kit names the credential, it never carries the key');

  const workspace = path.join(path.dirname(path.dirname(directory)), 'workspaces', path.basename(directory));
  const invocation = f.launched.at(-1)!;
  assert.equal(invocation[invocation.indexOf('--output') + 1], 'streaming');
  assert.equal(invocation[invocation.indexOf('--workdir') + 1], workspace, 'the headless run executes in the attempt clone');
  assert.ok(invocation.includes('--auto-approve'), 'a headless run never waits on a TTY');
  assert.ok(invocation.includes('--trust'));
  assert.match(invocation[invocation.indexOf('--session-id') + 1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const exportPath = path.join(directory, 'vibe-output', 'export.json');
  const exported = JSON.parse(await readFile(exportPath, 'utf8'));
  assert.equal(exported.session_id, invocation[invocation.indexOf('--session-id') + 1],
    'the generated session id is the durable identity');
  assert.equal(exported.outcome, 'finished');
  assert.ok(isRestrictive((await stat(exportPath)).mode), 'exported evidence stays private');
  const journal = path.join(directory, 'vibe-output', 'session', 'journal', '0000000000000001.jsonl');
  assert.ok(isRestrictive((await stat(journal)).mode));
  assert.ok(isRestrictive((await stat(path.join(directory, 'vibe-output', 'session'))).mode));

  for (const file of await evidenceFiles(directory)) {
    assert.ok(!(await readFile(file, 'utf8')).includes(SENTINEL_KEY), `no clear credential in evidence: ${file}`);
  }
  assert.equal(f.calls.some(a => a.some(value => value.includes(SENTINEL_KEY))), false,
    'the credential never travels on a command line');
});

test('the Vibe capability probe refuses a writable workflow resource before any model call', async t => {
  const f = await fixture(t, { unavailable: 'readonly' });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.diagnostics?.some(diagnostic => diagnostic.code === 'vibe_capability' && /writable/.test(diagnostic.message)));
  assert.equal(f.launched.length, 0, 'no headless invocation starts after a failed probe');
  assert.equal(attempt.resourceState, 'retained');
  assert.equal(f.removed, false);
});

test('a missing Vibe binary and an unreadable prepared configuration are both diagnosed', async t => {
  for (const [unavailable, pattern] of [['binary', /command not found/], ['config', /role prompt/]] as const) {
    const f = await fixture(t, { unavailable });
    const state = await f.service().run(f.batchFile);
    assert.equal(state.status, 'failed');
    assert.ok(state.tasks[0].attempts[0].diagnostics?.some(diagnostic => diagnostic.code === 'vibe_capability'
      && pattern.test(diagnostic.message)), `${unavailable} is a capability diagnostic`);
    assert.equal(f.launched.length, 0);
  }
});

for (const [label, stream, code] of [
  ['a missing verdict', `${notice('work done, no verdict')}\n${message('assistant', 'work done, no verdict')}\n`, 'agent_outcome_missing'],
  ['an invalid verdict', `${message('assistant', 'work done\nSLOPIFY_RESULT={"status":"maybe"}')}\n`, 'agent_outcome_invalid'],
  ['a verdict without any assistant message', `${notice('the run stopped before answering')}\n`, 'agent_outcome_missing'],
  ['an explicit failure verdict', `${message('assistant', 'blocked\nSLOPIFY_RESULT={"status":"failed","reason":"validation rejected"}')}\n`, 'agent_reported_failure'],
] as const) {
  test(`Vibe cannot publish a process-zero task with ${label}`, async t => {
    const f = await fixture(t, { stream });
    const state = await f.service().run(f.batchFile);
    assert.equal(state.status, 'failed');
    assert.equal(git(f.repo, 'rev-parse', state.integrationBranch), f.head, 'no checkpoint is published');
    assert.equal(f.removed, false);
    const attempt = state.tasks[0].attempts[0];
    assert.ok(attempt.diagnostics?.some(diagnostic => diagnostic.code === code), `diagnostic ${code}`);
    assert.equal(f.launched.length, 1, 'the attempt did run its headless invocation');
  });
}

test('an export that contradicts the generated session id fails the attempt distinctly', async t => {
  const f = await fixture(t, { contradictSession: '11111111-2222-3333-4444-555555555555' });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.diagnostics?.some(diagnostic => diagnostic.code === 'vibe_session_mismatch'
    && /11111111-2222-3333-4444-555555555555/.test(diagnostic.message)));
  assert.ok(await readFile(path.join(path.dirname(attempt.stdoutPath!), 'vibe-output', 'export.json'), 'utf8'),
    'the contradicting export is still preserved as evidence');
});

test('a non-zero Vibe invocation is diagnosed instead of being an ordinary task failure', async t => {
  const f = await fixture(t, { exitCode: 2, stream: `${notice('model API unavailable')}\n` });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  const diagnostic = state.tasks[0].attempts[0].diagnostics?.find(entry => entry.code === 'vibe_invocation_failed');
  assert.ok(diagnostic, 'the invocation failure has its own code');
  assert.match(diagnostic.message, /2/, 'the diagnostic names the observed exit code');
  assert.match(diagnostic.message, /the run stopped/, 'the diagnostic forwards what Vibe wrote to stderr');
  assert.equal(f.removed, false);
});
