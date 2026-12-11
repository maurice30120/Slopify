import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { DockerTaskExecutor } from '@slopify/execution-sandbox';
import type { SubprocessRequest, TaskAgent, TaskExecutionRequest } from '@slopify/execution';

async function fixture(t: { after(fn: () => Promise<void>): void }, agent: TaskAgent) {
  const resultDirectory = await mkdtemp(path.join(tmpdir(), 'slopify-agent-runtime-'));
  t.after(() => rm(resultDirectory, { recursive: true, force: true }));
  const commands: SubprocessRequest[] = [];
  const executor = new DockerTaskExecutor({ executor: async request => {
    commands.push(request);
    return { exitCode: 0, stdout: '', stderr: '' };
  } });
  const request: TaskExecutionRequest = {
    runId: 'run', taskId: `${agent}-work`, attemptId: 'attempt', agent,
    workspacePath: resultDirectory, specFile: path.join(resultDirectory, 'spec.md'), prompt: 'work',
    taskBaseCommit: 'base', runBaseCommit: 'base', resultDirectory,
  };
  return { executor, commands, request };
}

/** Une tâche Vibe est routée vers son adaptateur : le runtime n'est plus « absent ». */
test('a Vibe task reaches the sandbox runtime with the Vibe adapter registered', async t => {
  const f = await fixture(t, 'vibe');
  const result = await f.executor.execute(f.request);
  assert.equal(result.exitCode, 1);
  assert.ok(!result.diagnostics.some(diagnostic => diagnostic.code === 'agent_runtime_unavailable'),
    'an adaptateur Vibe existe : le diagnostic « runtime absent » ne doit plus apparaître');
  assert.deepEqual(f.commands.filter(command => command.command === 'sbx').map(command => command.args[0]), ['version'],
    'la tentative entre dans le cycle sandbox au lieu d\'échouer avant toute commande');
});

/** Une tâche reste valide quand aucun adaptateur ne la porte : seul le runtime manque. */
test('an agent without an adapter fails on a distinct diagnostic and runs no sbx command', async t => {
  // SAFETY: le manifeste accepte trois agents ; ce test couvre la garde défensive du quatrième.
  const f = await fixture(t, 'unknown' as TaskAgent);
  const result = await f.executor.execute(f.request);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.diagnostics.map(diagnostic => diagnostic.code), ['agent_runtime_unavailable']);
  assert.match(result.diagnostics[0].message, /unknown/i);
  assert.deepEqual(f.commands, [], 'no sbx command starts without an adapter');
  assert.match(await readFile(result.reportPath!, 'utf8'), /unknown/i);
});
