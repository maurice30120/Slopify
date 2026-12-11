import { TaskBatchService } from './taskBatchTestService.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { SubprocessExecutor } from '@slopify/execution';
import { TaskBatchValidationError, formatTaskBatchReport, taskBatchReport } from '@slopify/task-batches';

const ASSISTANT = (text: string) => JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] });
/** Une entrée `agent_result` du flux : la preuve de repli qu'un axe a réellement tourné. */
const AGENT_RESULT = (axis: string) => JSON.stringify({ type: 'agent_result', agent_path: `/root/${axis}`,
  child_session_id: `${axis}-child`, outcome: 'completed', message: null, output: `${axis} review` });
const APPROVED = `${AGENT_RESULT('standards')}\n${AGENT_RESULT('spec')}\n${ASSISTANT('approved\nSLOPIFY_RESULT={"status":"succeeded"}')}\n`;
const REJECTED = `${AGENT_RESULT('standards')}\n${AGENT_RESULT('spec')}\n${ASSISTANT('rejected\nSLOPIFY_RESULT={"status":"failed","reason":"the standard was not applied"}')}\n`;

interface FakeVibe {
  /** Issue écrite dans l'export de la phase implémenteur ; `finished` par défaut. */
  outcome?: string;
  /** Code de sortie du processus, indépendant de l'issue exportée : Vibe peut sortir à zéro. */
  exitCode?: number;
  /** Nombre de revues qui rejettent avant une approbation, donc de cycles de correction. */
  rejections?: number;
  /** Modèle et niveau de raisonnement effectifs, tels que la session les a réellement enregistrés. */
  session?: { model?: string; reasoningEffort?: string };
  /** Le résumé d'index de session n'est pas écrit du tout. */
  noListingSummary?: boolean;
}

/** Faux `sbx` : inventaire, création, deux phases headless Vibe et copies entrantes/sortantes. */
async function fixture(t: { after(fn: () => Promise<void>): void }, options: FakeVibe = {}, budgets?: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-vibe-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'host');
  execFileSync('git', ['init', '-q', repo]);
  await mkdir(path.join(repo, '.slopify'), { recursive: true });
  await writeFile(path.join(repo, '.slopify', 'runtime.yaml'),
    ['workers:', '  size: 10', '  lifecycle: recreate', '  mounts: []', ...(budgets ? [budgets] : []), ''].join('\n'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repo, 'base.txt'), 'committed base');
  git('add', '.');
  git('commit', '-qm', 'base');
  const skills = path.join(root, 'skills');
  for (const skill of ['implement', 'tdd', 'code-review']) {
    await mkdir(path.join(skills, skill), { recursive: true });
    await writeFile(path.join(skills, skill, 'SKILL.md'), `# ${skill}`);
  }
  await writeFile(path.join(root, 'spec.md'), '# Approved full specification');
  const batchFile = path.join(root, 'batch.json');
  const storePath = path.join(root, 'runs');

  /** Invocations headless observées, dans l'ordre. */
  const vibes: string[][] = [];
  const sandboxes = new Map<string, string>();
  /** Chemins conteneur matérialisés par la copie entrante, et leur origine hôte. */
  const containers = new Map<string, string>();
  let owned = '';
  let reviews = 0;

  const execute: SubprocessExecutor = async request => {
    if (request.command === 'git') {
      const result = spawnSync('git', request.args, { cwd: request.cwd, encoding: 'utf8' });
      return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    }
    const a = request.args;
    const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
    if (a[0] === 'version') return ok('sbx 0.47.0');
    if (a.includes('--help')) return ok('--clone --skills --json policy init');
    if (a[0] === 'policy') return ok('{"initialized":true}');
    if (a[0] === 'skills') return ok(JSON.stringify({ store: skills, skills: ['implement', 'tdd', 'code-review'] }));
    if (a[0] === 'kit') return ok('{}');
    if (a[0] === 'ls') return ok('[]');
    if (a[0] === 'rm') return ok();
    if (a[0] === 'create') {
      const name = a[a.indexOf('--name') + 1];
      owned = path.join(root, name);
      execFileSync('git', ['clone', '-q', request.cwd, owned]);
      execFileSync('git', ['-C', request.cwd, 'remote', 'add', `sandbox-${name}`, owned]);
      sandboxes.set(name, owned);
      return ok();
    }
    if (a[0] === 'cp') {
      if (a[1].includes(':')) {
        const host = containers.get(a[1].slice(a[1].indexOf(':') + 1));
        assert.ok(host, `the adapter copies out a directory it materialised: ${a[1]}`);
        await cp(host, a[2], { recursive: true });
        return ok();
      }
      containers.set(a[2].slice(a[2].indexOf(':') + 1), a[1]);
      return ok();
    }
    if (a[0] === 'exec') {
      const gitIndex = a.indexOf('git');
      if (gitIndex >= 0) {
        const result = spawnSync('git', a.slice(gitIndex + 1), { cwd: sandboxes.get(a[a.indexOf('-w') + 1]) ?? owned, encoding: 'utf8' });
        return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
      }
      if (a.includes('mkdir')) {
        for (const directory of a.slice(a.indexOf('mkdir') + 2)) {
          const host = path.join(root, 'container', path.basename(directory));
          containers.set(directory, host);
          await mkdir(host, { recursive: true });
        }
        return ok();
      }
      // La sonde de capacité et l'installation des profils ne touchent aucun modèle.
      if (a.some(value => value.includes('vibe --version'))) return ok('vibe 3.2.3\n');
      if (a.some(value => value.includes('home='))) return ok();
      if (a.includes('vibe')) {
        vibes.push(a);
        const resuming = a.includes('--resume');
        const reviewing = !resuming && !a.includes('--session-id');
        const sessionId = resuming ? a[a.indexOf('--resume') + 1]
          : reviewing ? randomUUID() : a[a.indexOf('--session-id') + 1];
        const output = containers.get(a[a.indexOf('--output-dir') + 1])!;
        await mkdir(path.join(output, 'session'), { recursive: true });
        const outcome = reviewing ? 'finished' : options.outcome ?? 'finished';
        const exitCode = options.exitCode ?? (outcome === 'finished' ? 0 : 3);
        // La complétude d'une revue ne se lit que dans l'export : les deux axes y sont nommés.
        const subagents = reviewing ? ['standards', 'spec'].map(axis => ({ session_id: `${axis}-child`,
          parent_session_id: sessionId, root_session_id: sessionId, agent_name: axis, agent_type: 'subagent',
          status: 'idle', journal_dir: null })) : undefined;
        await writeFile(path.join(output, 'export.json'), JSON.stringify({ schema_version: 1, outcome,
          session_id: sessionId, exit_code: exitCode, ...(subagents ? { subagents } : {}),
          config: { active_model: options.session?.model ?? 'device-default' } }));
        if (!options.noListingSummary) {
          await writeFile(path.join(output, 'session', 'listing-summary.json'), JSON.stringify({ session: { session_id: sessionId },
            metadata: { cwd: '/workspace', active_model: options.session?.model ?? 'device-default',
              ...(options.session?.reasoningEffort ? { reasoning_effort: options.session.reasoningEffort } : {}) } }));
        }
        if (reviewing) reviews++;
        const rejecting = reviewing && reviews <= (options.rejections ?? 0);
        const stream = outcome === 'finished'
          ? reviewing ? (rejecting ? REJECTED : APPROVED) : `${ASSISTANT('implemented and committed\nSLOPIFY_RESULT={"status":"succeeded"}')}\n`
          : JSON.stringify({ type: 'notice', level: 'warning', message: `stopped on ${outcome}`, detail: { kind: 'budget' } }) + '\n';
        return { exitCode, stdout: stream,
          stderr: exitCode === 0 ? '' : 'vibe: the run stopped on a declared limit\n' };
      }
      return ok();
    }
    throw new Error(`Unhandled sbx ${a.join(' ')}`);
  };

  const service = (path?: string) => new TaskBatchService({ repositoryPath: repo, storePath: path ?? storePath, subprocessExecutor: execute });
  const task = (extra: Record<string, unknown> = {}) => ({ id: 'vibe-work', prompt: 'Implement the ticket', agent: 'vibe', source: '01.md', dependsOn: [], ...extra });
  const run = async (extra: Record<string, unknown> = {}, batchExtra: Record<string, unknown> = {}) => {
    await writeFile(batchFile, JSON.stringify({ specFile: 'spec.md', tasks: [task(extra)], ...batchExtra }));
    return (await service()).run(batchFile);
  };
  return { root, repo, skills, batchFile, storePath, service, execute, vibes, git, task, run };
}

test('a Vibe task honours its effort as the reasoning level of every new session', async t => {
  const f = await fixture(t);
  const state = await f.run({ effort: 'high' });
  assert.equal(state.status, 'succeeded');
  assert.equal(state.tasks[0].effort, 'high', 'the manifest keeps the effort it was given');
  const implementer = f.vibes[0];
  assert.equal(implementer[implementer.indexOf('--thinking') + 1], 'high', 'the implementer opens its session at the task effort');
  const reviewer = f.vibes[1];
  assert.equal(reviewer[reviewer.indexOf('--thinking') + 1], 'high', 'a reviewer session is new, so it can take the level');
});

test('a folded effort reaches the agent through the whole chain', async t => {
  // `minimal` n'existe pas chez Vibe : la traduction se prouve ici de bout en bout, du manifeste
  // jusqu'à l'invocation, et la table complète est couverte par l'adaptateur.
  const f = await fixture(t);
  const state = await f.run({ effort: 'minimal' });
  assert.equal(state.status, 'succeeded');
  assert.equal(f.vibes[0][f.vibes[0].indexOf('--thinking') + 1], 'low', 'minimal becomes low');
});

test('a Vibe task without an explicit effort keeps the default session behaviour', async t => {
  const f = await fixture(t);
  const state = await f.run();
  assert.equal(state.status, 'succeeded');
  assert.equal(state.tasks[0].effort, undefined);
  for (const invocation of f.vibes) assert.ok(!invocation.includes('--thinking'), 'no level is invented');
});

test('a correction cycle resumes the closed session instead of reopening it at another level', async t => {
  const f = await fixture(t, { rejections: 1 });
  const state = await f.run({ effort: 'high' });
  assert.equal(state.status, 'succeeded');
  const correction = f.vibes.find(invocation => invocation.includes('--resume'));
  assert.ok(correction, 'a rejection opens a correction in the implementer conversation');
  assert.ok(!correction.includes('--thinking'),
    'Vibe applies --thinking to new sessions only: the level is fixed when the session opens');
  assert.equal(f.vibes[0][f.vibes[0].indexOf('--thinking') + 1], 'high', 'the level that opened the session still holds');
});

const BUDGETS = ['budgets:', '  turns: 12', '  tokens: 90000', '  priceUsd: 2.5', '  durationSeconds: 600'].join('\n');

test('the four run budgets are frozen in the run configuration and applied to every Vibe invocation', async t => {
  const declared = { turns: 12, tokens: 90000, priceUsd: 2.5, durationSeconds: 600 };
  const f = await fixture(t, {}, BUDGETS);
  const state = await f.run({ effort: 'high' });
  assert.equal(state.status, 'succeeded');
  assert.deepEqual(state.budgets, declared, 'the caps that applied are part of the run state');
  for (const invocation of f.vibes) {
    assert.equal(invocation[invocation.indexOf('--max-turns') + 1], '12', 'turns');
    assert.equal(invocation[invocation.indexOf('--max-tokens') + 1], '90000', 'tokens');
    assert.equal(invocation[invocation.indexOf('--max-price') + 1], '2.5', 'price');
    assert.equal(invocation[invocation.indexOf('--time-limit') + 1], '600', 'duration');
  }
  const text = formatTaskBatchReport(state);
  assert.match(text, /Run budgets \(declared once in \.slopify\/runtime\.yaml/);
  assert.match(text, /^\s+turns: 12$/m);
  assert.match(text, /^\s+tokens: 90000$/m);
  assert.match(text, /^\s+price: 2\.5 USD$/m);
  assert.match(text, /^\s+duration: 600 s$/m);
  assert.deepEqual(taskBatchReport(state).budgets, declared, 'the machine-readable report names the same caps');
});

test('a run that declares no budget passes no cap to the agent', async t => {
  const f = await fixture(t);
  const state = await f.run();
  assert.equal(state.status, 'succeeded');
  assert.equal(state.budgets, undefined);
  for (const invocation of f.vibes) {
    for (const flag of ['--max-turns', '--max-tokens', '--max-price', '--time-limit']) {
      assert.ok(!invocation.includes(flag), `no invented ${flag}`);
    }
  }
  assert.doesNotMatch(formatTaskBatchReport(state), /Run budgets/);
});

test('an unusable budget block is refused before any run is created', async t => {
  for (const block of ['budgets:\n  turns: 0', 'budgets:\n  tokens: -5', 'budgets:\n  priceUsd: "cheap"']) {
    const f = await fixture(t, {}, block);
    await assert.rejects(f.run(), (error: unknown) => {
      assert.ok(error instanceof TaskBatchValidationError, `refused: ${block}`);
      assert.equal(error.diagnostics[0].code, 'invalid_runtime_config');
      assert.equal(error.diagnostics[0].path, '.slopify/runtime.yaml');
      return true;
    });
    await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
  }
});

test('each budget overrun keeps its own diagnostic and its durable state, never a success', async t => {
  for (const [outcome, code] of [['turn_limit', 'vibe_turn_limit'], ['token_limit', 'vibe_token_limit'],
    ['price_limit', 'vibe_price_limit'], ['deadline', 'vibe_deadline'], ['terminated', 'vibe_cancelled']] as const) {
    const f = await fixture(t, { outcome }, BUDGETS);
    const state = await f.run();
    assert.equal(state.status, 'failed', `${outcome} is never a success`);
    const attempt = state.tasks[0].attempts[0];
    assert.equal(attempt.status, 'failed', `${outcome} leaves a durable failed attempt`);
    assert.equal(attempt.exitCode, 3, `${outcome} is an observable stop, not an ordinary failure`);
    assert.deepEqual(attempt.diagnostics?.map(diagnostic => diagnostic.code), [code], `${outcome} has its own code`);
    assert.match(attempt.diagnostics![0].message, new RegExp(outcome), 'the diagnostic names the exported outcome');
    // La preuve brute de l'arrêt reste copiée sous la tentative, avec l'issue qui l'explique.
    const evidence = path.join(f.storePath, state.runId, 'attempts', attempt.attemptId, 'vibe-output', 'implement', 'export.json');
    assert.equal(JSON.parse(await readFile(evidence, 'utf8')).outcome, outcome, 'the stopped run keeps its export');
    assert.match(formatTaskBatchReport(state), new RegExp(code), 'the operator report names the same cause');
  }
});

test('a limit outcome reported with exit code zero still fails with its own diagnostic', async t => {
  // Vibe peut écrire un arrêt sur plafond et sortir à zéro : l'export fait foi, jamais le code de
  // sortie. Un prix épuisé ou des tours épuisés ne sont jamais un succès (#211 AC3).
  for (const [outcome, code] of [['turn_limit', 'vibe_turn_limit'], ['price_limit', 'vibe_price_limit']] as const) {
    const f = await fixture(t, { outcome, exitCode: 0 }, BUDGETS);
    const state = await f.run();
    assert.equal(state.status, 'failed', `${outcome} is never a success, even from a zero exit`);
    const attempt = state.tasks[0].attempts[0];
    assert.equal(attempt.status, 'failed', `${outcome} leaves a durable failed attempt`);
    assert.deepEqual(attempt.diagnostics?.map(diagnostic => diagnostic.code), [code], `${outcome} has its own code`);
    assert.match(attempt.diagnostics![0].message, new RegExp(outcome), 'the diagnostic names the exported outcome');
    assert.equal(f.vibes.length, 1, 'a stopped run never opens a review');
    const evidence = path.join(f.storePath, state.runId, 'attempts', attempt.attemptId, 'vibe-output', 'implement', 'export.json');
    assert.equal(JSON.parse(await readFile(evidence, 'utf8')).outcome, outcome, 'the stopped run keeps its export');
  }
});

test('the effective model and reasoning level are read back from the export into the run state', async t => {
  // La session a réellement tourné en `max` alors que la tâche demandait `low` : la valeur
  // persistée doit être celle que l'export prouve, jamais celle qu'on a déduite de l'effort.
  const f = await fixture(t, { session: { model: 'mistral-large-4-0', reasoningEffort: 'max' } });
  const state = await f.run({ effort: 'low' });
  assert.equal(state.status, 'succeeded');
  assert.deepEqual(state.tasks[0].attempts[0].agentSelection,
    { model: 'mistral-large-4-0', reasoningEffort: 'max', source: 'export' });
  const durable = JSON.parse(await readFile(path.join(f.storePath, state.runId, 'state.json'), 'utf8'));
  assert.deepEqual(durable.tasks[0].attempts[0].agentSelection,
    { model: 'mistral-large-4-0', reasoningEffort: 'max', source: 'export' },
    'the run state names the selection, so it survives the process');
  const text = formatTaskBatchReport(state);
  assert.match(text, /vibe-work: succeeded \(runtime vibe, model mistral-large-4-0, effort low\)/,
    'the report names the runtime and the model that served');
  assert.match(text, /Agent selection: reasoning max \(observed in the export\)/,
    'the level that served keeps its provenance, without repeating the model');
});

test('an export that proves no reasoning level names the requested one instead', async t => {
  const f = await fixture(t, { noListingSummary: true });
  const state = await f.run({ effort: 'low' });
  assert.equal(state.status, 'succeeded');
  assert.deepEqual(state.tasks[0].attempts[0].agentSelection,
    { model: 'device-default', reasoningEffort: 'low', source: 'requested' },
    'an unobserved level is named as requested, not passed off as observed');
});
