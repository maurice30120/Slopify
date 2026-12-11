import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { IMPLEMENTER_PROMPT, redactEvidenceTree, restrictEvidence, REVIEW_AXES, REVIEWER_PROMPT, runVibeAttempt, stoppedPhase, TASK_PROMPT, VIBE_CONFIG_FILE }
  from '@slopify/agent-vibe';
import type { PhaseOutcome, VibeAttemptEnvironment } from '@slopify/agent-vibe';
import type { LocalAgentRunRequest, LocalAgentRunResult } from '@slopify/execution';
import { spawnLocalAgent } from './localTaskExecutor.js';

/** Profils revieweurs écrits dans la tentative ; `agent_paths` les y pointe, hors du VIBE_HOME. */
const REVIEWER_PROFILES = 'agents';
/** Configuration de projet que l'adaptateur possède dans le clone, jamais dans le home utilisateur. */
const PROJECT_CONFIG_DIRECTORY = '.vibe';
/** Chemins ignorés par le checkpoint : la configuration d'adaptateur n'entre jamais dans un commit. */
const CHECKPOINT_EXCLUSION = '.vibe/';
/** Fichiers de configuration que la sonde locale exige lisibles avant tout appel modèle. */
const PROBED_FILES = [IMPLEMENTER_PROMPT, REVIEWER_PROMPT, TASK_PROMPT, VIBE_CONFIG_FILE];

/**
 * Exécution locale d'une tâche Vibe : les phases sont celles de la sandbox — implémentation,
 * revue indépendante à deux axes, corrections — mais elles tournent sur la machine hôte, dans le
 * clone privé de la tentative, avec la configuration native de l'utilisateur. Aucun secret n'est
 * copié : seul un `config.toml` de projet, limité aux deux profils revieweurs et au plafond de
 * sous-agents, est écrit dans le clone, et il reste hors du commit.
 */
export async function runVibeLocal(request: LocalAgentRunRequest): Promise<LocalAgentRunResult> {
  const result = await runVibeAttempt({
    taskId: request.taskId,
    attemptId: request.attemptId,
    prompt: request.prompt,
    taskBaseCommit: request.taskBaseCommit,
    runBaseCommit: request.runBaseCommit,
    // L'alias de modèle, l'effort et les plafonds du run sont les mêmes qu'en sandbox : le moteur
    // de phases les applique aux mêmes invocations, seul le transport change (#211, #214).
    ...(request.model ? { model: request.model } : {}),
    ...(request.effort ? { effort: request.effort } : {}),
    ...(request.budgets ? { budgets: request.budgets } : {}),
  }, localEnvironment(request));
  return { exitCode: result.exitCode, report: result.report, diagnostics: result.diagnostics };
}

/** Transport local : les fichiers sont écrits dans la tentative et Vibe est lancé sur l'hôte. */
function localEnvironment(request: LocalAgentRunRequest): VibeAttemptEnvironment {
  const configPath = path.join(request.resultDirectory, 'vibe-config');
  const outputPath = path.join(request.resultDirectory, 'vibe-output');
  const changePath = path.join(request.resultDirectory, 'vibe-review', 'change.patch');
  const environment: VibeAttemptEnvironment = {
    resultDirectory: request.resultDirectory,
    paths: {
      workspace: request.workspacePath,
      context: request.contextPath,
      change: changePath,
      config: configPath,
      output: outputPath,
    },
    skills: 'Your native Vibe configuration stays authoritative: Slopify copies no credential and rewrites no '
      + 'setting, and the skills Vibe discovers there are the ones to use.',
    sessionConfig: sessionConfig(configPath),
    readHarness: async () => readFile(path.join(request.contextPath, 'harness.txt'), 'utf8'),
    async publish(files) {
      for (const [relative, content] of files) {
        const destination = path.join(configPath, relative);
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, content, { mode: 0o600 });
      }
      return undefined;
    },
    async probe() {
      // La sonde précède tout appel modèle, et passe par la même machinerie de groupe de
      // processus : un binaire absent est diagnostiqué sans laisser de processus résiduel.
      const version = await probeBinary(request);
      if (version) return version;
      for (const file of PROBED_FILES) {
        try {
          await readFile(path.join(configPath, file));
        } catch {
          return { exitCode: 1, report: `The prepared Vibe ${file} is unreadable in ${configPath}.`,
            diagnostics: [{ code: 'vibe_capability', message: `The prepared Vibe ${file} is unreadable in ${configPath}.` }] };
        }
      }
      return undefined;
    },
    async installReviewers() {
      const configFile = path.join(request.workspacePath, PROJECT_CONFIG_DIRECTORY, VIBE_CONFIG_FILE);
      // Une couche de projet déjà là appartient à l'utilisateur : comme le VIBE_HOME en sandbox,
      // elle n'est jamais écrasée, et la revue ne s'ouvre pas tant que le plafond n'est pas déclaré.
      const existing = await readFile(configFile, 'utf8').catch(() => undefined);
      if (existing !== undefined) {
        const message = `The clone already holds a ${configFile} the adapter does not own: it is never overwritten, and a review whose subagent cap and reviewer profiles are not declared never runs.`;
        return { exitCode: 1, report: message, diagnostics: [{ code: 'vibe_capability', message }] };
      }
      try {
        await mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
        await writeFile(configFile, sessionConfig(configPath), { mode: 0o600 });
        await excludeFromCheckpoint(request);
      } catch (error) {
        const message = `Cannot point Vibe at the attempt reviewer profiles without overwriting the user configuration: ${String(error)}`;
        return { exitCode: 1, report: message, diagnostics: [{ code: 'vibe_capability', message }] };
      }
      return undefined;
    },
    async publishChange() {
      await mkdir(path.dirname(changePath), { recursive: true });
      const diff = await request.logged({ command: 'git', args: ['diff', request.taskBaseCommit],
        cwd: request.workspacePath, stdin: 'ignore', signal: request.signal });
      if (diff.exitCode !== 0) {
        const message = `Cannot read the change under review: ${diff.stderr || diff.stdout}`;
        return { exitCode: 1, report: message, diagnostics: [{ code: 'vibe_invocation_failed', message }] };
      }
      await writeFile(changePath, diff.stdout, { mode: 0o600 });
      return undefined;
    },
    async runPhase(name, args) {
      const directory = path.join(outputPath, name);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // `--add-dir` donne accès en lecture au contexte gelé et au diff publié, comme le montage
      // en lecture seule de la sandbox ; le clone reste le seul répertoire de travail.
      let run: { exitCode: number; stdout: string; stderr: string };
      try {
        run = await spawnLocalAgent(request, 'vibe', ['--add-dir', request.resultDirectory, ...args]);
      } catch (error) {
        const message = error instanceof Error && 'code' in error && error.code === 'ENOENT'
          ? 'The Vibe binary was not found on the host PATH, so the task was not run.'
          : `The Vibe ${name} phase could not start: ${String(error)}`;
        return { exitCode: 1, report: message, diagnostics: [{ code: 'vibe_invocation_failed', message }],
          message: '', stream: '' };
      }
      // Les preuves brutes de la phase sont rédigées puis rendues privées avant d'être lues : la
      // rédaction précède la persistance, elle n'est jamais reportée à la lecture.
      await redactEvidenceTree(directory);
      await restrictEvidence(directory);
      const message = lastAssistantMessage(run.stdout);
      // Un arrêt sur plafond garde son propre diagnostic, lu dans l'export de la phase.
      if (run.exitCode !== 0) {
        return stoppedPhase(request.resultDirectory, name, run.exitCode, run.stderr, { message, stream: run.stdout });
      }
      return { exitCode: 0, report: message, diagnostics: [], message, stream: run.stdout };
    },
  };
  return environment;
}

/** Sonde du binaire local : un binaire absent sort sans processus orphelin et se diagnostique. */
async function probeBinary(request: LocalAgentRunRequest): Promise<PhaseOutcome | undefined> {
  try {
    const version = await spawnLocalAgent({ ...request, onProcessSpawn: undefined }, 'vibe', ['--version']);
    if (version.exitCode === 0) return undefined;
    const message = `The Vibe binary is installed but unusable: ${lastLine(version.stderr) || `it exited with code ${version.exitCode}.`}`;
    return { exitCode: version.exitCode, report: message, diagnostics: [{ code: 'vibe_capability', message }],
      message: '', stream: version.stdout };
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    const message = missing
      ? 'The Vibe binary was not found on the host PATH, so the task was not run.'
      : `The Vibe binary could not start on the host: ${String(error)}`;
    return { exitCode: 1, report: message, diagnostics: [{ code: 'vibe_capability', message }], message: '', stream: '' };
  }
}

/**
 * Configuration de projet de la tentative : le plafond de la revue et les deux profils revieweurs
 * écrits hors du clone. Vibe lit cette couche après la configuration native de l'utilisateur,
 * qu'elle complète sans la copier ni la remplacer.
 */
function sessionConfig(configPath: string): string {
  return [
    '# Written by the Slopify Vibe adapter for this attempt only: the user configuration stays',
    '# authoritative and is never copied, and the reviewer profiles live outside this clone.',
    `max_subagents = ${REVIEW_AXES.length}`,
    `agent_paths = [${JSON.stringify(path.join(configPath, REVIEWER_PROFILES))}]`,
    '',
  ].join('\n');
}

/**
 * Exclut la configuration d'adaptateur du checkpoint : `git add --all` ne doit jamais publier
 * des fichiers que Slopify possède dans le clone de la tentative.
 */
async function excludeFromCheckpoint(request: LocalAgentRunRequest): Promise<void> {
  const located = await request.logged({ command: 'git', args: ['rev-parse', '--git-path', 'info/exclude'],
    cwd: request.workspacePath, stdin: 'ignore', signal: request.signal });
  if (located.exitCode !== 0) throw new Error(`Cannot locate the clone exclude file: ${located.stderr || located.stdout}`);
  const file = path.resolve(request.workspacePath, located.stdout.trim());
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current.split(/\r?\n/).includes(CHECKPOINT_EXCLUSION)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${CHECKPOINT_EXCLUSION}\n`, { mode: 0o600 });
}

/** Texte du dernier message assistant du flux `--output streaming`, seule source du verdict. */
function lastAssistantMessage(stream: string): string {
  let final = '';
  for (const line of stream.split(/\r?\n/)) {
    let entry: Record<string, unknown> | undefined;
    try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (entry?.type !== 'message' || entry.role !== 'assistant' || !Array.isArray(entry.content)) continue;
    const text = (entry.content as unknown[]).map(value => {
      const part = value as Record<string, unknown>;
      return part?.type === 'text' && typeof part.text === 'string' ? part.text : '';
    }).filter(Boolean).join('\n');
    if (text) final = text;
  }
  return final;
}

function lastLine(text: string): string {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
}
