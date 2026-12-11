import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { formatTaskBatchReport, taskBatchReport, TaskBatchValidationError } from '@slopify/task-batches';
import { TaskBatchService } from './taskBatchTestService.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-batch-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repo, 'README.md'), '# Plain text project\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  await writeFile(path.join(root, 'spec.md'), '# Approved specification\n');
  const batchFile = path.join(root, 'batch.json');
  const batch = {
    specFile: 'spec.md',
    tasks: [{ id: 'work', agent: 'codex', prompt: 'Implement the text requirement.', source: 'work.md', dependsOn: [] }],
  };
  const storePath = path.join(root, 'runs');
  const service = () => new TaskBatchService({ repositoryPath: repo, storePath });
  return { root, repo, batchFile, batch, storePath, service };
}

test('a run holds only the declared batch tasks and generates no final review', async t => {
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify(f.batch));

  const state = await f.service().run(f.batchFile, { execute: false });

  assert.deepEqual(state.tasks.map(task => task.id), ['work'], 'the run never adds a synthetic task');
  assert.ok(state.tasks.every(task => task.source !== 'final-review'));
  const report = taskBatchReport(state);
  assert.equal(report.progress.total, 1, 'the report counts only the declared tasks');
  assert.deepEqual(report.reliability.manifest, { tasks: 1, counted: 1 },
    'the manifest accounting reports no final review');
  assert.ok(!formatTaskBatchReport(state).includes('final review'), 'the text report names no final review');
});

test('declared validation commands stay in the run state and are echoed by status and the report', async t => {
  const commands = ['python3 -m unittest discover', 'git diff --check'];
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify({ ...f.batch, validationCommands: commands }));

  const state = await f.service().run(f.batchFile, { execute: false });

  assert.deepEqual(state.validationCommands, commands, 'the declared commands are persisted in the run state');
  const reopened = await f.service().status(state.runId);
  assert.deepEqual(reopened.validationCommands, commands, 'a later status read still echoes the frozen commands');
  const report = taskBatchReport(reopened);
  assert.deepEqual(report.validationCommands, commands, 'the report echoes the commands for the host');
  const text = formatTaskBatchReport(reopened);
  assert.ok(text.includes('Validation commands'), 'the host sees a dedicated validation section');
  for (const command of commands) assert.ok(text.includes(command), command);
});

test('a batch without declared commands echoes none and keeps its report unchanged', async t => {
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify(f.batch));

  const state = await f.service().run(f.batchFile, { execute: false });

  assert.equal(state.validationCommands, undefined);
  assert.equal(taskBatchReport(state).validationCommands, undefined);
  assert.ok(!formatTaskBatchReport(state).includes('Validation commands'),
    'no empty validation section is rendered');
});

test('declared commands are frozen at run creation and survive later batch edits', async t => {
  const f = await fixture(t);
  await writeFile(f.batchFile, JSON.stringify({ ...f.batch, validationCommands: ['python3 -m unittest discover'] }));

  const state = await f.service().run(f.batchFile, { execute: false });
  await writeFile(f.batchFile, JSON.stringify({ ...f.batch, validationCommands: ['echo new configuration'] }));
  const reopened = await f.service().status(state.runId);

  assert.deepEqual(reopened.validationCommands, ['python3 -m unittest discover'],
    'the host closes with the commands the run actually declared');
  const frozen = JSON.parse(await readFile(state.context.batchFile, 'utf8'));
  assert.deepEqual(frozen.validationCommands, ['python3 -m unittest discover']);
});

for (const invalid of [[], '', [''], [' \t '], ['echo first\necho second'], ['echo first\r\necho second'], ['echo\0bad'], [42]]) {
  test(`invalid validation commands are refused before a run is created: ${JSON.stringify(invalid)}`, async t => {
    const f = await fixture(t);
    await writeFile(f.batchFile, JSON.stringify({ ...f.batch, validationCommands: invalid }));

    await assert.rejects(f.service().run(f.batchFile, { execute: false }), (error: unknown) => {
      assert.ok(error instanceof TaskBatchValidationError);
      assert.ok(error.diagnostics.some(diagnostic => diagnostic.path?.startsWith('validationCommands')));
      return true;
    });
    await assert.rejects(readdir(f.storePath), { code: 'ENOENT' });
  });
}
