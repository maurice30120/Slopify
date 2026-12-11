import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { TaskBatchValidationError } from '@slopify/task-batches';
import { TaskBatchService } from './taskBatchTestService.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-task-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'core.autocrlf', 'false']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
  await writeFile(path.join(repo, 'initial.txt'), 'base\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'initial']);
  const batchFile = path.join(root, 'batch.json');
  const storePath = path.join(root, 'runs');
  const service = new TaskBatchService({ repositoryPath: repo, storePath });
  return { root, repo, batchFile, storePath, service };
}

test('invalid JSON is diagnosed without creating a run or changing the repository', async (t) => {
  const f = await fixture(t);
  await writeFile(f.batchFile, '{');
  const before = execFileSync('git', ['-C', f.repo, 'show-ref']).toString();
  await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.equal(error.diagnostics[0].code, 'invalid_json');
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
  assert.equal(execFileSync('git', ['-C', f.repo, 'show-ref']).toString(), before);
  assert.equal(execFileSync('git', ['-C', f.repo, 'status', '--porcelain']).toString(), '');
});

test('reports all malformed fields and task graph references before creating any run', async (t) => {
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify({
    specFile: 12,
    tasks: [
      { id: 'a', prompt: '', dependsOn: ['a', 'missing'], agent: 'gemini' },
      { id: 'a', prompt: 3, dependsOn: 'a', agent: 'codex', source: '' },
    ],
  }));
  await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.deepEqual(new Set(error.diagnostics.map((d) => d.code)), new Set([
      'invalid_spec_file', 'invalid_prompt', 'invalid_dependencies', 'invalid_agent',
      'invalid_source', 'duplicate_id', 'self_dependency', 'missing_dependency',
    ]));
    assert.ok(error.diagnostics.every((d) => d.path));
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('inputFiles reject paths that leave the repository', async (t) => {
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify({ ...batch(), inputFiles: ['../../outside.json'] }));
  await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.equal(error.diagnostics[0].code, 'invalid_input_file');
    assert.equal(error.diagnostics[0].path, 'inputFiles[0]');
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('inputFiles reject tracked symlinks that can point outside the selected Git base', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Input files');
  await writeFile(path.join(f.root, 'outside.json'), '{"outside":true}\n');
  await symlink('../outside.json', path.join(f.repo, 'source-manifest.json'));
  execFileSync('git', ['-C', f.repo, 'add', 'source-manifest.json']);
  execFileSync('git', ['-C', f.repo, 'commit', '-qm', 'add external symlink']);
  await writeFile(f.batchFile, JSON.stringify({ ...batch(), inputFiles: ['source-manifest.json'] }));

  await assert.rejects(f.service.run(f.batchFile, { execute: false }), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.equal(error.diagnostics[0].code, 'invalid_input_file');
    assert.equal(error.diagnostics[0].path, 'inputFiles[0]');
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

function batch(tasks: Array<{ id: string; dependsOn: string[] }> = [{ id: 'implement', dependsOn: [] }]) {
  return {
    specFile: 'spec.md',
    tasks: tasks.map((task, index) => ({
      ...task, agent: index % 2 ? 'pi' : 'codex',
      prompt: '/implement\nFull ticket text and approved tests',
      source: index % 2 ? 'https://tracker.example/issues/12' : 'issues/01.md',
    })),
  };
}

test('the final review inherits the batch defaults, not the first task overrides', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Spec');
  await writeFile(f.batchFile, JSON.stringify({
    specFile: 'spec.md',
    defaults: { agent: 'codex', model: 'batch-default-model', effort: 'high' },
    tasks: [
      { id: 'first', agent: 'codex', model: 'first-task-model', effort: 'low', dependsOn: [], prompt: 'first', source: 'first.md' },
      { id: 'second', agent: 'codex', dependsOn: ['first'], prompt: 'second', source: 'second.md' },
    ],
  }));
  const snapshot = await f.service.run(f.batchFile, { execute: false });
  const finalReview = snapshot.tasks.at(-1)!;
  assert.equal(finalReview.source, 'final-review');
  assert.equal(finalReview.agent, 'codex');
  assert.equal(finalReview.model, 'batch-default-model', 'the final review applies the batch defaults');
  assert.equal(finalReview.effort, 'high', 'the final review applies the batch defaults');
  assert.equal(snapshot.tasks[0].model, 'first-task-model', 'task overrides keep precedence over defaults');
  await writeFile(f.batchFile, JSON.stringify({
    specFile: 'spec.md',
    tasks: [{ id: 'only', agent: 'pi', dependsOn: [], prompt: 'only', source: 'only.md' }],
  }));
  const service = new TaskBatchService({ repositoryPath: f.repo, storePath: path.join(f.root, 'other-runs') });
  const fallback = await service.run(f.batchFile, { execute: false });
  const fallbackReview = fallback.tasks.at(-1)!;
  assert.equal(fallbackReview.agent, 'pi', 'without defaults the final review falls back to the manifest frontier');
  assert.equal(fallbackReview.model, undefined);
  assert.equal(fallbackReview.effort, undefined);
});

test('a batch accepts the Vibe agent on a task and in the batch defaults', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Spec');
  await writeFile(f.batchFile, JSON.stringify({
    specFile: 'spec.md',
    defaults: { agent: 'vibe' },
    tasks: [{ id: 'defaulted', dependsOn: [], prompt: 'defaulted', source: 'defaulted.md' }],
  }));
  const fromDefaults = await f.service.run(f.batchFile, { execute: false });
  assert.deepEqual(fromDefaults.tasks.map(task => task.agent), ['vibe', 'vibe'],
    'defaults.agent accepts Vibe, and the final review follows the same frontier');

  await writeFile(f.batchFile, JSON.stringify({
    specFile: 'spec.md',
    defaults: { agent: 'codex', model: 'gpt-6-luna' },
    tasks: [{ id: 'declared', agent: 'vibe', dependsOn: [], prompt: 'declared', source: 'declared.md' }],
  }));
  const service = new TaskBatchService({ repositoryPath: f.repo, storePath: path.join(f.root, 'other-runs') });
  const fromTask = await service.run(f.batchFile, { execute: false });
  assert.equal(fromTask.tasks[0].agent, 'vibe', 'a task-level Vibe agent overrides the Codex default');
  assert.equal(fromTask.tasks[0].model, undefined, 'Codex model defaults are not inherited by a Vibe task');
});

test('an unknown agent is refused by naming every accepted agent', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Spec');
  const cases = [
    [{ specFile: 'spec.md', tasks: [{ id: 'x', agent: 'gemini', dependsOn: [], prompt: 'x', source: 'x.md' }] }, 'invalid_agent', 'tasks[0].agent'],
    [{ specFile: 'spec.md', defaults: { agent: 'gemini' }, tasks: [{ id: 'x', dependsOn: [], prompt: 'x', source: 'x.md' }] },
      'invalid_default_agent', 'defaults.agent'],
  ] as const;
  for (const [input, code, at] of cases) {
    await writeFile(f.batchFile, JSON.stringify(input));
    await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
      assert.ok(error instanceof TaskBatchValidationError);
      const diagnostic = error.diagnostics.find((candidate) => candidate.code === code);
      assert.ok(diagnostic, `expected ${code} in ${error.diagnostics.map((candidate) => candidate.code).join(', ')}`);
      assert.equal(diagnostic.path, at);
      assert.match(diagnostic.message, /pi, codex or vibe/, 'the refusal names every accepted agent');
      return true;
    });
  }
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('a Vibe task refuses model and effort until a runtime honours them', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Spec');
  await writeFile(f.batchFile, JSON.stringify({
    specFile: 'spec.md',
    tasks: [{ id: 'vibe-work', agent: 'vibe', model: 'vibe-model', effort: 'high', dependsOn: [], prompt: 'work', source: 'work.md' }],
  }));
  await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.deepEqual(error.diagnostics.map((diagnostic) => diagnostic.code), ['unsupported_vibe_settings']);
    assert.equal(error.diagnostics[0].path, 'tasks[0]');
    assert.match(error.diagnostics[0].message, /Vibe/);
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('a dependency cycle is refused with the participating task IDs', async (t) => {
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify(batch([
    { id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['c'] }, { id: 'c', dependsOn: ['a'] },
  ])));
  await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.equal(error.diagnostics[0].code, 'dependency_cycle');
    assert.match(error.message, /a.*b.*c.*a/);
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('a missing specification prevents a valid task batch from creating a run', async (t) => {
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify(batch()));
  await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.equal(error.diagnostics[0].code, 'unreadable_spec');
    assert.match(error.message, /spec\.md/);
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('declared input files must be present in the selected Git base before a run is created', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Input files');
  await mkdir(path.join(f.repo, 'data'));
  await writeFile(path.join(f.repo, 'data/source-manifest.json'), '{"partitions":["A"]}\n');
  await writeFile(f.batchFile, JSON.stringify({ ...batch(), inputFiles: ['data/source-manifest.json'] }));

  await assert.rejects(f.service.run(f.batchFile, { execute: false }), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.equal(error.diagnostics[0].code, 'missing_input_file');
    assert.equal(error.diagnostics[0].path, 'inputFiles[0]');
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });

  execFileSync('git', ['-C', f.repo, 'add', 'data/source-manifest.json']);
  execFileSync('git', ['-C', f.repo, 'commit', '-qm', 'add source manifest']);
  const snapshot = await f.service.run(f.batchFile, { execute: false });
  const frozenBatch = JSON.parse(await readFile(snapshot.context.batchFile, 'utf8'));
  assert.deepEqual(frozenBatch.inputFiles, ['data/source-manifest.json']);
});

test('inputFiles that name directories are diagnosed as invalid files before a run is created', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Input files');
  await mkdir(path.join(f.repo, 'data'));
  await writeFile(path.join(f.repo, 'data/source-manifest.json'), '{"partitions":["A"]}\n');
  execFileSync('git', ['-C', f.repo, 'add', 'data/source-manifest.json']);
  execFileSync('git', ['-C', f.repo, 'commit', '-qm', 'add source manifest']);
  await writeFile(f.batchFile, JSON.stringify({ ...batch(), inputFiles: ['data'] }));

  await assert.rejects(f.service.run(f.batchFile, { execute: false }), (error: unknown) => {
    assert.ok(error instanceof TaskBatchValidationError);
    assert.equal(error.diagnostics[0].code, 'invalid_input_file');
    assert.equal(error.diagnostics[0].path, 'inputFiles[0]');
    return true;
  });
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('a mixed-agent batch freezes its spec, prompts, references and chosen Git base for later status reads', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Approved spec\nUse Pi and Codex.\n');
  const input = batch([{ id: 'codex-work', dependsOn: [] }, { id: 'pi-review', dependsOn: ['codex-work'] }]);
  input.tasks[1].prompt = '$implement\nDo not rewrite this invocation';
  await writeFile(f.batchFile, JSON.stringify(input));
  const baseCommit = execFileSync('git', ['-C', f.repo, 'rev-parse', 'HEAD']).toString().trim();
  await writeFile(path.join(f.repo, 'next.txt'), 'new committed base\n');
  execFileSync('git', ['-C', f.repo, 'add', '.']);
  execFileSync('git', ['-C', f.repo, 'commit', '-qm', 'next']);
  const hostHead = execFileSync('git', ['-C', f.repo, 'rev-parse', 'HEAD']).toString().trim();
  await writeFile(path.join(f.repo, 'initial.txt'), 'user changes\n');
  const snapshot = await f.service.run(f.batchFile, { baseRef: baseCommit, execute: false });
  await rm(f.batchFile);
  await writeFile(path.join(f.root, 'spec.md'), '# Changed spec');
  const reopened = new TaskBatchService({ repositoryPath: f.repo, storePath: f.storePath });
  const state = await reopened.status(snapshot.runId);
  assert.equal(state.status, 'ready');
  assert.equal(state.runBaseCommit, baseCommit);
  assert.equal(state.context.specText, '# Approved spec\nUse Pi and Codex.\n');
  assert.equal(await readFile(state.context.specFile, 'utf8'), state.context.specText);
  assert.deepEqual(state.tasks.slice(0, -1).map(({ id, prompt, source, agent, dependsOn, status }) => ({ id, prompt, source, agent, dependsOn, status })),
    input.tasks.map((task) => ({ ...task, status: 'pending' })));
  const finalReview = state.tasks.at(-1)!;
  assert.equal(finalReview.id, 'final-review');
  assert.equal(finalReview.agent, 'codex');
  assert.equal(finalReview.source, 'final-review');
  assert.deepEqual(finalReview.dependsOn, ['codex-work', 'pi-review']);
  assert.equal(finalReview.status, 'pending');
  assert.match(finalReview.prompt, /code-review au diff complet/);
  assert.equal(await readFile(path.join(f.repo, 'initial.txt'), 'utf8'), 'user changes\n');
  assert.equal(execFileSync('git', ['-C', f.repo, 'rev-parse', 'HEAD']).toString().trim(), hostHead);
});

test('tasks CLI launches a frozen batch and reads its public status after source removal', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# CLI spec');
  await writeFile(f.batchFile, JSON.stringify(batch()));
  const cli = fileURLToPath(new URL('../../../../apps/cli/dist/src/cli.js', import.meta.url));
  const bin=path.join(f.root,'bin');await mkdir(bin);
  await writeFile(path.join(bin,'sbx'),'#!/bin/sh\necho "Docker unavailable in CLI context-freezing test" >&2\nexit 1\n',{mode:0o755});
  const run = spawnSync(process.execPath, [cli, 'tasks', 'run', f.batchFile, '--cwd', f.repo, '--store', f.storePath, '--json'], { encoding: 'utf8',env:{...process.env,PATH:bin+path.delimiter+process.env.PATH} });
  assert.equal(run.status, 2, run.stderr);
  const initial = JSON.parse(run.stdout);
  assert.equal(initial.status, 'interrupted');
  assert.equal(initial.suspension.kind, 'docker_unavailable');
  assert.ok(initial.tasks.every((item: { attempts: unknown[] }) => item.attempts.length === 0));
  await rm(f.batchFile);
  const status = spawnSync(process.execPath, [cli, 'tasks', 'status', initial.runId, '--cwd', f.repo, '--store', f.storePath, '--json'], { encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).context.specText, '# CLI spec');
});

test('non-object batches, empty tasks and invalid task field types yield actionable diagnostics', async (t) => {
  const f = await fixture(t);
  for (const [input, expectedCode] of [
    [null, 'invalid_batch'],
    [[], 'invalid_batch'],
    [{ specFile: 'spec.md', tasks: [] }, 'invalid_tasks'],
    [{ specFile: 'spec.md', tasks: 'ticket' }, 'invalid_tasks'],
    [{ specFile: 'spec.md', tasks: [null] }, 'invalid_task'],
    [{ specFile: 'spec.md', tasks: [{ prompt: 'work', dependsOn: [], source: 'x', agent: 'pi' }] }, 'invalid_id'],
    [{ specFile: 'spec.md', tasks: [{ id: 'x', prompt: 'work', dependsOn: [12], source: 'x', agent: 'pi' }] }, 'invalid_dependencies'],
  ] as const) {
    await writeFile(f.batchFile, JSON.stringify(input));
    await assert.rejects(f.service.run(f.batchFile), (error: unknown) => {
      assert.ok(error instanceof TaskBatchValidationError);
      assert.equal(error.diagnostics[0].code, expectedCode);
      return true;
    });
  }
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('tasks CLI reports an invalid batch as machine-readable diagnostics without creating a run', async (t) => {
  const f = await fixture(t);
  await writeFile(f.batchFile, '{');
  const cli = fileURLToPath(new URL('../../../../apps/cli/dist/src/cli.js', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'tasks', 'run', f.batchFile, '--cwd', f.repo, '--store', f.storePath, '--json'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  const error = JSON.parse(run.stdout);
  assert.equal(error.status, 'invalid');
  assert.equal(error.diagnostics[0].code, 'invalid_json');
  await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
});

test('durable updates publish isolated snapshots before execution and observer failures cannot corrupt state', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Spec');
  await writeFile(f.batchFile, JSON.stringify(batch()));
  const observed: string[] = [];
  const service = new TaskBatchService({ repositoryPath: f.repo, storePath: f.storePath, onUpdate: snapshot => {
    observed.push(snapshot.runId);
    snapshot.tasks[0].status = 'failed';
    throw new Error('Observer unavailable');
  } });
  const saved = await service.run(f.batchFile, { execute: false });
  assert.deepEqual(observed, [saved.runId]);
  assert.equal(saved.tasks[0].status, 'pending');
  assert.equal((await service.status(saved.runId)).tasks[0].status, 'pending');
});


test('a run freezes its YAML worker configuration and limits admission to the configured pool size', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'spec.md'), '# Worker configuration');
  await writeFile(f.batchFile, JSON.stringify(batch()));
  await mkdir(path.join(f.repo, '.slopify'));
  const configuration = path.join(f.repo, '.slopify', 'runtime.yaml');
  await writeFile(configuration, 'workers:\n  size: 2\n  mounts: []\n  lifecycle: recreate\n');
  const state = await f.service.run(f.batchFile, { execute: false });
  const frozen = JSON.parse(JSON.stringify(state));
  assert.deepEqual(frozen.workerPoolConfig, { size: 2, mounts: [], lifecycle: 'recreate' });
  assert.equal(state.maxConcurrentTasks, 2);
  await writeFile(configuration, 'workers:\n  size: 1\n  lifecycle: reuse\n');
  assert.deepEqual(JSON.parse(JSON.stringify(await f.service.status(state.runId))).workerPoolConfig, frozen.workerPoolConfig);
});
