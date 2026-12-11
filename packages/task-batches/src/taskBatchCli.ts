import * as path from 'node:path';
import { taskBatchReport, formatTaskBatchReport, taskBatchWatchUpdate, formatTaskBatchWatchUpdate, isTerminalTaskBatchStatus } from './taskBatchReport.js';
import { formatActivitySignalEvent, parseActivitySignal, type ActivitySignal } from '@slopify/activity';
import { TaskBatchService, TaskBatchValidationError, TaskBatchExecutionError, type TaskBatchSnapshot, type TaskBatchServiceOptions } from './taskBatch.js';

/** Rend chaque phrase du signal en une ligne préfixée `[run X] <tâches> : <phrase>`. */
function activitySignalLines(signal: ActivitySignal): string[] {
  const prefix = `[run ${signal.runId}]`;
  const lines = signal.tasks.map(task => `${prefix} ${task.taskId} : ${task.sentence}`);
  if (signal.grouped) lines.push(`${prefix} ${signal.grouped.taskIds.join(', ')} : ${signal.grouped.sentence}`);
  if (signal.integration) lines.push(`${prefix} intégration : ${signal.integration.sentence}`);
  return lines;
}

/**
 * Émet un Signal d'activité sur stderr : un événement JSON dédié par ligne en mode
 * --json, une phrase préfixée par ligne en mode texte. Un signal mal formé n'est
 * jamais émis et ne casse pas les suivants (ADR 0013).
 */
function emitActivitySignal(signal: ActivitySignal, json: boolean, output: { writeError(message: string): void }): void {
  try {
    if (!parseActivitySignal(signal)) return;
    if (json) output.writeError(`${formatActivitySignalEvent(signal)}\n`);
    else for (const line of activitySignalLines(signal)) output.writeError(`${line}\n`);
  } catch {
    // La lisibilité prime : l'échec d'un signal ne remonte jamais à l'exécution.
  }
}

export const taskBatchHelp = [
  'Task batches (Pi / Codex / Vibe):',
  '  slopify tasks run <batch.json> [--cwd <repository>] [--store <directory>] [--base <ref>] [--mode <sandbox|local>] [--json]',
  '  slopify tasks status <run-id> [--cwd <repository>] [--store <directory>] [--json]',
  '  slopify tasks watch <run-id> [--cwd <repository>] [--store <directory>] [--interval <ms>] [--json]',
  '  slopify tasks resume <run-id> [--cwd <repository>] [--store <directory>] [--json]',
  '  slopify tasks resume-task <run-id> <task-id> [--discard-checkpoint] [--cwd <repository>] [--store <directory>] [--json]',
  '  slopify tasks resolve-conflict <run-id> [--strategy <use-current|use-incoming|manual>] [--cwd <repository>] [--store <directory>] [--json]',
  '  slopify tasks conflict <run-id> [--cwd <repository>] [--store <directory>] [--json]',
  '  slopify tasks validate-resolution <run-id> <resolution-id> [--cwd <repository>] [--store <directory>] [--json]',
  '  slopify tasks resolution <run-id> [--cwd <repository>] [--store <directory>] [--json]',
  '  slopify tasks clean <run-id> [--cwd <repository>] [--store <directory>] [--json]',
  '',
  'Runs fill up to ten active task places in JSON ready order and integrate checkpoints as they finish.',
  'Execution mode: --mode overrides the project runtime configuration; sandbox is the default. The mode is frozen for the whole run and its resumes.',
  'Execution exit codes: 0 succeeded, 2 failed/interrupted/conflicted, 1 invalid input or command.',
  'Status and final output include progress, issues, evidence paths and next actions.',
  'Status and final output also expose worker pool occupancy, the replacement count and per-worker task links.',
  'Branch cleanup is opt-in: tasks clean only accepts succeeded runs and never deletes durable evidence.',
  'Status and final output include a reliability summary: failures, retries, worker occupancy, checkpoint integrity, stop reason, wall clock and full manifest accounting.',
  'Watch streams only meaningful state changes; Ctrl-C stops watching without stopping the run.',
  'During execution progress is written to stderr (JSON lines with --json); stdout keeps one final result.',
  'Periodic activity signals also go to stderr: JSON events of type "activity-signal" with --json, one prefixed sentence per line in text mode.',
  'Running is durable state; inspect sandbox liveness before retrying an interrupted process.',
  'An unusable durable checkpoint stays fail-closed by default: nothing is rerun or overwritten and the retained evidence (preuves) of the failed attempt is kept for inspection.',
  'resume-task --discard-checkpoint is the explicit operator escape hatch: it sets the unusable checkpoint aside on a recorded decision, preserves the previous attempt evidence untouched and starts a new identifiable attempt.',
  'Batch paths are relative to the calling directory; specFile is relative to the batch file.',
  'Optional inputFiles are repository-relative files; each must be committed at the selected run base.',
  'Batch defaults: {"agent":"codex","model":"gpt-6-luna","effort":"medium"}; each task may override agent, model and effort.',
  'Effort applies to Codex and Vibe tasks. A Vibe task maps it to its reasoning level, fixed when the session opens: a correction cycle resumes that session and cannot change the level or the alias.',
  'Model and effort apply to Codex tasks. A Vibe task\'s model is a Vibe alias passed as --model, and an alias Vibe does not know fails explicitly instead of falling back. Pi keeps its configured model and rejects task-level model/effort overrides.',
  'Run budgets (turns, tokens, priceUsd, durationSeconds) are declared once in .slopify/runtime.yaml, frozen with the run and applied to every Vibe invocation; the run state echoes the caps that applied.',
].join('\n');


type BatchCliService = Pick<TaskBatchService,
  'run' | 'status' | 'resume' | 'resumeTask' | 'resolveConflict' | 'getConflict' | 'validateResolution' | 'getResolution' | 'recentActivitySignals' | 'allActivitySignals'>
  & Partial<Pick<TaskBatchService, 'clean'>>;

const DEFAULT_WATCH_INTERVAL_MS = 5_000;
const MIN_WATCH_INTERVAL_MS = 100;
const MAX_WATCH_INTERVAL_MS = 60_000;

function waitForWatchInterval(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function watchTaskRun(
  service: BatchCliService,
  runId: string,
  storePath: string | undefined,
  intervalMs: number,
  signal: AbortSignal,
  json: boolean,
  output: { write(message: string): void },
): Promise<number> {
  let previousFingerprint: string | undefined;
  let previousStatuses: Map<string, TaskBatchSnapshot['tasks'][number]['status']> | undefined;
  let previousSignalCount = 0;
  while (!signal.aborted) {
    const snapshot = await service.status(runId);
    const journalSignals = await service.allActivitySignals(runId);
    const newSignals = previousStatuses === undefined
      ? journalSignals.slice(-10)
      : journalSignals.slice(previousSignalCount);
    const { update, fingerprint } = taskBatchWatchUpdate(snapshot, storePath, previousStatuses, journalSignals, newSignals);
    if (fingerprint !== previousFingerprint) {
      output.write(json ? `${JSON.stringify(update)}\n` : `${formatTaskBatchWatchUpdate(update)}\n`);
      previousFingerprint = fingerprint;
    }
    previousStatuses = new Map(snapshot.tasks.map(task => [task.id, task.status]));
    previousSignalCount = journalSignals.length;
    if (isTerminalTaskBatchStatus(snapshot.status)) {
      return snapshot.status === 'succeeded' ? 0 : 2;
    }
    await waitForWatchInterval(intervalMs, signal);
  }
  return 0;
}

export async function runTaskBatchCli(
  argv: string[],
  output: { write(message: string): void; writeError(message: string): void },
  baseCwd = process.cwd(),
  createService: (options: TaskBatchServiceOptions) => BatchCliService = options => new TaskBatchService(options),
): Promise<number> {
  let json = argv.includes('--json');
  let reportStorePath: string | undefined;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  try {
    if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
      output.write(taskBatchHelp);
      return 0;
    }
    const action = argv[0];
    const actions = ['run', 'status', 'watch', 'resume', 'resume-task', 'resolve-conflict', 'conflict', 'validate-resolution', 'resolution', 'clean'];
    if (!actions.includes(action)) throw new Error(`Unknown tasks command "${action}".\n${taskBatchHelp}`);
    let repositoryPath = baseCwd;
    let storePath: string | undefined;
    let baseRef: string | undefined;
    let strategy: 'use-current' | 'use-incoming' | 'manual' | undefined;
    let mode: string | undefined;
    let discardCheckpoint = false;
    let watchIntervalMs = DEFAULT_WATCH_INTERVAL_MS;
    const positional: string[] = [];
    for (let index = 1; index < argv.length; index += 1) {
      const value = argv[index];
      if (value === '--json') { json = true; continue; }
      if (value === '--cwd' || value === '--store' || value === '--base' || value === '--strategy' || value === '--interval' || value === '--mode') {
        if (value === '--base' && action !== 'run') throw new Error('--base is only supported by tasks run.');
        if (value === '--mode' && action !== 'run') throw new Error('--mode is only supported by tasks run.');
        if (value === '--strategy' && action !== 'resolve-conflict') throw new Error('--strategy is only supported by tasks resolve-conflict.');
        if (value === '--interval' && action !== 'watch') throw new Error('--interval is only supported by tasks watch.');
        const next = argv[++index];
        if (!next || next.startsWith('-')) throw new Error(`${value} requires a value.`);
        if (value === '--cwd') repositoryPath = path.resolve(baseCwd, next);
        else if (value === '--store') storePath = path.resolve(baseCwd, next);
        else if (value === '--mode') {
          if (next !== 'sandbox' && next !== 'local') throw new Error(`Invalid mode: ${next}. Use 'sandbox' or 'local'.`);
          mode = next;
        }
        else if (value === '--base') baseRef = next;
        else if (value === '--interval') {
          const parsed = Number(next);
          if (!Number.isInteger(parsed) || parsed < MIN_WATCH_INTERVAL_MS || parsed > MAX_WATCH_INTERVAL_MS) {
            throw new Error(`--interval must be an integer from ${MIN_WATCH_INTERVAL_MS} to ${MAX_WATCH_INTERVAL_MS} milliseconds.`);
          }
          watchIntervalMs = parsed;
        }
        else if (next === 'use-current' || next === 'use-incoming' || next === 'manual') strategy = next;
        else throw new Error(`Invalid strategy: ${next}. Use 'use-current', 'use-incoming', or 'manual'.`);
        continue;
      }
      if (value === '--discard-checkpoint') {
        if (action !== 'resume-task') throw new Error('--discard-checkpoint is only supported by tasks resume-task.');
        discardCheckpoint = true;
        continue;
      }
      if (value.startsWith('-')) throw new Error(`Unknown tasks option "${value}".`);
      positional.push(value);
    }
    const arity = action === 'resume-task' || action === 'validate-resolution' ? 2 : 1;
    if (positional.length !== arity) throw new Error(taskBatchHelp);
    reportStorePath = storePath;
    let lastProgress = '';
    const onUpdate = action === 'status' || action === 'watch' || action === 'conflict' || action === 'resolution' || action === 'clean' ? undefined
      : (snapshot: TaskBatchSnapshot) => {
        const { progress, issues, nextActions, tasks: reported } = taskBatchReport(snapshot, storePath);
        // L'avancement nomme le runtime et le modèle comme le rapport : le modèle observé prime,
        // et un lot mixte Pi/Codex/Vibe reste lisible pendant l'exécution.
        const tasks = reported.map(task => ({ id: task.id, agent: task.agent, ...(task.selection.model ? { model: task.selection.model } : {}), ...(task.effort ? { effort: task.effort } : {}), status: task.status }));
        const fingerprint = JSON.stringify({ runId: snapshot.runId, status: snapshot.status, progress, issues, tasks, nextActions });
        if (fingerprint === lastProgress) return;
        lastProgress = fingerprint;
        output.writeError(json ? JSON.stringify({ type: 'progress', runId: snapshot.runId, status: snapshot.status,
          updatedAt: snapshot.updatedAt, progress, tasks, issues, nextActions })
          : `Run ${snapshot.runId}: ${snapshot.status} (${progress.phase}); ${progress.counts.succeeded}/${progress.total} integrated; running: ${progress.activeTaskIds.join(', ') || 'none'}; awaiting integration: ${progress.awaitingIntegrationTaskIds.join(', ') || 'none'}\n`
            + tasks.map(task => `${task.id}: ${task.status} (runtime ${task.agent}${task.model ? `, model ${task.model}` : ''}${task.effort ? `, effort ${task.effort}` : ''})`).join(', ')
            + issues.filter(issue => issue.severity !== 'info' && !issue.historical).map(issue => `\n[${issue.code}] ${issue.taskId ?? 'run'}: ${issue.message}`).join(''));
      };
    const onActivitySignal = action === 'status' || action === 'watch' || action === 'conflict' || action === 'resolution' || action === 'clean' ? undefined
      : (signal: ActivitySignal) => { emitActivitySignal(signal, json, output); };
    const service = createService({ repositoryPath, storePath, onUpdate, onActivitySignal });
    const [runId, taskId] = positional;
    if (action === 'conflict') {
      const conflict = await service.getConflict(runId);
      output.write(json ? JSON.stringify(conflict ?? null) : conflict
        ? `Conflict in run ${runId}:\n  Task: ${conflict.taskId}\n  Attempt: ${conflict.attemptId}\n  Files: ${conflict.files.join(', ')}\n  Output: ${conflict.output.slice(0, 200)}`
        : `No conflict in run ${runId}.`);
      return 0;
    }
    if (action === 'resolution') {
      const resolution = await service.getResolution(runId);
      output.write(json ? JSON.stringify(resolution ?? null) : resolution
        ? `Resolution for run ${runId}:\n${JSON.stringify(resolution, null, 2)}`
        : `No resolution for run ${runId}.`);
      return 0;
    }
    if (action === 'clean') {
      if (!service.clean) throw new Error('tasks clean requires service support.');
      const snapshot = await service.clean(runId);
      output.write(json
        ? JSON.stringify({ runId: snapshot.runId, status: snapshot.status,
          integrationBranch: snapshot.integrationBranch, cleaned: true })
        : `Run ${snapshot.runId}: integration branch ${snapshot.integrationBranch} removed (or already absent). Durable evidence retained.`);
      return 0;
    }
    if (action !== 'status') {
      process.on('SIGINT', interrupt);
      process.on('SIGTERM', interrupt);
    }
    const options = { signal: controller.signal };
    if (action === 'watch') {
      return await watchTaskRun(service, runId, storePath, watchIntervalMs, controller.signal, json, output);
    }
    let snapshot: TaskBatchSnapshot;
    let activitySignals: ActivitySignal[] | undefined;
    switch (action) {
      case 'run': snapshot = await service.run(path.resolve(baseCwd, runId), { ...options, baseRef, ...(mode ? { mode } : {}) }); break;
      case 'status':
        snapshot = await service.status(runId);
        activitySignals = await service.recentActivitySignals(runId);
        break;
      case 'resume': snapshot = await service.resume(runId, options); break;
      case 'resume-task': snapshot = await service.resumeTask(runId, taskId, { ...options, discardCheckpoint }); break;
      case 'resolve-conflict': snapshot = await service.resolveConflict(runId, { ...options, resolutionStrategy: strategy }); break;
      case 'validate-resolution': snapshot = await service.validateResolution(runId, taskId, options); break;
      default: throw new Error(taskBatchHelp);
    }
    output.write(json ? JSON.stringify(taskBatchReport(snapshot, storePath, activitySignals)) : formatTaskBatchReport(snapshot, storePath, activitySignals));
    return action === 'status' || snapshot.status === 'succeeded' ? 0 : 2;
  } catch (error) {
    if (error instanceof TaskBatchExecutionError) {
      output.write(json ? JSON.stringify({ ...taskBatchReport(error.snapshot, reportStorePath), error: error.message }) : formatTaskBatchReport(error.snapshot, reportStorePath));
      if (!json) output.writeError(error.message);
      return 2;
    }
    if (json) {
      output.write(JSON.stringify({ status: 'invalid', diagnostics: error instanceof TaskBatchValidationError ? error.diagnostics
        : [{ code: 'command_error', message: error instanceof Error ? error.message : String(error) }] }));
    } else {
      output.writeError(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
    return 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
