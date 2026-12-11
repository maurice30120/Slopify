import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, readFile, writeFile, rename, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { createEvidenceWriter, createNodeSubprocessExecutor, redactSecrets, type SubprocessExecutor, type TaskDiagnostic, type TaskExecutor, type TaskExecutionRequest, type TaskExecutionResult, type TaskExecutionResource, type TaskAgent } from '@slopify/execution';
import type { LocalAgentRunRequest, LocalAgentRunResult, LocalAgentRunner } from '@slopify/execution';
export type { LocalAgentRunRequest, LocalAgentRunResult, LocalAgentRunner } from '@slopify/execution';
import { readLocalProcessIdentity, inspectLocalProcessGroup, type LocalProcessIdentity } from './localProcessIdentity.js';
export { readLocalProcessIdentity, inspectLocalProcess, inspectLocalProcessGroup, isLocalProcessAlive } from './localProcessIdentity.js';
export type { LocalProcessIdentity, LocalProcessLiveness } from './localProcessIdentity.js';


import { agentOutcomeDiagnostics, agentRuntimeUnavailable } from '@slopify/execution';
import { runVibeLocal } from './vibeLocal.js';

export interface LocalTaskExecutorOptions {
  executor?: SubprocessExecutor;
  agentRunner?: LocalAgentRunner;
}

/**
 * Exécuteur local : chaque tentative travaille dans son clone privé sur la machine,
 * sans Docker ni sbx. Les preuves, checkpoints et rapports suivent le même contrat
 * que l'exécution sandbox ; la ressource signalée décrit le clone et le processus local.
 */
export class LocalTaskExecutor implements TaskExecutor {
  private readonly executor: SubprocessExecutor;
  private readonly runner: LocalAgentRunner;

  private runId?: string;

  constructor(options: LocalTaskExecutorOptions = {}) {
    this.executor = options.executor ?? createNodeSubprocessExecutor();
    this.runner = options.agentRunner ?? createLocalAgentRunner();
  }

  async prepareRun(request: { runId: string }): Promise<void> {
    if (this.runId && this.runId !== request.runId) throw new Error('A task executor belongs to one batch.');
    this.runId = request.runId;
  }

  private git(cwd: string, args: string[], signal?: AbortSignal) {
    return this.executor({ command: 'git', args, cwd, stdin: 'ignore', signal });
  }

  private async requireGit(cwd: string, args: string[], signal: AbortSignal | undefined): Promise<string> {
    const result = await this.git(cwd, args, signal);
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
    return result.stdout;
  }

  async execute(request: TaskExecutionRequest): Promise<TaskExecutionResult> {
    await mkdir(request.resultDirectory, { recursive: true, mode: 0o700 });
    const stdoutPath = path.join(request.resultDirectory, 'stdout.log');
    const stderrPath = path.join(request.resultDirectory, 'stderr.log');
    const reportPath = path.join(request.resultDirectory, 'report.md');
    const eventsPath = path.join(request.resultDirectory, 'commands.jsonl');
    await Promise.all([stdoutPath, stderrPath, eventsPath].map(p => writeFile(p, '', { mode: 0o600 })));
    // Une tentative Vibe est rédigée au fil de l'eau, avant l'écriture : ses flux bruts et son
    // journal de commandes sont écrits par Slopify, donc Vibe ne les rédige jamais. Les autres
    // agents gardent leurs octets d'origine, faute de changement demandé pour eux.
    const redact = request.agent === 'vibe';
    const stdoutWriter = createEvidenceWriter(stdoutPath, redact);
    const stderrWriter = createEvidenceWriter(stderrPath, redact);
    const log = (stream: 'stdout' | 'stderr', chunk: string) =>
      (stream === 'stdout' ? stdoutWriter : stderrWriter).write(chunk);
    const logEvent = (event: Record<string, unknown>) =>
      appendFileSync(eventsPath, JSON.stringify(redact ? redactSecrets(event) : event) + '\n');
    const logged: SubprocessExecutor = async subprocess => {
      logEvent({ type: 'start', command: subprocess.command, args: subprocess.args, time: new Date().toISOString() });
      const seen = { stdout: false, stderr: false };
      const result = await this.executor({ ...subprocess, onOutput: (stream, chunk) => {
        seen[stream] = true;
        log(stream, chunk);
        subprocess.onOutput?.(stream, chunk);
      } });
      if (!seen.stdout) stdoutWriter.write(result.stdout);
      if (!seen.stderr) stderrWriter.write(result.stderr);
      logEvent({ type: 'end', exitCode: result.exitCode, time: new Date().toISOString() });
      return result;
    };
    const diagnostics: TaskDiagnostic[] = [];
    let resource: TaskExecutionResource | undefined;
    let checkpoint: TaskExecutionResult['checkpoint'];
    // Chaque tentative locale travaille dans le clone privé fourni par le moteur de lots
    // (workspaces/<attemptId>), démarré sur sa base épinglée ; le workspace utilisateur
    // n'est jamais touché.
    const clonePath = request.workspacePath;
    const contextPath = path.join(request.resultDirectory, 'context');
    let attemptIdentity: LocalProcessIdentity | undefined;
    // Un agent sans runtime local échoue ici, avant tout clone et avant tout agent :
    // il n'hérite jamais silencieusement du chemin d'un autre agent.
    if (!localRuntime(request.agent)) {
      const diagnostic = agentRuntimeUnavailable(request.agent);
      diagnostics.push(diagnostic);
      stderrWriter.write(diagnostic.message + '\n');
      stderrWriter.close();
      stdoutWriter.close();
      await writeFile(reportPath, 'Execution failed: ' + diagnostic.message, { mode: 0o600 });
      return { exitCode: 1, stdoutPath, stderrPath, reportPath, diagnostics };
    }
    try {
      const head = (await this.requireGit(clonePath, ['rev-parse', 'HEAD'], request.signal)).trim();
      if (head !== request.taskBaseCommit) throw new Error(`Clone baseline mismatch: expected ${request.taskBaseCommit}, got ${head}.`);
      resource = {
        sandboxName: request.attemptId,
        worktreePath: clonePath,
        inspectCommand: ['local', 'clone', clonePath],
        diagnosticsDirectory: request.resultDirectory,
      };
      await request.onResource?.(resource);
      await mkdir(contextPath, { recursive: true });
      const harness = [
        'Read the full frozen spec: ' + path.join(contextPath, 'spec.md'),
        'Task baseline: ' + request.taskBaseCommit + '; run baseline: ' + request.runBaseCommit + '.',
        'Execution is local on the host machine; no Docker sandbox is used for this attempt.',
        'Use the official implement skill and its referenced resources. The ticket prompt is unchanged.',
        'TDD interfaces in the ticket are approved. Follow one red/green behavior at a time, targeted validation, full suite, then commit. Independent per-ticket Standards/Spec reviews are not required; the host runs one combined code review on the integration branch when it closes the batch.',
        'Read all applicable AGENTS.md and repository standards before implementation.',
        'Actual live raw execution traces: ' + stdoutPath + ' and ' + stderrPath + '. Observed harness commands: ' + eventsPath + '. Keep them intact as evidence for the host closing review.',
        'Uncommitted user changes are excluded from this private checkout.',
        'End your final assistant message with exactly one standalone line: SLOPIFY_RESULT={"status":"succeeded"} or SLOPIFY_RESULT={"status":"failed","reason":"concrete remaining blocker"}.',
        'Report failed if final required validations fail or work is incomplete. Expected intermediate TDD red tests are not final failures. A process exit code of zero does not establish task success. Missing or invalid verdicts fail the task. Never put this marker in reviewer reports or intermediate messages.',
      ].join('\n');
      await writeFile(path.join(contextPath, 'spec.md'), await readFile(request.specFile, 'utf8'), { mode: 0o600 });
      await writeFile(path.join(contextPath, 'harness.txt'), harness, { mode: 0o600 });
      let streamed = { stdout: false, stderr: false };
      const stream = (target: 'stdout' | 'stderr', chunk: string) => {
        streamed[target] = true;
        log(target, chunk);
      };
      const onProcessSpawn = async (identity: LocalProcessIdentity) => {
        attemptIdentity = identity;
        await request.onProcessSpawn?.(identity);
      };
      const run = await this.runner({ ...request, workspacePath: clonePath, logged, contextPath, onProcessSpawn, stream });
      diagnostics.push(...run.diagnostics);
      await writeFile(reportPath, run.report, { mode: 0o600 });
      if (run.exitCode !== 0 || diagnostics.some(d => d.code !== 'codex_evidence_unavailable')) {
        return { exitCode: run.exitCode || 1, stdoutPath, stderrPath, reportPath, resource, diagnostics, ...(attemptIdentity ? { processIdentity: attemptIdentity } : {}) };
      }
      // Checkpoint durable depuis le clone privé, sans toucher au workspace utilisateur.
      await this.requireGit(clonePath, ['add', '--all'], request.signal);
      await this.requireGit(clonePath, [
        '-c', 'user.name=Slopify', '-c', 'user.email=slopify@localhost', '-c', 'commit.gpgsign=false',
        'commit', '--allow-empty', '--no-verify',
        '-m', 'chore(slopify): create Agent Checkpoint',
        '-m', `Slopify-Run: ${request.runId}`,
        '-m', `Slopify-Task: ${request.taskId}`,
        '-m', `Slopify-Attempt: ${request.attemptId}`,
      ], request.signal);
      const commit = (await this.requireGit(clonePath, ['rev-parse', 'HEAD'], request.signal)).trim();
      const ancestry = await this.git(clonePath, ['merge-base', '--is-ancestor', request.taskBaseCommit, commit], request.signal);
      if (ancestry.exitCode !== 0) throw new Error('Checkpoint does not descend from the task baseline.');
      const checkpointRef = `refs/slopify/checkpoints/${request.attemptId}`;
      await this.requireGit(clonePath, ['update-ref', checkpointRef, commit], request.signal);
      const bundlePath = path.join(request.resultDirectory, 'checkpoint.bundle');
      const bundled = await this.git(clonePath, ['bundle', 'create', bundlePath, checkpointRef], request.signal);
      if (bundled.exitCode !== 0) throw new Error('Cannot persist the checkpoint bundle: ' + bundled.stderr);
      checkpoint = { commit, bundlePath };
      const receipt = path.join(request.resultDirectory, 'result.json');
      await writeFile(receipt + '.tmp', JSON.stringify({ runId: request.runId, taskId: request.taskId, attemptId: request.attemptId, taskBaseCommit: request.taskBaseCommit, completedAt: new Date().toISOString(), exitCode: 0, checkpoint, resource, stdoutPath, stderrPath, reportPath, diagnostics }, null, 2), { mode: 0o600 });
      await rename(receipt + '.tmp', receipt);
      return { exitCode: 0, checkpoint, stdoutPath, stderrPath, reportPath, resource, diagnostics, ...(attemptIdentity ? { processIdentity: attemptIdentity } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostics.push({ code: request.signal?.aborted ? 'interrupted' : 'execution_failed', message });
      stderrWriter.write(message + '\n');
      await writeFile(reportPath, 'Execution failed: ' + message, { mode: 0o600 });
      return { exitCode: 1, checkpoint, stdoutPath, stderrPath, reportPath, resource, diagnostics, ...(attemptIdentity ? { processIdentity: attemptIdentity } : {}) };
    } finally {
      // Les flux en attente sont vidés ici : la dernière ligne incomplète entre dans la preuve.
      stdoutWriter.close();
      stderrWriter.close();
    }
  }

  async close(): Promise<void> {}

  /** Nettoie un clone intégré avec succès ; les clones en échec restent inspectables. */
  async cleanup(resource: TaskExecutionResource): Promise<void> {
    if (!resource.worktreePath) return;
    const result = await this.executor({ command: 'git', args: ['-C', resource.worktreePath, 'rev-parse', '--git-dir'], cwd: resource.diagnosticsDirectory ?? process.cwd(), stdin: 'ignore' });
    if (result.exitCode !== 0) return;
    await this.executor({ command: 'rm', args: ['-rf', resource.worktreePath], cwd: resource.diagnosticsDirectory ?? process.cwd(), stdin: 'ignore' });
    if (resource.diagnosticsDirectory) appendFileSync(path.join(resource.diagnosticsDirectory, 'commands.jsonl'), JSON.stringify(redactSecrets({ type: 'cleanup', args: ['rm', '-rf', resource.worktreePath] })) + '\n');
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function assistantText(value: unknown): string {
  const message = record(value);
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content.map(value => {
    const item = record(value);
    return item?.type === 'text' && typeof item.text === 'string' ? item.text : '';
  }).filter(Boolean).join('\n');
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export async function nativeCodexSessionFailures(directory: string): Promise<TaskDiagnostic[]> {
  const diagnostics: TaskDiagnostic[] = [];
  try {
    for (const file of await readdir(directory, { recursive: true })) {
      if (!file.endsWith('.jsonl')) continue;
      const calls = new Map<string, string>();
      for (const line of (await readFile(path.join(directory, file), 'utf8')).split(/\r?\n/)) {
        let event: Record<string, unknown> | undefined;
        try { event = object(JSON.parse(line)); } catch { continue; }
        const payload = object(event?.payload);
        if (!payload) continue;
        if (payload.type === 'function_call' && payload.namespace === 'collaboration' && typeof payload.call_id === 'string' && typeof payload.name === 'string') {
          calls.set(payload.call_id, payload.name);
        }
        if (payload.type !== 'function_call_output' || typeof payload.call_id !== 'string' || typeof payload.output !== 'string') continue;
        const tool = calls.get(payload.call_id);
        if (!tool) continue;
        let output: Record<string, unknown> | undefined;
        try { output = object(JSON.parse(payload.output)); } catch { continue; }
        if (!output) continue;
        if (output.error) diagnostics.push({ code: 'codex_subagent_error', message: tool + ': ' + JSON.stringify(output.error) });
        if (tool === 'list_agents' && Array.isArray(output.agents)) {
          for (const entry of output.agents) {
            const agent = object(entry);
            const status = object(agent?.agent_status);
            if (agent?.agent_status === 'errored' || agent?.agent_status === 'failed' || status?.errored || status?.failed) {
              diagnostics.push({ code: 'codex_subagent_error', message: String(agent?.agent_name ?? 'Codex reviewer') + ': ' + JSON.stringify(agent?.agent_status) });
            }
          }
        }
      }
    }
  } catch (error) {
    diagnostics.push({ code: 'codex_evidence_unavailable', message: 'Cannot read persisted reviewer rollouts: ' + String(error) });
  }
  return diagnostics;
}

/** Signal only a POSIX process group assigned to this agent attempt. */
function signalAttemptGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
}

async function waitForAttemptGroupExit(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const status = await inspectLocalProcessGroup(pid);
    if (status === 'dead') return true;
    if (status === 'unknown') return false;
    await sleep(80);
  }
  return (await inspectLocalProcessGroup(pid)) === 'dead';
}

/** Final guard after agent completion: leaked descendants fail the attempt. */
async function finishAttemptGroup(pid: number): Promise<boolean> {
  if (process.platform === 'win32') return true;
  const status = await inspectLocalProcessGroup(pid);
  if (status === 'dead') return true;
  if (status === 'unknown') return false;
  signalAttemptGroup(pid, 'SIGTERM');
  if (await waitForAttemptGroupExit(pid, 800)) return true;
  // Never signal a group whose ownership cannot be checked.
  if (await inspectLocalProcessGroup(pid) !== 'alive') return false;
  signalAttemptGroup(pid, 'SIGKILL');
  return waitForAttemptGroupExit(pid, 800);
}

/**
 * Every Pi/Codex/Vibe process starts as leader of its own POSIX group. Ctrl-C/abort
 * stops the group, not only the direct agent. Other attempts stay isolated.
 */
export async function spawnLocalAgent(request: LocalAgentRunRequest, command: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (request.signal?.aborted) return { exitCode: 1, stdout: '', stderr: 'Attempt interrupted before agent start.' };
  const startedAtIso = new Date().toISOString();
  const isolated = process.platform !== 'win32';
  const child = spawn(command, args, { cwd: request.workspacePath, stdio: ['ignore', 'pipe', 'pipe'], detached: isolated });
  const pid = child.pid;
  let stdout = '';
  let stderr = '';
  // Install handlers immediately, before any asynchronous OS inspection.
  const completion = new Promise<number>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; request.stream('stdout', chunk); });
    child.stderr.on('data', chunk => { stderr += chunk; request.stream('stderr', chunk); });
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    if (!pid) return;
    if (!isolated) { child.kill('SIGTERM'); return; }
    signalAttemptGroup(pid, 'SIGTERM');
    // A child holding inherited stdout pipes may prevent 'close' until killed.
    escalation = setTimeout(() => {
      void inspectLocalProcessGroup(pid).then(status => {
        if (status === 'alive') signalAttemptGroup(pid, 'SIGKILL');
      }).catch(() => { /* Uncertain ownership must not cause a blind kill. */ });
    }, 1200);
    escalation.unref();
  };
  request.signal?.addEventListener('abort', onAbort, { once: true });
  if (request.signal?.aborted) onAbort();
  try {
    if (pid) {
      const identity = await readLocalProcessIdentity(pid, [command, ...args].join(' '), startedAtIso);
      if (isolated) identity.processGroupId = pid;
      await request.onProcessSpawn?.(identity);
    }
    const exitCode = await completion;
    const stopped = pid ? await finishAttemptGroup(pid) : true;
    if (!stopped) {
      return { exitCode: 1, stdout, stderr: stderr + '\\nLocal agent descendants were not confirmed stopped; inspect the retained attempt.' };
    }
    return { exitCode, stdout, stderr };
  } catch (error) {
    // Failure to durably record identity must not leave an unmanaged agent running.
    onAbort();
    await completion.catch(() => undefined);
    if (pid) await finishAttemptGroup(pid);
    throw error;
  } finally {
    if (escalation) clearTimeout(escalation);
    request.signal?.removeEventListener('abort', onAbort);
  }
}

/** Pi local : configuration personnelle native conservée (fournisseur, modèle, identifiants) ;
 * Slopify n'impose pas Mistral et ne réécrit jamais la configuration de l'utilisateur.
 * Les événements Pi sont traités comme en sandbox : erreurs fournisseur et de sous-agent
 * visibles, verdict explicite requis. */
async function runPiLocal(request: LocalAgentRunRequest): Promise<LocalAgentRunResult> {
  const piArgs = ['--print'];
  piArgs.push('--append-system-prompt', path.join(request.contextPath, 'harness.txt'));
  piArgs.push('--mode', 'json', request.prompt);
  const run = await spawnLocalAgent(request, 'pi', piArgs);
  const diagnostics: TaskDiagnostic[] = [];
  const reports: string[] = [];
  let finalParentMessage = '';
  for (const line of run.stdout.split(/\r?\n/)) {
    let event: Record<string, unknown> | undefined;
    try { event = record(JSON.parse(line)); } catch { continue; }
    if (!event) continue;
    const completedMessages = event.type === 'message_end' ? [event.message]
      : event.type === 'agent_end' && Array.isArray(event.messages) ? event.messages : [];
    for (const value of completedMessages) {
      const text = assistantText(value);
      if (text) { reports.push(text); finalParentMessage = text; }
      const message = record(value);
      if (message?.stopReason === 'error' || message?.stopReason === 'aborted' || message?.errorMessage) {
        diagnostics.push({ code: 'pi_provider_error', message: String(message.errorMessage || message.stopReason) });
        reports.push(`Observed Pi provider error: ${String(message.errorMessage || message.stopReason)}`);
      }
    }
    if (event.type !== 'tool_execution_end' || event.toolName !== 'subagent') continue;
    if (event.isError === true) diagnostics.push({ code: 'pi_subagent_error', message: 'Pi subagent tool failed.' });
    const toolResult = record(event.result);
    const details = record(toolResult?.details);
    const children = Array.isArray(details?.results) ? details.results : [];
    for (const value of children) {
      const child = record(value);
      if (!child) continue;
      const name = typeof child.agent === 'string' ? child.agent : 'unknown';
      const error = child.errorMessage || child.stderr || child.stopReason || 'unknown child failure';
      if (child.exitCode !== 0 || child.stopReason === 'error' || child.stopReason === 'aborted' || child.errorMessage) {
        diagnostics.push({ code: 'pi_subagent_error', message: `${name}: ${String(error)} (observed exit ${String(child.exitCode)})` });
      }
      const messages = Array.isArray(child.messages) ? child.messages : [];
      const text = messages.map(assistantText).filter(Boolean).join('\n\n');
      reports.push(`## Observed Pi subagent: ${name}\nExit code: ${String(child.exitCode)}\n${text || String(error)}`);
    }
  }
  diagnostics.push(...agentOutcomeDiagnostics(finalParentMessage));
  return { exitCode: run.exitCode, report: reports.join('\n\n') || run.stdout || run.stderr, diagnostics };
}

/** Invocation locale d'un agent ; absente tant qu'aucun runtime n'existe pour cet agent. */
type LocalAgentRuntime = (request: LocalAgentRunRequest) => Promise<LocalAgentRunResult>;

/**
 * Dispatch explicite du runtime local : chaque agent déclaré a son chemin, et l'exhaustivité est
 * vérifiée à la compilation. Un agent inconnu — un état durable plus ancien que ce binaire — reste
 * diagnostiqué au lieu d'hériter silencieusement du chemin d'un autre agent.
 */
const LOCAL_RUNTIMES: Record<TaskAgent, LocalAgentRuntime> = {
  pi: runPiLocal,
  codex: runCodexLocal,
  vibe: runVibeLocal,
};

function localRuntime(agent: TaskAgent): LocalAgentRuntime | undefined {
  return Object.hasOwn(LOCAL_RUNTIMES, agent) ? LOCAL_RUNTIMES[agent] : undefined;
}

function createLocalAgentRunner(): LocalAgentRunner {
  return async request => {
    const runtime = localRuntime(request.agent);
    if (!runtime) return { exitCode: 1, report: 'Execution failed: ' + agentRuntimeUnavailable(request.agent).message,
      diagnostics: [agentRuntimeUnavailable(request.agent)] };
    return runtime(request);
  };
}

async function runCodexLocal(request: LocalAgentRunRequest): Promise<LocalAgentRunResult> {
  const harness = await readFile(path.join(request.contextPath, 'harness.txt'), 'utf8');
  const codexArgs = ['exec', '--dangerously-bypass-approvals-and-sandbox', '--json'];
  if (request.model) codexArgs.push('--model', request.model);
  if (request.effort) codexArgs.push('-c', `model_reasoning_effort=${request.effort}`);
  codexArgs.push('-c', `developer_instructions=${JSON.stringify(harness)}`, request.prompt);
  const run = await spawnLocalAgent(request, 'codex', codexArgs);
  const diagnostics: TaskDiagnostic[] = [];
  const reports: string[] = [];
  for (const line of run.stdout.split(/\r?\n/)) {
    try { const event = JSON.parse(line) as { type?: string; message?: string; error?: { message?: string }; item?: { type?: string; text?: string } };
      if (event.type === 'error' || event.type === 'turn.failed') diagnostics.push({ code: 'codex_error', message: event.message ?? event.error?.message ?? line });
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') reports.push(event.item.text!);
    } catch { /* Non-JSON startup messages remain in the raw log. */ }
  }
  diagnostics.push(...agentOutcomeDiagnostics(reports.at(-1) ?? ''));
  return { exitCode: run.exitCode, report: reports.join('\n\n') || run.stdout || run.stderr, diagnostics };
}
