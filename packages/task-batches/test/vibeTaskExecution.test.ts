import { TaskBatchService } from './taskBatchTestService.js';
import assert from 'node:assert/strict';
import { configureRecreatedWorkers } from './recreatedWorkerFixture.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { SubprocessExecutor, SubprocessResult } from '@slopify/execution';
import { formatTaskBatchReport } from '@slopify/task-batches';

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
  /** Revues successives ; la dernière est rejouée quand la boucle en demande davantage. */
  reviews?: readonly FakeReview[];
  /** Le revieweur réutilise l'identité de l'implémenteur au lieu d'ouvrir une session neuve. */
  reviewSession?: 'implementer';
  /** Alias que Vibe refuse avant tout appel modèle, exactement comme la CLI le fait. */
  unknownModel?: string;
}

/** Une revue indépendante simulée : ce que la session revieweur prouve et le verdict qu'elle rend. */
interface FakeReview {
  /** Axes nommés par l'export de session du revieweur : la source primaire de complétude. */
  axes?: readonly string[];
  /** Axes nommés par le seul flux, export muet : la source de repli. */
  streamAxes?: readonly string[];
  /** Verdict rendu ; `invalid` n'écrit aucun verdict exploitable. */
  verdict?: 'approved' | 'rejected' | 'invalid';
  reason?: string;
}

/** Une entrée `agent_result` du flux : la preuve de repli qu'un axe a réellement tourné. */
function agentResult(axis: string): string {
  return JSON.stringify({ type: 'agent_result', agent_path: `/root/${axis}`, child_session_id: `${axis}-child`,
    outcome: 'completed', message: null, output: `${axis} review output` });
}

/** La revue du cycle demandé ; la dernière déclarée est rejouée au-delà. */
function reviewAt(reviews: readonly FakeReview[] | undefined, cycle: number): FakeReview {
  if (!reviews?.length) return {};
  return reviews[Math.min(cycle, reviews.length - 1)];
}

/** Le flux d'une session revieweur : ses délégations observées puis son verdict unique. */
function reviewStream(review: FakeReview): string {
  const lines = (review.streamAxes ??review.axes ?? ['standards', 'spec']).map(agentResult);
  if (review.verdict === 'invalid') lines.push(message('assistant', 'Reviewed.\nSLOPIFY_RESULT={"status":"done"}'));
  else if (review.verdict === 'rejected') lines.push(message('assistant',
    `Rejected.\nSLOPIFY_RESULT=${JSON.stringify({ status: 'failed', reason: review.reason ?? 'standards breach' })}`));
  else lines.push(message('assistant', 'Approved.\nSLOPIFY_RESULT={"status":"succeeded"}'));
  return lines.join('\n') + '\n';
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
  /** Identités de session observées pour les revieweurs, dans l'ordre des cycles. */
  const reviewSessions: string[] = [];
  let reviewCount = 0;
  /** Dernière identité d'implémenteur observée, pour simuler une revue non neuve. */
  let implementationSession: string | undefined;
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
    // La destruction du bac à sable rend une trace qui peut citer une ressource : elle est écrite
    // dans le journal de commandes, donc rédigée comme le reste des preuves de la tentative.
    if (a[0] === 'rm') { removed = true; return { exitCode: 0, stdout: '', stderr: `rm: released the sandbox holding ${SENTINEL_KEY}\n` }; }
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
        // Vibe refuse un alias inconnu au démarrage : rien n'est écrit dans le répertoire de sortie.
        const requestedModel = a.includes('--model') ? a[a.indexOf('--model') + 1] : undefined;
        if (options.unknownModel !== undefined && requestedModel === options.unknownModel) {
          return { exitCode: 1, stdout: '', stderr: 'Reading API keys from the macOS Keychain '
            + '(set them as environment variables to skip this)\n'
            + `Error: Unknown model: ${requestedModel}. Available: codestal-mini-2, deepseek-v4-1-flash-1017,\n`
            + 'devstral-small, local\n' };
        }
        // Une session revieweur est neuve : ni `--session-id` ni `--resume`. La chaîne implémenteur
        // démarre sous un identifiant généré puis le reprend à chaque correction.
        const resuming = a.includes('--resume');
        const reviewing = !resuming && !a.includes('--session-id');
        if (!reviewing && !resuming) implementationSession = a[a.indexOf('--session-id') + 1];
        const sessionId = resuming ? a[a.indexOf('--resume') + 1]
          : reviewing ? (options.reviewSession === 'implementer' ? implementationSession! : randomUUID())
            : a[a.indexOf('--session-id') + 1];
        const promptFile = containerPaths.get(a[a.indexOf('--prompt-file') + 1]);
        assert.ok(promptFile, 'the phase prompt is staged inside the sandbox');
        if (!reviewing && !resuming) {
          assert.equal(await readFile(promptFile, 'utf8'), prompt, 'the first implementer phase keeps the ticket prompt verbatim');
        }
        const systemPromptFile = containerPaths.get(a[a.indexOf('--system-prompt-file') + 1]);
        assert.ok(systemPromptFile, 'the role prompt is staged inside the sandbox');
        assert.match(await readFile(systemPromptFile, 'utf8'), /SLOPIFY_RESULT=/);
        const outputDirectory = containerPaths.get(a[a.indexOf('--output-dir') + 1]);
        assert.ok(outputDirectory, 'the export directory exists inside the sandbox');
        const review = reviewing ? reviewAt(options.reviews, reviewCount++) : undefined;
        if (reviewing) reviewSessions.push(sessionId);
        const axes = review?.axes ?? (reviewing ? ['standards', 'spec'] : []);
        await writeFile(path.join(outputDirectory, 'export.json'), JSON.stringify({
          schema_version: 1, vibe_version: '3.2.3', outcome: options.exitCode ? 'infrastructure_failure' : 'finished',
          stop_reason: null, error: options.exitCode ? { message: 'model API unavailable', code: 'provider_error' } : null,
          session_id: reviewing ? sessionId : (options.contradictSession ?? sessionId),
          ...(axes.length ? { subagents: axes.map(axis => ({ session_id: `${axis}-child`, parent_session_id: sessionId,
            root_session_id: sessionId, agent_name: axis, agent_type: 'subagent', status: 'idle', journal_dir: null })) } : {}),
          usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 0, total_tokens: 12 },
          cost_usd: 0.01, steps: 2, journal_dir: 'session',
          started_at: '2026-12-11T11:55:12.313934Z', ended_at: '2026-12-11T11:55:16.784104Z',
          limits: { max_turns: null, max_price: null, max_tokens: null, time_limit_s: null },
          exit_code: options.exitCode ?? 0,
        }, null, 2));
        await mkdir(path.join(outputDirectory, 'session', 'journal'), { recursive: true });
        await writeFile(path.join(outputDirectory, 'session', 'meta.json'), JSON.stringify({ session_id: sessionId }));
        await writeFile(path.join(outputDirectory, 'session', 'journal', '0000000000000001.jsonl'), '{"type":"projection_delta"}\n');
        if (!reviewing) await writeFile(path.join(cwd, 'implemented.txt'), 'vibe implementation result');
        const stdout = reviewing ? reviewStream(review ?? {}) : (options.stream ?? succeeded);
        request.onOutput?.('stdout', stdout);
        return { exitCode: options.exitCode ?? 0, stdout, stderr: options.exitCode ? 'vibe: the run stopped\n' : '' };
      }
      return ok();
    }
    throw new Error(`Unhandled sbx ${a.join(' ')}`);
  };
  const service = () => new TaskBatchService({ repositoryPath: repo, storePath: path.join(root, 'runs'), subprocessExecutor: execute });
  return { root, repo, head, skills, batchFile, prompt, calls, execute, service, launched, sandboxes, reviewSessions,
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
  // La chaîne implémenteur ouvre la tentative ; la revue indépendante la suit.
  const invocation = f.launched[0];
  assert.equal(invocation[invocation.indexOf('--output') + 1], 'streaming');
  assert.equal(invocation[invocation.indexOf('--workdir') + 1], workspace, 'the headless run executes in the attempt clone');
  assert.ok(invocation.includes('--auto-approve'), 'a headless run never waits on a TTY');
  assert.ok(invocation.includes('--trust'));
  assert.match(invocation[invocation.indexOf('--session-id') + 1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const exportPath = path.join(directory, 'vibe-output', 'implement', 'export.json');
  const exported = JSON.parse(await readFile(exportPath, 'utf8'));
  assert.equal(exported.session_id, invocation[invocation.indexOf('--session-id') + 1],
    'the generated session id is the durable identity');
  assert.equal(exported.outcome, 'finished');
  assert.ok(isRestrictive((await stat(exportPath)).mode), 'exported evidence stays private');
  const journal = path.join(directory, 'vibe-output', 'implement', 'session', 'journal', '0000000000000001.jsonl');
  assert.ok(isRestrictive((await stat(journal)).mode));
  assert.ok(isRestrictive((await stat(path.join(directory, 'vibe-output', 'implement', 'session'))).mode));

  for (const file of await evidenceFiles(directory)) {
    assert.ok(!(await readFile(file, 'utf8')).includes(SENTINEL_KEY), `no clear credential in evidence: ${file}`);
  }
  assert.equal(f.calls.some(a => a.some(value => value.includes(SENTINEL_KEY))), false,
    'the credential never travels on a command line');
});

test('a Vibe task opens every new session on its model alias, and a correction keeps its own', async t => {
  const f = await fixture(t, { reviews: [{ verdict: 'rejected' }, { axes: ['standards', 'spec'] }] });
  await writeFile(f.batchFile, JSON.stringify({
    specFile: 'spec.md',
    tasks: [{ id: 'vibe-work', prompt: f.prompt, agent: 'vibe', model: 'mistral-large-4-0', effort: 'high', source: '01.md', dependsOn: [] }],
  }));
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'succeeded');
  assert.equal(state.tasks[0].model, 'mistral-large-4-0', 'the manifest keeps the alias the task declared');
  assert.deepEqual(f.launched.map(argv => argv.includes('--resume') ? 'correction'
    : argv.includes('--session-id') ? 'implement' : 'review'),
  ['implement', 'review', 'correction', 'review'], 'a rejection reopens the conversation, then a fresh review');
  for (const invocation of f.launched.filter(argv => !argv.includes('--resume'))) {
    assert.equal(invocation[invocation.indexOf('--model') + 1], 'mistral-large-4-0',
      'each new session is opened on the declared alias');
  }
  const correction = f.launched.find(argv => argv.includes('--resume'))!;
  assert.ok(!correction.includes('--model'),
    'Vibe applies --model to new sessions only: the correction keeps the model its session started with');
});

test('an unknown model alias fails the attempt by naming the alias and the aliases Vibe accepts', async t => {
  // Un alias Vibe porte des points : le diagnostic doit le nommer en entier, pas le tronquer.
  const f = await fixture(t, { unknownModel: 'mistral-medium-3.6' });
  await writeFile(f.batchFile, JSON.stringify({
    specFile: 'spec.md',
    tasks: [{ id: 'vibe-work', prompt: f.prompt, agent: 'vibe', model: 'mistral-medium-3.6', source: '01.md', dependsOn: [] }],
  }));
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed', 'an alias Vibe does not know is never a silent fallback');
  const attempt = state.tasks[0].attempts[0];
  assert.equal(attempt.exitCode, 1, 'the attempt keeps the exit code Vibe produced');
  assert.deepEqual(attempt.diagnostics?.map(diagnostic => diagnostic.code), ['vibe_unknown_model']);
  const [diagnostic] = attempt.diagnostics!;
  assert.match(diagnostic.message, /"mistral-medium-3\.6"/, 'the diagnostic names the whole alias it refused');
  assert.match(diagnostic.message,
    /Available: codestal-mini-2, deepseek-v4-1-flash-1017, devstral-small, local\./,
    'the alias list is forwarded from Vibe verbatim, never invented');
  assert.match(formatTaskBatchReport(state), /vibe_unknown_model/, 'the operator report names the same cause');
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
  assert.ok(await readFile(path.join(path.dirname(attempt.stdoutPath!), 'vibe-output', 'implement', 'export.json'), 'utf8'),
    'the contradicting export is still preserved as evidence');
  assert.equal(f.launched.length, 1, 'the contradiction stops the attempt before any review');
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

/** Le fichier normalisé des revues d'une tentative, et son contenu. */
async function reviewEvidence(directory: string) {
  const file = path.join(directory, 'vibe-review-results.json');
  return { file, content: JSON.parse(await readFile(file, 'utf8')) };
}

/** Une invocation qui ouvre une session neuve : ni `--session-id` ni `--resume`. */
const isFreshSession = (args: string[]) => !args.includes('--session-id') && !args.includes('--resume');

test('an approved two-axis review publishes the task from a fresh reviewer session', async t => {
  const f = await fixture(t);
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'succeeded');
  const attempt = state.tasks[0].attempts[0];
  const directory = path.dirname(attempt.stdoutPath!);
  assert.equal(f.launched.length, 2, 'one implementer phase, then one independent review');
  const [implementation, review] = f.launched;
  assert.ok(implementation.includes('--session-id'), 'the implementer chain starts under a generated identity');
  assert.ok(isFreshSession(review), 'the reviewer opens a new session and never resumes the implementer one');
  assert.notEqual(review[review.indexOf('--prompt-file') + 1], implementation[implementation.indexOf('--prompt-file') + 1],
    'nothing of the implementer conversation is handed to the reviewer');

  const evidence = (await reviewEvidence(directory)).content;
  assert.equal(evidence.implementerSessionId, implementation[implementation.indexOf('--session-id') + 1]);
  assert.equal(evidence.cycles.length, 1);
  assert.deepEqual(evidence.cycles[0].axes, { standards: true, spec: true });
  assert.equal(evidence.cycles[0].axesSource, 'export', 'the session export is the completeness source');
  assert.equal(evidence.cycles[0].adjudication, 'approved');
  assert.equal(evidence.cycles[0].reviewerSessionId, f.reviewSessions[0]);
  assert.notEqual(evidence.cycles[0].reviewerSessionId, evidence.implementerSessionId,
    'a review never shares the implementer session');
  assert.equal((await stat((await reviewEvidence(directory)).file)).mode & 0o077, 0, 'review evidence stays private');
  const reviewerExport = JSON.parse(await readFile(path.join(directory, 'vibe-output', 'review-1', 'export.json'), 'utf8'));
  assert.equal(reviewerExport.session_id, f.reviewSessions[0], 'the observable reviewer identity is durable');
});

test('a stream-only claim of completeness is refused: the export is the only proof', async t => {
  // La forme de sous-agent du flux n'est pas vérifiée (`docs/vibe-stream-schema.md`) : une revue
  // qui ne nomme ses deux axes que dans son flux ne prouve rien, même avec un exit code zéro.
  const f = await fixture(t, { reviews: [{ axes: [], streamAxes: ['standards', 'spec'] }] });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.diagnostics?.some(diagnostic => diagnostic.code === 'vibe_review_incomplete'),
    'a silent export is an unproven review, never an approval');
  assert.equal(git(f.repo, 'rev-parse', state.integrationBranch), f.head, 'no checkpoint is published');
  const evidence = (await reviewEvidence(path.dirname(attempt.stdoutPath!))).content;
  assert.equal(evidence.cycles[0].axesSource, undefined, 'no completeness source is ever claimed from the stream');
  assert.deepEqual(evidence.cycles[0].axes, { standards: false, spec: false });
});

test('an approval with no observed axis is refused with its own diagnostic', async t => {
  const f = await fixture(t, { reviews: [{ axes: [], streamAxes: [] }] });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.diagnostics?.some(diagnostic => diagnostic.code === 'vibe_review_incomplete'),
    'a missing axis is not a rejection: it has its own code');
  assert.equal(f.launched.length, 2, 'an unproven approval opens no correction');
  assert.equal(git(f.repo, 'rev-parse', state.integrationBranch), f.head, 'no checkpoint is published');
});

test('a review that reuses the implementer session is refused as a non-fresh review', async t => {
  const f = await fixture(t, { reviewSession: 'implementer' });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  assert.ok(state.tasks[0].attempts[0].diagnostics?.some(diagnostic => diagnostic.code === 'vibe_review_not_fresh'));
});

test('a rejection opens a correction cycle in the implementer session, then a fresh review', async t => {
  const f = await fixture(t, { reviews: [{ verdict: 'rejected', reason: 'standards breach: no doc comment' }, {}] });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'succeeded');
  assert.equal(f.launched.length, 4, 'implementation, review, correction, fresh review');
  const [implementation, firstReview, correction, secondReview] = f.launched;
  const identity = implementation[implementation.indexOf('--session-id') + 1];
  assert.equal(correction[correction.indexOf('--resume') + 1], identity,
    'the correction resumes the implementer conversation');
  assert.ok(!correction.includes('--session-id'), 'a correction never re-creates the session');
  assert.ok(isFreshSession(secondReview), 'the follow-up review is a new session');
  assert.notEqual(secondReview[secondReview.indexOf('--output-dir') + 1],
    firstReview[firstReview.indexOf('--output-dir') + 1], 'each cycle keeps its own export');
  assert.notEqual(f.reviewSessions[0], f.reviewSessions[1]);

  const directory = path.dirname(state.tasks[0].attempts[0].stdoutPath!);
  const evidence = (await reviewEvidence(directory)).content;
  assert.deepEqual(evidence.cycles.map((cycle: { adjudication: string }) => cycle.adjudication), ['rejected', 'approved']);
  assert.match(evidence.cycles[0].reason, /no doc comment/, 'the rejection keeps its reason as evidence');
  assert.match(await readFile(state.tasks[0].attempts[0].reportPath!, 'utf8'), /no doc comment/,
    'the report echoes what the review rejected');
  assert.equal(path.dirname(state.tasks[0].attempts[0].stdoutPath!), directory);
});

test('three rejections block the task without a fourth cycle', async t => {
  const f = await fixture(t, { reviews: [
    { verdict: 'rejected', reason: 'first' }, { verdict: 'rejected', reason: 'second' }, { verdict: 'rejected', reason: 'third' },
  ] });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  assert.equal(f.reviewSessions.length, 3, 'exactly three independent reviews');
  assert.equal(f.launched.length, 6, 'three implementer phases and three reviews, no fourth cycle');
  assert.equal(f.launched.filter(isFreshSession).length, 3);
  const attempt = state.tasks[0].attempts[0];
  assert.ok(attempt.diagnostics?.some(diagnostic => diagnostic.code === 'vibe_review_rejected' && /rejected the work 3 times/.test(diagnostic.message)));
  const evidence = (await reviewEvidence(path.dirname(attempt.stdoutPath!))).content;
  assert.deepEqual(evidence.cycles.map((cycle: { adjudication: string }) => cycle.adjudication),
    ['rejected', 'rejected', 'rejected']);
  assert.equal(git(f.repo, 'rev-parse', state.integrationBranch), f.head, 'a blocked task publishes nothing');
});

test('an invalid reviewer verdict is never a success and consumes no cycle', async t => {
  const f = await fixture(t, { reviews: [{ verdict: 'invalid' }] });
  const state = await f.service().run(f.batchFile);
  assert.equal(state.status, 'failed');
  assert.ok(state.tasks[0].attempts[0].diagnostics?.some(diagnostic => diagnostic.code === 'agent_outcome_invalid'));
  assert.equal(f.launched.length, 2, 'no correction is opened on an unreadable verdict');
});

test('a sandbox Vibe attempt redacts its raw streams and its command log before persisting them',
  { timeout: 20000 }, async t => {
    const f = await fixture(t, { stream: `${notice(`retried once with ${SENTINEL_KEY}`)}\n${succeeded}` });
    const state = await f.service().run(f.batchFile);
    assert.equal(state.status, 'succeeded');
    const attempt = state.tasks[0].attempts[0];
    const directory = path.dirname(attempt.stdoutPath!);
    for (const file of await evidenceFiles(directory)) {
      assert.ok(!(await readFile(file, 'utf8')).includes(SENTINEL_KEY), `no secret in evidence: ${file}`);
    }
    // Les flux bruts restent lisibles : la rédaction n'efface que la valeur du secret.
    const stdout = await readFile(attempt.stdoutPath!, 'utf8');
    assert.match(stdout, /vibe-work report/);
    assert.match(stdout, /\[redacted\]/);
    // La preuve de destruction du worker garde sa trace, sans la ressource qu'elle citait.
    const worker = (await readFile(path.join(directory, 'worker-commands.jsonl'), 'utf8')).split('\n').filter(Boolean)
      .map(line => JSON.parse(line));
    const released = worker.find(event => event.type === 'end' && /released the sandbox/.test(event.stderr ?? ''));
    assert.ok(released, 'the worker cleanup record stays in the workflow journal');
    assert.match(released.stderr, /\[redacted\]/);
  });
