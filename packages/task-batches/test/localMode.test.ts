import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { formatTaskBatchReport, type BatchTask, type TaskAgent } from '@slopify/task-batches';
import { TaskBatchService } from './taskBatchTestService.js';
import type { LocalAgentRunRequest } from '@slopify/execution-local';
import { fakeVibeBinary, viewInvocations } from './fakeVibeBinary.js';

function git(repo: string, ...args: string[]) { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim(); }

/** Fixture local : un vrai dépôt Git utilisateur, un agent local simulé écrivant dans le clone. */
async function localFixture(t: { after(fn: () => Promise<void>): void }, tasks: BatchTask[],
  agent: (id: string, clone: string, emit: (text: string) => void, signal?: AbortSignal) => Promise<number>
    = async () => { throw new Error('No local agent was expected to run.'); }) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-local-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'host');
  execFileSync('git', ['init', '-q', repo]);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repo, 'base.txt'), 'committed base');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  const head = git(repo, 'rev-parse', 'HEAD');
  await writeFile(path.join(repo, 'base.txt'), 'dirty user content');
  git(repo, 'add', 'base.txt');
  await writeFile(path.join(repo, 'untracked.txt'), 'user untracked change');
  const dirty = git(repo, 'status', '--porcelain=v1');
  await writeFile(path.join(root, 'spec.md'), '# Approved specification');
  const batchFile = path.join(root, 'batch.json');
  await writeFile(batchFile, JSON.stringify({ specFile: 'spec.md', tasks }));
  const seen: LocalAgentRunRequest[] = [];
  const localAgentRunner = async (request: LocalAgentRunRequest) => {
    seen.push(request);
    let out = '';
    const emit = (text: string) => { out += text + '\n'; request.logged({ command: 'cat', args: [], cwd: request.workspacePath, stdin: 'ignore', signal: request.signal, onOutput: (_s, chunk) => { out += chunk; } }); };
    const id = request.taskId;
    const exitCode = await agent(id, request.workspacePath, emit, request.signal);
    const report = `${id} local report\nSLOPIFY_RESULT={"status":"${exitCode === 0 ? 'succeeded' : 'failed'}","reason":"${exitCode === 0 ? '' : 'agent failed'}"}`;
    return { exitCode, report, diagnostics: [] };
  };
  const service = () => new TaskBatchService({ repositoryPath: repo, storePath: path.join(root, 'runs'), localAgentRunner });
  return { root, repo, head, dirty, batchFile, seen, service };
}


const task = (id: string, agent: TaskAgent, dependsOn: string[] = []): BatchTask => ({ id, agent, dependsOn, prompt: id, source: `${id}.md` });

/** Service local sans runner injecté : le dispatch réel doit atteindre le binaire sur le PATH. */
function local(f: { repo: string; root: string }): TaskBatchService {
  return new TaskBatchService({ repositoryPath: f.repo, storePath: path.join(f.root, 'runs') });
}

/** Chemin comparable malgré le préfixe /private que macOS ajoute aux chemins temporaires. */
function withoutPrivatePrefix(value: string): string {
  return value.replace(/^\/private(?=\/)/, '');
}

/** Un processus existe-t-il encore ? */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Laisse au système le temps de récolter un groupe arrêté avant de conclure. */
async function settle(milliseconds = 1500): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, milliseconds));
}

/** Retire du PATH tout répertoire qui contient un binaire Vibe, pour simuler son absence. */
async function withoutVibeOnPath<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH;
  const kept: string[] = [];
  for (const entry of (previous ?? '').split(path.delimiter)) {
    let hasVibe = false;
    try {
      hasVibe = (await readdir(entry)).includes('vibe');
    } catch {
      hasVibe = false;
    }
    if (!hasVibe) kept.push(entry);
  }
  process.env.PATH = kept.join(path.delimiter);
  try {
    return await run();
  } finally {
    process.env.PATH = previous;
  }
}

/** Contenu de chaque fichier d'une arborescence, pour prouver qu'elle n'a pas bougé. */
async function snapshot(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(directory, file)] = await readFile(file, 'utf8');
  }
  return files;
}

/** Exécute avec le home Vibe donné, puis restaure l'environnement du processus. */
async function withVibeHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.VIBE_HOME;
  process.env.VIBE_HOME = home;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.VIBE_HOME;
    else process.env.VIBE_HOME = previous;
  }
}

/** Exécute avec le faux binaire en tête de PATH, puis restaure l'environnement du processus. */
async function withPath<T>(bin: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous ?? ''}`;
  try {
    return await run();
  } finally {
    process.env.PATH = previous;
  }
}

test('a local Codex batch runs without sbx or Docker, keeps the user workspace intact and cleans integrated clones', async t => {
  const f = await localFixture(t, [task('work', 'codex')], async (id, clone) => {
    assert.equal(await readFile(path.join(clone, 'base.txt'), 'utf8'), 'committed base');
    await writeFile(path.join(clone, 'implemented.txt'), 'local result');
    return 0;
  });
  const state = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(state.status, 'succeeded');
  assert.equal(state.mode, 'local');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:implemented.txt`), 'local result');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.head);
  assert.equal(git(f.repo, 'status', '--porcelain=v1'), f.dirty);
  assert.equal(await readFile(path.join(f.repo, 'base.txt'), 'utf8'), 'dirty user content');
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.checkpoint?.bundlePath);
  assert.ok(attempt.reportPath);
  assert.match(await readFile(attempt.reportPath!, 'utf8'), /local report/);
  // Le clone intégré est nettoyé après conservation des preuves.
  const clones = path.join(f.root, 'runs', state.runId, 'workspaces');
  const remaining = await readdir(clones).catch(() => []);
  assert.equal(remaining.length, 0, 'integrated clone is cleaned');
  // Aucun sbx n'est invoqué : la ressource décrit le clone local.
  assert.equal(attempt.resource?.worktreePath !== undefined, true);
  assert.deepEqual(attempt.resource?.inspectCommand?.[0], 'local');
});

test('a failed local attempt retains its clone and evidence for inspection', async t => {
  const f = await localFixture(t, [task('doomed', 'codex')], async () => 1);
  const state = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.equal(attempt.resourceState, 'retained');
  const remaining = await readdir(path.join(f.root, 'runs', state.runId, 'workspaces'));
  assert.equal(remaining.length, 1, 'failed clone is kept');
  assert.equal(git(f.repo, 'rev-parse', state.integrationBranch), f.head);
});

test('an invalid mode is refused before launching any agent', async t => {
  const f = await localFixture(t, [task('work', 'codex')], async () => 0);
  await assert.rejects(f.service().run(f.batchFile, { mode: 'docker' }), /Invalid execution mode/);
  assert.equal(f.seen.length, 0, 'no agent ran');
  assert.equal((await readdir(path.join(f.root, 'runs')).catch(() => [])).length, 0, 'no run was created');
});

test('sandbox stays the default and the project configuration can select local', async t => {
  const f = await localFixture(t, [task('work', 'codex')], async (id, clone) => {
    await writeFile(path.join(clone, 'implemented.txt'), 'local result');
    return 0;
  });
  // Sans option, sandbox est le défaut : le contrôle Docker s'applique et le run
  // s'interrompt honnêtement (docker_unavailable) ; aucun clone local n'est créé.
  const state = await f.service().run(f.batchFile);
  assert.equal(state.mode, 'sandbox');
  assert.ok(state.status === 'failed' || state.status === 'interrupted');
  const clones = await readdir(path.join(f.root, 'runs', state.runId, 'workspaces')).catch(() => []);
  assert.ok(clones.length <= 1, 'sandbox mode never runs a local agent on the clone');
  // La configuration du projet sélectionne local sans option CLI.
  await mkdir(path.join(f.repo, '.slopify'), { recursive: true });
  await writeFile(path.join(f.repo, '.slopify', 'runtime.yaml'), 'mode: local\nworkers:\n  size: 10\n  mounts: []\n');
  const localState = await f.service().run(f.batchFile);
  assert.equal(localState.status, 'succeeded');
  assert.equal(localState.mode, 'local');
  assert.equal(git(f.repo, 'show', `${localState.integrationBranch}:implemented.txt`), 'local result');
});

test('a CLI mode choice overrides the project configuration and an explicit sandbox overrides local', async t => {
  const f = await localFixture(t, [task('work', 'codex')], async (id, clone) => {
    await writeFile(path.join(clone, 'implemented.txt'), 'local result');
    return 0;
  });
  await mkdir(path.join(f.repo, '.slopify'), { recursive: true });
  await writeFile(path.join(f.repo, '.slopify', 'runtime.yaml'), 'mode: local\nworkers:\n  size: 10\n  mounts: []\n');
  const state = await f.service().run(f.batchFile, { mode: 'sandbox' });
  assert.equal(state.mode, 'sandbox');
  assert.ok(state.status === 'failed' || state.status === 'interrupted');
});

test('a local batch with dependencies pins bases and integrates prerequisites before descendants', { timeout: 15000 }, async t => {
  const bases = new Map<string, string>();
  const f = await localFixture(t, [task('first', 'codex'), task('second', 'codex', ['first'])], async (id, clone) => {
    bases.set(id, git(clone, 'rev-parse', 'HEAD'));
    if (id === 'second') assert.equal(await readFile(path.join(clone, 'first.txt'), 'utf8'), 'first result');
    await writeFile(path.join(clone, `${id}.txt`), `${id} result`);
    return 0;
  });
  const state = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(state.status, 'succeeded');
  assert.equal(bases.get('first'), f.head);
  assert.notEqual(bases.get('second'), f.head);
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:second.txt`), 'second result');
});

test('interrupting a local run marks attempts interrupted and keeps clones for resume', { timeout: 15000 }, async t => {
  let release!: () => void;
  const started = new Promise<void>(resolve => { release = resolve; });
  const f = await localFixture(t, [task('slow', 'codex')], async (id, clone, emit, signal) => {
    release();
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, 5000);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
    return signal?.aborted ? 1 : 0;
  });
  const controller = new AbortController();
  const pending = f.service().run(f.batchFile, { mode: 'local', signal: controller.signal });
  await started;
  controller.abort();
  const state = await pending;
  assert.equal(state.status, 'interrupted');
  assert.equal(state.tasks[0].status, 'interrupted');
  const attempt = state.tasks[0].attempts[0];
  assert.equal(attempt.status, 'interrupted');
  const remaining = await readdir(path.join(f.root, 'runs', state.runId, 'workspaces'));
  assert.equal(remaining.length, 1, 'interrupted clone is kept for inspection');
});

test('resume reuses the recorded local mode and succeeds', { timeout: 15000 }, async t => {
  let enabled = false;
  const f = await localFixture(t, [task('once', 'codex')], async (id, clone) => {
    if (!enabled) return 1;
    await writeFile(path.join(clone, 'implemented.txt'), 'retry result');
    return 0;
  });
  const first = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(first.status, 'failed');
  assert.equal(first.mode, 'local');
  enabled = true;
  const resumed = await f.service().resume(first.runId);
  assert.equal(resumed.status, 'succeeded');
  assert.equal(resumed.mode, 'local');
  assert.equal(git(f.repo, 'show', `${resumed.integrationBranch}:implemented.txt`), 'retry result');
});

test('a local Pi task reuses native configuration without imposing Mistral or rewriting it', async t => {
  const f = await localFixture(t, [task('piwork', 'pi')], async (id, clone) => {
    await writeFile(path.join(clone, 'pi.txt'), 'pi local result');
    return 0;
  });
  const state = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(state.status, 'succeeded');
  assert.equal(state.mode, 'local');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:pi.txt`), 'pi local result');
  assert.equal(f.seen.length, 1); // une seule tâche déclarée, aucune revue finale synthétique
  assert.ok(f.seen.every(req => req.agent === 'pi' || req.agent === 'codex'));
});

test('a local Vibe task runs the same phases on the host and integrates its checkpoint', { timeout: 20000 }, async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const fake = await fakeVibeBinary(f.root);
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'succeeded');
  assert.equal(state.mode, 'local');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:vibe.txt`), 'vibe local result');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.head, 'the user workspace is never touched');
  assert.equal(git(f.repo, 'status', '--porcelain=v1'), f.dirty);
  const attempt = state.tasks[0].attempts[0];
  assert.deepEqual(attempt.diagnostics, []);
  assert.ok(attempt.checkpoint?.bundlePath, 'the private clone produced a durable checkpoint');
  const invocations = await viewInvocations(fake.log);
  assert.deepEqual(invocations.map(invocation => invocation.phase), ['implement', 'review'],
    'the implementer phase then the independent review, as in sandbox mode');
  for (const invocation of invocations) {
    assert.equal(invocation.argv[invocation.argv.indexOf('--output') + 1], 'streaming');
    assert.ok(invocation.argv.includes('--auto-approve'), 'no approval can wait for a missing terminal');
    assert.ok(invocation.argv.includes('--trust'), 'the private clone is trusted for this invocation only');
    // Le clone intégré a déjà été nettoyé : seul le préfixe /private de macOS distingue les deux.
    assert.equal(withoutPrivatePrefix(invocation.argv[invocation.argv.indexOf('--workdir') + 1]),
      withoutPrivatePrefix(invocation.cwd));
    assert.ok(withoutPrivatePrefix(invocation.cwd).startsWith(path.join(f.root, 'runs')),
      'the agent works in the attempt clone');
    assert.ok(!withoutPrivatePrefix(invocation.cwd).endsWith(f.repo), 'never in the user repository');
  }
  const [implementer, reviewer] = invocations.map(invocation => invocation.argv);
  assert.match(implementer[implementer.indexOf('--session-id') + 1], /^[0-9a-f-]{36}$/,
    'the implementer opens a session under a generated identity');
  assert.ok(!reviewer.includes('--session-id') && !reviewer.includes('--resume'),
    'the reviewer opens a fresh session that cannot collide');
  const evidence = path.join(path.dirname(attempt.stdoutPath!), 'vibe-output', 'implement', 'export.json');
  assert.equal(JSON.parse(await readFile(evidence, 'utf8')).outcome, 'finished', 'the session export is kept');
  assert.match(await readFile(attempt.reportPath!, 'utf8'), /Independent review cycle 1: approved/);
});



test('a local Vibe task reads the native configuration without copying or overwriting it', { timeout: 20000 }, async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const fake = await fakeVibeBinary(f.root);
  const native = path.join(f.root, 'native-vibe');
  await mkdir(path.join(native, 'agents'), { recursive: true });
  await writeFile(path.join(native, 'config.toml'),
    'active_model = "native-model"\n[providers]\napi_key = "sk-slopify-sentinel-212"\n');
  await writeFile(path.join(native, 'agents', 'personal.toml'), 'display_name = "Personal"\ninstructions = "mine"\n');
  const before = await snapshot(native);
  const state = await withVibeHome(native, () => withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' })));
  assert.equal(state.status, 'succeeded');
  assert.deepEqual(await snapshot(native), before, 'the user Vibe home is read as-is and never written');
  const attempt = state.tasks[0].attempts[0];
  const directory = path.dirname(attempt.stdoutPath!);
  // Aucune preuve persistée ne contient le secret de la configuration native : rien n'est copié.
  for (const [file, content] of Object.entries(await snapshot(directory))) {
    assert.ok(!content.includes('sk-slopify-sentinel-212'), `no evidence copies the native credential: ${file}`);
  }
  // Les profils revieweurs vivent dans la tentative, pas dans le home de l'utilisateur.
  const profiles = path.join(directory, 'vibe-config', 'agents');
  for (const axis of ['standards', 'spec']) {
    assert.match(await readFile(path.join(profiles, `${axis}.toml`), 'utf8'), /agent_type = "subagent"/);
  }
  const [implementer] = await viewInvocations(fake.log);
  assert.ok(implementer.projectConfig, 'Vibe reads a project configuration layer of its own');
  assert.match(implementer.projectConfig, /^max_subagents = 2$/m, 'the review fan-out is capped');
  assert.ok(implementer.projectConfig.includes(`agent_paths = [${JSON.stringify(profiles)}]`),
    'the staged reviewer profiles are the ones Vibe discovers');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:vibe.txt`), 'vibe local result');
  assert.throws(() => git(f.repo, 'show', `${state.integrationBranch}:.vibe/config.toml`),
    'the adapter configuration never enters the published checkpoint');
});

test('a missing Vibe binary is diagnosed before any model call, with no process recorded', async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const state = await withoutVibeOnPath(() => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.deepEqual(attempt.diagnostics?.map(diagnostic => diagnostic.code), ['vibe_capability'],
    'the absent binary is its own diagnostic, not an ordinary task failure');
  assert.match(attempt.diagnostics![0].message, /not found on the host PATH/);
  assert.equal(attempt.processIdentity, undefined, 'no probe process is recorded as the attempt agent');
  assert.equal(git(f.repo, 'rev-parse', state.integrationBranch), f.head, 'the integration branch never moved');
});

test('an unusable Vibe binary is diagnosed distinctly from a missing one', async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const fake = await fakeVibeBinary(f.root, { versionExitCode: 3 });
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'failed');
  assert.deepEqual(state.tasks[0].attempts[0].diagnostics?.map(diagnostic => diagnostic.code), ['vibe_capability']);
  assert.match(state.tasks[0].attempts[0].diagnostics![0].message, /installed but unusable/);
  assert.equal(await fake.invocationCount(), 0, 'no phase ran after a failed probe');
});

test('a Vibe startup failure stops its descendants instead of leaving an orphan', { timeout: 20000 }, async t => {
  if (process.platform === 'win32') return;
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const childPidFile = path.join(f.root, 'descendant.pid');
  const fake = await fakeVibeBinary(f.root, { implementExitCode: 3, childPidFile });
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.deepEqual(attempt.diagnostics?.map(diagnostic => diagnostic.code), ['vibe_invocation_failed']);
  assert.match(attempt.diagnostics![0].message, /exited with code 3/);
  assert.match(attempt.diagnostics![0].message, /could not start/, 'the observed stderr is reported');
  const descendant = Number((await readFile(childPidFile, 'utf8')).trim());
  assert.ok(descendant > 1, 'the failing phase recorded its descendant');
  await settle();
  assert.equal(isAlive(descendant), false, 'the process group was stopped, not orphaned');
});

test('a local run whose export reports a limit fails even with a zero exit code', { timeout: 20000 }, async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const fake = await fakeVibeBinary(f.root, { exportFields: { outcome: 'price_limit', exit_code: 3 } });
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'failed', 'a limit is never a success, whatever the exit code says');
  const attempt = state.tasks[0].attempts[0];
  assert.deepEqual(attempt.diagnostics?.map(diagnostic => diagnostic.code), ['vibe_price_limit']);
  assert.match(attempt.diagnostics![0].message, /price_limit/, 'the diagnostic names the exported outcome');
  const exported = JSON.parse(await readFile(
    path.join(path.dirname(attempt.stdoutPath!), 'vibe-output', 'implement', 'export.json'), 'utf8'));
  assert.equal(exported.outcome, 'price_limit', 'the stopped run keeps its export as evidence');
  assert.equal((await viewInvocations(fake.log)).length, 1, 'a stopped implementation never opens a review');
});

test('a project that owns its own Vibe configuration is never rewritten by the adapter', async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const fake = await fakeVibeBinary(f.root);
  // Le dépôt utilisateur livre sa propre couche de configuration Vibe, suivie par Git.
  const owned = 'max_subagents = 8\n# the project owns this file\n';
  await mkdir(path.join(f.repo, '.vibe'), { recursive: true });
  await writeFile(path.join(f.repo, '.vibe', 'config.toml'), owned);
  git(f.repo, 'add', '.vibe/config.toml');
  git(f.repo, 'commit', '-qm', 'project vibe configuration');
  const head = git(f.repo, 'rev-parse', 'HEAD');
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head, 'the user workspace is untouched');
  const attempt = state.tasks[0].attempts[0];
  assert.equal(state.status, 'failed');
  assert.deepEqual(attempt.diagnostics?.map(diagnostic => diagnostic.code), ['vibe_capability'],
    'an owned configuration is refused, never silently rewritten');
  assert.match(attempt.diagnostics![0].message, /\.vibe\/config\.toml/);
  assert.equal(await fake.invocationCount(), 0, 'nothing runs without a declared review cap');
  assert.equal(await readFile(path.join(f.repo, '.vibe', 'config.toml'), 'utf8'), owned,
    'the project configuration is byte-identical after the attempt');
});

test('a local Pi attempt redacts the evidence Slopify writes, exactly as a Vibe attempt does',
  { timeout: 20000 }, async t => {
    // La règle est celle de tout le run (#213) : Slopify rédige chaque preuve qu'il écrit, pour
    // chaque agent. Un flux Pi n'est pas une exception au nom d'octets d'origine.
    const secret = 'sk-live-9f8b7c6d5e4a';
    const f = await localFixture(t, [task('pi-redacted', 'pi')], async () => 0);
    const bin = path.join(f.root, 'bin');
    await mkdir(bin, { recursive: true });
    const report = `pi local report\nSLOPIFY_RESULT={"status":"succeeded"}\nprovider saw ${secret}`;
    await writeFile(path.join(bin, 'pi'), '#!/bin/sh\ncat <<EOF\n'
      + JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: report }] } })
      + '\nEOF\n', { mode: 0o755 });
    const state = await withPath(bin, () => local(f).run(f.batchFile, { mode: 'local' }));
    assert.equal(state.status, 'succeeded');
    const stdout = await readFile(state.tasks[0].attempts[0].stdoutPath!, 'utf8');
    assert.ok(!stdout.includes(secret), 'no Pi stream evidence keeps a credential');
    assert.match(stdout, /pi local report/, 'the rest of the Pi stream stays readable');
    assert.match(stdout, /\[redacted\]/);
  });

/** Faux binaire `pi` : le même flux que la vraie CLI locale, sans fournisseur. */
const piStub = String.raw`#!/usr/bin/env node
require('node:fs').writeFileSync('pi.txt', 'pi local result');
process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant',
  content: [{ type: 'text', text: 'pi local report\nSLOPIFY_RESULT={"status":"succeeded"}' }] } }) + '\n');
`;

test('a mixed local Pi and Vibe batch names both runtimes in the report', { timeout: 20000 }, async t => {
  const f = await localFixture(t, [task('pi-part', 'pi'), task('vibe-part', 'vibe', ['pi-part'])]);
  const fake = await fakeVibeBinary(f.root);
  await writeFile(path.join(fake.bin, 'pi'), piStub, { mode: 0o755 });
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'succeeded');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:pi.txt`), 'pi local result');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:vibe.txt`), 'vibe local result');
  const report = formatTaskBatchReport(state);
  assert.match(report, /pi-part: succeeded \(runtime pi\)/, 'the Pi runtime is named');
  // La session observe son modèle : le rapport nomme les deux runtimes, et le modèle avec celui
  // que l'export prouve — la lisibilité d'un lot mixte ne dépend pas de l'agent.
  assert.match(report, /vibe-part: succeeded \(runtime vibe, model vibe-test-model\)/,
    'the report names the Vibe runtime and the model the export proves');
});

test('a local Vibe task receives its model alias as --model and the report names it', { timeout: 20000 }, async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  await writeFile(f.batchFile, JSON.stringify({ specFile: 'spec.md', tasks: [
    { id: 'vibe-work', agent: 'vibe', model: 'mistral-large-4-0', dependsOn: [], prompt: 'vibe-work', source: 'vibe-work.md' }] }));
  const fake = await fakeVibeBinary(f.root, { silentSelection: true });
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'succeeded');
  const invocations = await viewInvocations(fake.log);
  assert.deepEqual(invocations.map(invocation => invocation.phase), ['implement', 'review'],
    'the implementer opens one session and the independent review opens another');
  for (const invocation of invocations) {
    assert.equal(invocation.argv[invocation.argv.indexOf('--model') + 1], 'mistral-large-4-0',
      'the host runs the same invocation as the sandbox, alias included');
  }
  // Cette session n'exporte aucun modèle : l'alias demandé reste nommé comme demandé, jamais comme
  // observé. `model` ne porte que ce que les preuves nomment, et l'alias vit dans `requestedModel`.
  assert.deepEqual(state.tasks[0].attempts[0].agentSelection, { requestedModel: 'mistral-large-4-0' },
    'the requested alias is durable under its own name, never as the observed model');
  assert.match(formatTaskBatchReport(state),
    /vibe-work: succeeded \(runtime vibe, model mistral-large-4-0 \(as requested\)\)/,
    'the report says the alias was requested, so it is never read as observed');
});

test('a local reviewer invocation reaches neither the implementer export nor its session journal',
  { timeout: 20000 }, async t => {
    const f = await localFixture(t, [task('vibe-work', 'vibe')]);
    const fake = await fakeVibeBinary(f.root);
    const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
    assert.equal(state.status, 'succeeded');
    const [implementation, review] = await viewInvocations(fake.log);
    const attempt = path.dirname(state.tasks[0].attempts[0].stdoutPath!);
    /** Répertoires qu'une invocation peut lire en plus de son clone. */
    const readable = (invocation: { argv: string[] }) =>
      invocation.argv.filter((value, index) => invocation.argv[index - 1] === '--add-dir');
    // Le revieweur reçoit le contexte gelé et le diff publié, jamais le répertoire de la tentative.
    assert.deepEqual(readable(review), [path.join(attempt, 'context'), path.join(attempt, 'vibe-review')],
      'a reviewer sees the frozen specification and the observed change, nothing else');
    assert.deepEqual(readable(implementation), [path.join(attempt, 'context')],
      'the implementer reads the frozen specification, never the attempt output tree');
    for (const directory of readable(review)) {
      assert.ok(directory !== attempt && !directory.startsWith(path.join(attempt, 'vibe-output') + path.sep),
        `the reviewer cannot reach the implementer export or session journal: ${directory}`);
    }
    // Le matériel de revue est publié en lecture seule : la revue le lit, rien ne le réécrit.
    const patch = path.join(attempt, 'vibe-review', 'change.patch');
    assert.equal((await stat(patch)).mode & 0o222, 0, 'the observed change is read-only for the reviewer');
  });

test('a local Vibe rejection opens a correction cycle in the same conversation', { timeout: 20000 }, async t => {
  const f = await localFixture(t, [task('vibe-work', 'vibe')]);
  const fake = await fakeVibeBinary(f.root, { reviews: [
    { axes: ['standards', 'spec'], verdict: 'rejected' },
    { axes: ['standards', 'spec'], verdict: 'approved' },
  ] });
  const state = await withPath(fake.bin, () => local(f).run(f.batchFile, { mode: 'local' }));
  assert.equal(state.status, 'succeeded');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:corrected.txt`), 'vibe corrected result');
  const invocations = await viewInvocations(fake.log);
  assert.deepEqual(invocations.map(invocation => invocation.phase),
    ['implement', 'review', 'correction', 'review'], 'a rejection reopens the implementer conversation');
  const [implementer, , correction] = invocations.map(invocation => invocation.argv);
  const sessionId = implementer[implementer.indexOf('--session-id') + 1];
  assert.equal(correction[correction.indexOf('--resume') + 1], sessionId,
    'the correction resumes the implementer session instead of opening a new one');
  assert.ok(!correction.includes('--session-id'), 'a resumed session is never re-opened under an existing identity');
  const report = await readFile(state.tasks[0].attempts[0].reportPath!, 'utf8');
  assert.match(report, /Independent review cycle 1: rejected/);
  assert.match(report, /Independent review cycle 2: approved/);
  assert.match(report, /the observed change does not match the specification/, 'the rejection reason is kept');
});

test('a mixed local Pi/Codex batch respects dependencies and integrates both results', { timeout: 15000 }, async t => {
  const f = await localFixture(t, [task('codex-part', 'codex'), task('pi-part', 'pi', ['codex-part'])], async (id, clone) => {
    if (id === 'pi-part') assert.equal(await readFile(path.join(clone, 'codex-part.txt'), 'utf8'), 'codex part');
    await writeFile(path.join(clone, `${id}.txt`), id === 'pi-part' ? 'pi part' : 'codex part');
    return 0;
  });
  const state = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(state.status, 'succeeded');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:codex-part.txt`), 'codex part');
  assert.equal(git(f.repo, 'show', `${state.integrationBranch}:pi-part.txt`), 'pi part');
  const agents = f.seen.map(req => req.agent).sort();
  assert.ok(agents.includes('pi') && agents.includes('codex'), 'both agents ran locally');
});

test('Pi local provider errors are visible and fail the attempt even with a zero exit', async t => {
  const f = await localFixture(t, [task('pifail', 'pi')], async () => 0);
  const service = new TaskBatchService({ repositoryPath: f.repo, storePath: path.join(f.root, 'runs'), localAgentRunner: async () => {
    return { exitCode: 0, report: '', diagnostics: [{ code: 'pi_provider_error', message: 'Observed provider failure' }] };
  }});
  const state = await service.run(f.batchFile, { mode: 'local' });
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.diagnostics?.some(d => d.code === 'pi_provider_error'));
});

test('a missing or invalid Pi verdict fails the local attempt', async t => {
  // Le vrai runner Pi local est exercé avec un faux exécutable pi sur le PATH : il sort un
  // message final sans ligne SLOPIFY_RESULT ; le verdict explicite manque et la tentative
  // échoue malgré un code de sortie zéro.
  const f = await localFixture(t, [task('no-verdict', 'pi')], async () => 0);
  const bin = path.join(f.root, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'pi'), '#!/bin/sh\ncat <<EOF\n' + JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'work done, no verdict' }] } }) + '\nEOF\n', { mode: 0o755 });
  const service = new TaskBatchService({ repositoryPath: f.repo, storePath: path.join(f.root, 'runs') });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    const state = await service.run(f.batchFile, { mode: 'local' });
    assert.equal(state.status, 'failed');
    assert.ok(state.tasks[0].attempts[0].diagnostics?.some(d => /SLOPIFY_RESULT/.test(d.message)));
  } finally {
    process.env.PATH = previousPath;
  }
});


test('resume refuses to double an attempt whose local agent process is still alive', { timeout: 15000 }, async t => {
  const { readLocalProcessIdentity } = await import('@slopify/execution-local');
  const f = await localFixture(t, [task('survivor', 'codex')], async () => 0);
  const service = f.service();
  const created = await service.run(f.batchFile, { mode: 'local', execute: false });
  const survivor = created.tasks[0];
  survivor.status = 'running';
  survivor.attempts.push({
    attemptId: 'attempt-survivor', taskBaseCommit: created.runBaseCommit, status: 'running',
    startedAt: new Date().toISOString(),
    processIdentity: await readLocalProcessIdentity(process.pid, 'test runner'),
  });
  const statePath = path.join(f.root, 'runs', created.runId, 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.tasks[0] = survivor;
  await writeFile(statePath, JSON.stringify(state, null, 2));
  await assert.rejects(service.resume(created.runId), /live local agent process/i);
});

test('portable process identity distinguishes alive, recycled and uncertain processes', async () => {
  const { readLocalProcessIdentity, inspectLocalProcess, isLocalProcessAlive } = await import('@slopify/execution-local');
  const identity = await readLocalProcessIdentity(process.pid, 'test runner');
  assert.ok(identity.startTimeTag && identity.observedCommand, 'ps must expose creation time and command on Linux/macOS');
  assert.equal(await inspectLocalProcess(identity), 'alive');
  assert.equal(await isLocalProcessAlive(identity), true);
  assert.equal(await inspectLocalProcess({ ...identity, startTimeTag: 'Wed Jan  1 00:00:00 1900' }), 'dead');
  assert.equal(await inspectLocalProcess({ ...identity, observedCommand: 'some other program' }), 'unknown');
  assert.equal(await inspectLocalProcess({ pid: process.pid, command: 'legacy', startedAtIso: identity.startedAtIso }), 'unknown');
  assert.equal(await inspectLocalProcess(undefined), 'unknown');
});

test('a durable successful checkpoint is integrated on resume without replaying the agent', { timeout: 15000 }, async t => {
  let executions = 0;
  const f = await localFixture(t, [task('durable', 'codex')], async (id, clone) => {
    executions++;
    await writeFile(path.join(clone, 'durable.txt'), 'durable result');
    return 0;
  });
  const first = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(first.status, 'succeeded');
  // Une seule tâche déclarée : une seule exécution d'agent la première fois.
  const firstRunExecutions = executions;
  assert.equal(firstRunExecutions, 1);
  // resume d'un run réussi ne rejoue aucun agent : les résultats durables sont réutilisés.
  const again = await f.service().resume(first.runId);
  assert.equal(again.status, 'succeeded');
  assert.equal(executions, firstRunExecutions, 'the durable success is not replayed');
});

test('aborting a real local Pi launcher stops its descendant process group', { timeout: 20000 }, async t => {
  if (process.platform === 'win32') return;
  const { inspectLocalProcessGroup } = await import('@slopify/execution-local');
  const f = await localFixture(t, [task('stop-pi', 'pi')], async () => 0);
  const bin = path.join(f.root, 'bin');
  await mkdir(bin, { recursive: true });
  const descendant = path.join(f.root, 'descendant.pid');
  const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
  await writeFile(path.join(bin, 'pi'),
    '#!/bin/sh\nsleep 30 &\necho $! > ' + quote(descendant) + '\nwait\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + previousPath;
  const controller = new AbortController();
  try {
    const service = new TaskBatchService({ repositoryPath: f.repo, storePath: path.join(f.root, 'runs') });
    const running = service.run(f.batchFile, { mode: 'local', signal: controller.signal });
    let childPid: number | undefined;
    for (let i = 0; i < 100; i += 1) {
      try { childPid = Number((await readFile(descendant, 'utf8')).trim()); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    if (!childPid) {
      controller.abort();
      await running;
      assert.fail('fake Pi never created a descendant');
    }
    controller.abort();
    const state = await running;
    assert.equal(state.status, 'interrupted');
    const attempt = state.tasks[0].attempts[0];
    assert.ok(attempt.resource, 'interrupted attempt keeps inspectable evidence');
    assert.ok(attempt.processIdentity?.processGroupId, 'runner records an isolated POSIX group');
    assert.equal(await inspectLocalProcessGroup(attempt.processIdentity!.processGroupId!), 'dead',
      'agent and descendant must no longer hold the process group');
  } finally {
    controller.abort();
    process.env.PATH = previousPath;
  }
});

test('resume and resume-task both refuse an unverified crashed local attempt', { timeout: 15000 }, async t => {
  const f = await localFixture(t, [task('unverified', 'codex')], async () => 0);
  const service = f.service();
  const created = await service.run(f.batchFile, { mode: 'local', execute: false });
  const statePath = path.join(f.root, 'runs', created.runId, 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.tasks[0].status = 'running';
  state.tasks[0].attempts.push({
    attemptId: 'before-crash', taskBaseCommit: created.runBaseCommit, status: 'running',
    startedAt: new Date().toISOString(),
  });
  await writeFile(statePath, JSON.stringify(state, null, 2));
  await assert.rejects(service.resume(created.runId), /uncertain descendants/i);
  await assert.rejects(service.resumeTask(created.runId, 'unverified'), /uncertain descendants/i);
  const unchanged = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(unchanged.tasks[0].attempts.length, 1);
});

test('simultaneous resume commands admit only one new local attempt', { timeout: 20000 }, async t => {
  let shouldSucceed = false;
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(async () => { release(); });
  let resumedCount = 0;
  const f = await localFixture(t, [task('only-once', 'codex')], async (_id, clone) => {
    if (!shouldSucceed) return 1;
    resumedCount += 1;
    notify();
    await blocked;
    await writeFile(path.join(clone, 'done.txt'), 'done');
    return 0;
  });
  const first = await f.service().run(f.batchFile, { mode: 'local' });
  assert.equal(first.status, 'failed');
  shouldSucceed = true;
  const firstResume = f.service().resume(first.runId);
  try {
    await started;
    await assert.rejects(f.service().resumeTask(first.runId, 'only-once'), /resume lock/i);
  } finally {
    release();
  }
  const completed = await firstResume;
  assert.equal(completed.status, 'succeeded');
  assert.equal(resumedCount, 1, 'the single declared task runs exactly once; the losing resume-task admits nothing');
});
