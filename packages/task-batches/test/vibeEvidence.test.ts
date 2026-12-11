import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { TaskBatchService } from './taskBatchTestService.js';
import { fakeVibeBinary, viewInvocations } from './fakeVibeBinary.js';

/** Secret factice que la vraie CLI recopierait dans ses preuves brutes. */
const SENTINEL = 'sk-slopify-sentinel-213';

function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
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

/** Une tentative Vibe en mode local : le vrai service de lots, un faux binaire, aucun Docker. */
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-vibe-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'host');
  execFileSync('git', ['init', '-q', repo]);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repo, 'base.txt'), 'committed base');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const head = git(repo, 'rev-parse', 'HEAD');
  await writeFile(path.join(root, 'spec.md'), '# Approved full specification');
  const batchFile = path.join(root, 'batch.json');
  await writeFile(batchFile, JSON.stringify({
    specFile: 'spec.md',
    tasks: [{ id: 'vibe-work', agent: 'vibe', prompt: 'Original approved Vibe ticket', source: '01.md', dependsOn: [] }],
  }));
  const service = () => new TaskBatchService({ repositoryPath: repo, storePath: path.join(root, 'runs') });
  return { root, repo, head, batchFile, service };
}

/** Les preuves d'une tentative réussie, telles que le run les range sous le répertoire de l'attempt. */
async function attemptEvidence(f: Awaited<ReturnType<typeof fixture>>, bin: string) {
  const state = await withPath(bin, () => f.service().run(f.batchFile, { mode: 'local' }));
  const attempt = state.tasks[0].attempts[0];
  return { state, attempt, directory: path.dirname(attempt.stdoutPath!) };
}

/** Tout ce qui est persisté sous le répertoire de la tentative, par chemin relatif. */
async function persisted(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(directory, file)] = await readFile(file, 'utf8');
  }
  return files;
}

const isPrivate = (mode: number) => (mode & 0o077) === 0;

test('an approved Vibe attempt leaves a session record, its review results and its workflow events',
  { timeout: 20000 }, async t => {
    const f = await fixture(t);
    const fake = await fakeVibeBinary(f.root);
    const { state, directory } = await attemptEvidence(f, fake.bin);
    assert.equal(state.status, 'succeeded');
    const invocations = (await viewInvocations(fake.log)).map(invocation => invocation.argv);
    const [implemented, reviewed] = invocations;
    const identity = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

    // La session : une identité par phase, relevée dans l'export, jamais dans le flux.
    const sessionPath = path.join(directory, 'vibe-sessions.json');
    const sessions = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(sessions.taskId, 'vibe-work');
    assert.equal(sessions.attemptId, state.tasks[0].attempts[0].attemptId);
    assert.equal(sessions.implementerSessionId, identity(implemented, '--session-id'));
    assert.deepEqual(sessions.phases.map((phase: { phase: string }) => phase.phase), ['implement', 'review-1']);
    const [implement, review] = sessions.phases;
    assert.equal(implement.sessionId, identity(implemented, '--session-id'));
    assert.equal(implement.outcome, 'finished');
    assert.equal(implement.exitCode, 0);
    assert.deepEqual(implement.usage, { input_tokens: 10299, output_tokens: 3, cached_input_tokens: 640, total_tokens: 10302 });
    assert.equal(implement.costUsd, 0.00290578);
    assert.equal(implement.startedAt, '2026-12-11T11:55:12.313934Z');
    assert.equal(implement.model, 'vibe-test-model', 'the effective selection is readable without the raw logs');
    assert.equal(implement.reasoningEffort, 'max');
    assert.equal(implement.exportPath, path.join('vibe-output', 'implement', 'export.json'));
    assert.equal(implement.journalDir, path.join('vibe-output', 'implement', 'session'));
    assert.equal(review.sessionId, 'reviewer-session-1', 'the reviewer identity comes from its own export');
    assert.deepEqual(review.subagents.map((subagent: { agentName: string }) => subagent.agentName),
      ['standards', 'spec'], 'the delegation is evidence, not a declaration');
    assert.ok(isPrivate((await stat(sessionPath)).mode), 'the session record stays private');

    // Les revues : un cycle par revue indépendante, avec les axes réellement observés.
    const reviews = JSON.parse(await readFile(path.join(directory, 'vibe-review-results.json'), 'utf8'));
    assert.deepEqual(reviews.cycles.map((cycle: { adjudication: string }) => cycle.adjudication), ['approved']);
    assert.equal(reviews.cycles[0].axesSource, 'export');

    // Les événements de workflow : un journal ordonné, dans le format des autres preuves du run.
    const events = (await readFile(path.join(directory, 'vibe-events.jsonl'), 'utf8'))
      .split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.type),
      ['attempt_started', 'phase_finished', 'phase_finished', 'review_adjudicated', 'attempt_finished']);
    assert.ok(events.every(event => !Number.isNaN(Date.parse(event.time))), 'each event is timestamped');
    assert.equal(events[1].phase, 'implement');
    assert.equal(events[2].sessionId, reviews.cycles[0].reviewerSessionId);
    assert.equal(events[3].adjudication, 'approved');

    // Les preuves brutes restent sous la tentative, à côté des preuves normalisées.
    const exported = JSON.parse(await readFile(path.join(directory, 'vibe-output', 'implement', 'export.json'), 'utf8'));
    assert.equal(exported.session_id, sessions.implementerSessionId);
  });

test('every evidence file of a Vibe attempt is redacted before persistence', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const fake = await fakeVibeBinary(f.root, { sentinel: SENTINEL });
  const { state, directory } = await attemptEvidence(f, fake.bin);
  assert.equal(state.status, 'succeeded', 'the secret never changes the run outcome');
  const files = await persisted(directory);
  for (const [file, content] of Object.entries(files)) {
    assert.ok(!content.includes(SENTINEL), `no persisted evidence carries the secret: ${file}`);
  }
  // Les flux bruts sont écrits par Slopify : ils sont rédigés eux aussi, et restent lisibles.
  const stdout = files[path.join('stdout.log')];
  assert.match(stdout, /provider_retry/);
  assert.match(stdout, /\[redacted\]/);
  const exported = JSON.parse(files[path.join('vibe-output', 'implement', 'export.json')]);
  assert.equal(exported.outcome, 'finished', 'the export stays usable evidence');
  assert.deepEqual(exported.usage.input_tokens, 10299);
  assert.equal(exported.config.providers[0].extra_headers.authorization, '[redacted]');
  assert.deepEqual(exported.config.providers[0].api_key_env_var, 'MISTRAL_API_KEY',
    'a variable name is evidence, not a secret');
  const journal = JSON.parse(files[path.join('vibe-output', 'implement', 'session', 'meta.json')]);
  assert.equal(journal.config.api_key, '[redacted]', 'the nested journal configuration is redacted too');
});

test('the final evidence stays usable when only the export and the session journal are available',
  { timeout: 20000 }, async t => {
    const f = await fixture(t);
    // Aucun flux sur stdout : ni verdict ni axe ne viennent d'un parsing de flux.
    const fake = await fakeVibeBinary(f.root, { silentStream: true });
    const { state, directory } = await attemptEvidence(f, fake.bin);
    assert.equal(state.status, 'succeeded', 'the export and the journal are enough to adjudicate');
    assert.ok(!(await readFile(path.join(directory, 'stdout.log'), 'utf8')).includes('SLOPIFY_RESULT'),
      'no verdict is read from the stream: the journal is the only remaining source');
    const sessions = JSON.parse(await readFile(path.join(directory, 'vibe-sessions.json'), 'utf8'));
    assert.deepEqual(sessions.phases.map((phase: { phase: string }) => phase.phase), ['implement', 'review-1']);
    const reviews = JSON.parse(await readFile(path.join(directory, 'vibe-review-results.json'), 'utf8'));
    assert.equal(reviews.cycles[0].axesSource, 'export', 'completeness comes from the session export');
    assert.equal(reviews.cycles[0].adjudication, 'approved');
    const events = (await readFile(path.join(directory, 'vibe-events.jsonl'), 'utf8')).split('\n').filter(Boolean);
    assert.equal(events.length, 5, 'the workflow journal is written without any stream parsing');
  });

test('an attempt with no readable export fails with its own diagnostic, never the Codex exemption',
  { timeout: 20000 }, async t => {
    const f = await fixture(t);
    const fake = await fakeVibeBinary(f.root, { noEvidence: true });
    const { state, directory } = await attemptEvidence(f, fake.bin);
    assert.equal(state.status, 'failed');
    const diagnostics = state.tasks[0].attempts[0].diagnostics ?? [];
    assert.ok(diagnostics.some(diagnostic => diagnostic.code === 'vibe_invocation_failed'));
    assert.equal(diagnostics.some(diagnostic => diagnostic.code === 'codex_evidence_unavailable'), false,
      'no Vibe diagnostic is ever whitelisted as non-fatal');
    assert.equal(git(f.repo, 'rev-parse', state.integrationBranch), f.head, 'nothing is published');
    // L'échec laisse quand même son journal de workflow : une tentative sans preuve exploitable est
    // une preuve d'échec, pas un trou.
    const events = (await readFile(path.join(directory, 'vibe-events.jsonl'), 'utf8')).split('\n').filter(Boolean)
      .map(line => JSON.parse(line));
    assert.equal(events.at(-1).type, 'attempt_finished');
    assert.notEqual(events.at(-1).exitCode, 0);
  });
