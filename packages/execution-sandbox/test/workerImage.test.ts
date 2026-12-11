import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { TaskWorkerPool } from '@slopify/execution-sandbox';
import type { SubprocessExecutor, TaskExecutionRequest } from '@slopify/execution';

/** Le worker Vibe démarre sur l'image déclarée par son adaptateur, sauf override de runtime. */
async function fixture(t: { after(fn: () => Promise<void>): void }, image?: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-vibe-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, 'host');
  execFileSync('git', ['init', '-q', repository]);
  execFileSync('git', ['-C', repository, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repository, 'config', 'user.email', 'test@example.invalid']);
  await writeFile(path.join(repository, 'base.txt'), 'committed base');
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', ['-C', repository, 'commit', '-qm', 'base']);
  const resultDirectory = path.join(root, 'attempt');
  await mkdir(path.join(resultDirectory, 'context'), { recursive: true });
  const calls: string[][] = [];
  const execute: SubprocessExecutor = async request => {
    if (request.command === 'git') {
      const result = execFileSync('git', request.args, { cwd: request.cwd, encoding: 'utf8' });
      return { exitCode: 0, stdout: result, stderr: '' };
    }
    calls.push(request.args);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const pool = new TaskWorkerPool(execute, { size: 1, mounts: [], lifecycle: 'reuse', ...(image ? { image } : {}) });
  t.after(() => pool.close());
  const request: TaskExecutionRequest = {
    runId: 'run', taskId: 'vibe-work', attemptId: 'attempt', agent: 'vibe',
    workspacePath: repository, specFile: path.join(root, 'spec.md'), prompt: 'work',
    taskBaseCommit: 'base', runBaseCommit: 'base', resultDirectory,
  };
  const lease = await pool.acquire(request);
  await pool.rewriteThroughWorker(lease, { command: 'sbx', cwd: repository, stdin: 'ignore',
    args: ['create', '--clone', '--name', 'slopify-task-attempt', '--skills', 'readonly',
      path.join(resultDirectory, 'vibe-kit'), repository, `${resultDirectory}:ro`] });
  return { calls };
}

test('a Vibe worker pulls the image declared by its kit', async t => {
  const f = await fixture(t);
  assert.ok(f.calls.some(args => args.includes('pull') && args.includes('docker.io/sbx/vibe-image:latest')),
    'the Vibe image is the worker default');
  assert.equal(f.calls.some(args => args.includes('docker.io/sbx/pi-image:latest')), false,
    'a Vibe worker never borrows the Pi image');
});

test('the runtime configuration may override the Vibe worker image', async t => {
  const f = await fixture(t, 'registry.example/slopify-vibe:ci');
  assert.ok(f.calls.some(args => args.includes('pull') && args.includes('registry.example/slopify-vibe:ci')));
  assert.equal(f.calls.some(args => args.includes('docker.io/sbx/vibe-image:latest')), false);
});
