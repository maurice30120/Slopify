import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { DockerTaskExecutor } from '@slopify/execution-sandbox';
import type { SubprocessRequest, TaskExecutionRequest } from '@slopify/execution';

/** Une tâche Vibe reste une tâche valide : seul le runtime manque. */
test('a Vibe task without an adapter fails on a distinct diagnostic and runs no sbx command', async t => {
  const resultDirectory = await mkdtemp(path.join(tmpdir(), 'slopify-vibe-'));
  t.after(() => rm(resultDirectory, { recursive: true, force: true }));
  const commands: SubprocessRequest[] = [];
  const executor = new DockerTaskExecutor({ executor: async request => {
    commands.push(request);
    return { exitCode: 0, stdout: '', stderr: '' };
  } });
  const request: TaskExecutionRequest = {
    runId: 'run', taskId: 'vibe-work', attemptId: 'attempt', agent: 'vibe',
    workspacePath: resultDirectory, specFile: path.join(resultDirectory, 'spec.md'), prompt: 'work',
    taskBaseCommit: 'base', runBaseCommit: 'base', resultDirectory,
  };
  const result = await executor.execute(request);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), ['agent_runtime_unavailable']);
  assert.match(result.diagnostics[0].message, /vibe/i);
  assert.deepEqual(commands, [], 'no sbx command starts without a Vibe adapter');
  assert.match(await readFile(result.reportPath!, 'utf8'), /vibe/i);
});
