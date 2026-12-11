import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { AGENT_SELECTION_EVIDENCE, agentOutcomeDiagnostics } from '@slopify/execution';
import type { TaskDiagnostic, TaskEffort, TaskRunBudgets } from '@slopify/execution';
import { appendWorkflowEvent, redactEvidenceTree, REVIEW_EVIDENCE, writeEvidenceFile, writeSessionEvidence } from './evidence.js';
import type { EvidenceSubagent, PhaseEvidence } from './evidence.js';

/** Les deux axes de la revue indépendante, déclarés comme deux sous-agents distincts. */
export const REVIEW_AXES = ['standards', 'spec'] as const;
export type ReviewAxis = (typeof REVIEW_AXES)[number];
/** Les seuls outils Vibe qui ne peuvent pas modifier le dépôt : la lecture, et rien d'autre. */
const READ_ONLY_TOOLS = ['grep', 'read_file', 'skill'];
/** Trois rejets bloquent la tâche : aucune quatrième revue n'est ouverte. */
const MAX_REVIEWS = 3;
/** Fichier de configuration de session, celui que l'adaptateur possède : le plafond y est déclaré. */
export const VIBE_CONFIG_FILE = 'config.toml';
/** Prompt de rôle de l'implémenteur : Vibe n'a pas d'ajout, ce fichier remplace le prompt produit. */
export const IMPLEMENTER_PROMPT = 'implementer-system-prompt.md';
/** Prompt de rôle du revieweur : une session neuve qui délègue les deux axes. */
export const REVIEWER_PROMPT = 'reviewer-system-prompt.md';
/** Prompt de la tâche, préservé mot pour mot. */
export const TASK_PROMPT = 'prompt.txt';
/** Prompt de la revue : la mission concrète, sans le socle implémenteur. */
const REVIEW_PROMPT = 'review.txt';
/** Preuves brutes collectées sous la tentative : un sous-répertoire par phase. */
const COLLECTED_OUTPUT = 'vibe-output';
/**
 * Effort Slopify traduit dans l'échelle de raisonnement de Vibe 3.2.3, qui n'offre que
 * `off|low|medium|high|xhigh|max` : `none` est exactement `off`, et `minimal` n'a pas d'analogue,
 * donc il se replie sur `low`, le plus proche niveau standard — le passer tel quel serait envoyé
 * au fournisseur, qui le refuserait ou l'ignorerait silencieusement.
 */
const VIBE_THINKING_LEVELS: Record<TaskEffort, string> = {
  none: 'off', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
};
/** Issue d'un run Vibe arrêté sans finir : chacune garde son propre diagnostic, jamais un succès. */
const VIBE_OUTCOME_CODES: Record<string, string> = {
  turn_limit: 'vibe_turn_limit', token_limit: 'vibe_token_limit', price_limit: 'vibe_price_limit',
  deadline: 'vibe_deadline', terminated: 'vibe_cancelled',
};

/** Résultat d'une phase : la forme rendue par l'adaptateur, réutilisée par la boucle. */
export interface PhaseResult {
  exitCode: number;
  report: string;
  diagnostics: TaskDiagnostic[];
}

/**
 * Ce qu'une invocation publie hors de son export : son dernier message assistant, et le flux brut
 * qui le portait. Un seul type pour toute la tentative, plutôt qu'une paire anonyme par site.
 */
export interface PhaseTrace {
  message: string;
  stream: string;
}

/** Trace d'une phase qui n'a rien publié : elle a échoué avant le premier message. */
export const NO_TRACE: PhaseTrace = { message: '', stream: '' };

/** Une invocation headless observée : son issue et la trace qu'elle a publiée. */
export interface PhaseOutcome extends PhaseResult, PhaseTrace {}

/** La tentative observée par les phases : texte approuvé, bases Git et identité durable. */
export interface VibeAttemptTask {
  taskId: string;
  attemptId: string;
  prompt: string;
  taskBaseCommit: string;
  runBaseCommit: string;
  /** Alias Vibe déclaré par la tâche, passé en `--model` à chaque session neuve. */
  model?: string;
  /** Effort déclaré par la tâche, traduit en niveau de raisonnement à l'ouverture de session. */
  effort?: TaskEffort;
  /** Plafonds du run entier, appliqués à chaque invocation, corrections et revues comprises. */
  budgets?: TaskRunBudgets;
}

/** Chemins tels que le processus Vibe les voit : chemins conteneur en sandbox, chemins hôte en local. */
export interface VibePaths {
  /** Clone privé où l'agent travaille. */
  workspace: string;
  /** Contexte gelé du lot (spec.md, harness.txt). */
  context: string;
  /** Diff du changement observé, publié avant chaque revue. */
  change: string;
  /** Répertoires des prompts, des profils revieweurs et de la configuration. */
  config: string;
  /** Répertoires des exports et des journaux de session, un sous-répertoire par phase. */
  output: string;
}

/**
 * Transport d'une tentative Vibe : staging des fichiers, sonde de capacité, profils revieweurs,
 * invocation headless et collecte des preuves. La boucle des phases ne connaît ni `sbx` ni
 * `spawn` : elle ne voit que ce contrat, donc la sandbox et l'hôte exécutent les mêmes phases.
 */
export interface VibeAttemptEnvironment {
  /** Répertoire de la tentative : exports collectés, preuves et rapport. */
  readonly resultDirectory: string;
  readonly paths: VibePaths;
  /** Phrase exacte décrivant l'origine des skills officiels dans cet environnement. */
  readonly skills: string;
  /** Contenu du `config.toml` que ce transport installe à l'endroit où Vibe le lit. */
  readonly sessionConfig: string;
  /** Lit le socle commun écrit par l'exécuteur, que l'adaptateur ne possède pas. */
  readHarness(): Promise<string>;
  /** Publie les fichiers de configuration de la tentative ; rend l'échec sinon. */
  publish(files: ReadonlyMap<string, string>): Promise<PhaseResult | undefined>;
  /** Sonde les capacités avant tout appel modèle ; rend l'échec sinon. */
  probe(): Promise<PhaseResult | undefined>;
  /** Installe les profils revieweurs et le plafond de sous-agents là où Vibe les découvre. */
  installReviewers(): Promise<PhaseResult | undefined>;
  /** Publie le diff observé, en lecture seule, pour les revieweurs. */
  publishChange(): Promise<PhaseResult | undefined>;
  /** Une invocation headless : le transport crée le répertoire de sortie et collecte l'export. */
  runPhase(name: string, args: string[]): Promise<PhaseOutcome>;
}

/** Une revue observée : ce que la session a prouvé, et ce que son verdict a décidé. */
interface ReviewCycle {
  cycle: number;
  reviewerSessionId?: string;
  axes: Record<ReviewAxis, boolean>;
  /** Provenance de la complétude : l'export de session, jamais le flux. */
  axesSource?: 'export';
  adjudication: 'approved' | 'rejected' | 'invalid' | 'incomplete';
  reason?: string;
}

/**
 * Déroule une tentative Vibe : implémentation, puis revue indépendante à deux axes et cycles de
 * correction, avec un verdict machine sur le dernier message assistant. Les phases sont les mêmes
 * quel que soit le transport ; seul l'environnement distingue la sandbox de l'hôte.
 */
export async function runVibeAttempt(task: VibeAttemptTask, environment: VibeAttemptEnvironment): Promise<PhaseResult> {
  // Le journal de workflow s'ouvre avant tout : même une tentative qui n'atteint jamais une session
  // laisse un événement horodaté, et toutes ses sorties le referment.
  await appendWorkflowEvent(environment.resultDirectory, { type: 'attempt_started', taskId: task.taskId,
    attemptId: task.attemptId });
  const harness = await environment.readHarness();
  const files = new Map<string, string>([
    [IMPLEMENTER_PROMPT, [harness, implementerSection(task, environment)].join('\n')],
    [REVIEWER_PROMPT, reviewerSection(task, environment)],
    [TASK_PROMPT, task.prompt],
    [REVIEW_PROMPT, reviewPrompt(task, environment)],
    [VIBE_CONFIG_FILE, environment.sessionConfig],
  ]);
  for (const axis of REVIEW_AXES) files.set(`agents/${axis}.toml`, reviewerProfile(axis, task, environment));
  const published = await environment.publish(files);
  if (published) return await unreached(environment, published);
  // La sonde précède tout appel modèle : une capacité absente ne consomme aucun jeton.
  const readiness = await environment.probe();
  if (readiness) return await unreached(environment, readiness);
  const installed = await environment.installReviewers();
  if (installed) return await unreached(environment, installed);

  // L'identité durable est celle que l'adaptateur génère : c'est elle que `--resume` exigera.
  const implementerSessionId = randomUUID();
  const cycles: ReviewCycle[] = [];
  const phases: PhaseEvidence[] = [];
  const reports: string[] = [];
  let implementation = await implement(task, environment, phases, implementerSessionId, 1, undefined);
  reports.push(implementation.report);
  if (implementation.diagnostics.length) {
    return finish(task, environment, phases, implementerSessionId, cycles, reports, implementation);
  }
  let rejection: string | undefined;
  for (let cycle = 1; cycle <= MAX_REVIEWS; cycle++) {
    const observed = await review(task, environment, phases, implementerSessionId, cycle);
    cycles.push(observed.cycle);
    reports.push(observed.result.report);
    if (observed.result.diagnostics.length) {
      return finish(task, environment, phases, implementerSessionId, cycles, reports, observed.result);
    }
    if (observed.cycle.adjudication === 'approved') {
      return finish(task, environment, phases, implementerSessionId, cycles, reports, observed.result);
    }
    rejection = observed.cycle.reason;
    // Un rejet ouvre un cycle de correction dans la conversation de l'implémenteur, jamais après
    // le troisième : la tâche est bloquée sans quatrième cycle.
    if (cycle === MAX_REVIEWS) break;
    implementation = await implement(task, environment, phases, implementerSessionId, cycle + 1, rejection);
    reports.push(implementation.report);
    if (implementation.diagnostics.length) {
      return finish(task, environment, phases, implementerSessionId, cycles, reports, implementation);
    }
  }
  return finish(task, environment, phases, implementerSessionId, cycles, reports, failure('vibe_review_rejected',
    `The independent review rejected the work ${MAX_REVIEWS} times; the task is blocked without a further cycle. Last reason: ${rejection ?? 'none given'}`));
}

/**
 * Une phase implémenteur : la première ouvre la session sous l'identité générée, chaque
 * correction reprend la même conversation, puis le verdict machine est adjugé.
 */
async function implement(task: VibeAttemptTask, environment: VibeAttemptEnvironment, phases: PhaseEvidence[],
  sessionId: string, phase: number, rejection: string | undefined): Promise<PhaseOutcome> {
  const name = phase === 1 ? 'implement' : `correction-${phase}`;
  let promptFile = path.join(environment.paths.config, TASK_PROMPT);
  if (rejection !== undefined) {
    // Le retour de revue est le seul prompt de la correction : la conversation porte déjà le ticket.
    const relative = `correction-${phase}.txt`;
    const published = await environment.publish(new Map([[relative, correctionPrompt(task, environment, rejection)]]));
    if (published) return { ...published, ...NO_TRACE };
    promptFile = path.join(environment.paths.config, relative);
  }
  const args = ['--prompt-file', promptFile,
    '--system-prompt-file', path.join(environment.paths.config, IMPLEMENTER_PROMPT),
    '--output', 'streaming', '--output-dir', path.join(environment.paths.output, name),
    '--workdir', environment.paths.workspace, ...materialArgs(environment, 'implement'),
    // `--thinking` n'est appliqué qu'à une session neuve : une correction reprend la conversation
    // ouverte au niveau de la tâche, et l'effort reste donc figé pour toute la tentative.
    ...thinkingArgs(task, rejection === undefined), ...modelArgs(task, rejection === undefined),
    ...(rejection === undefined ? ['--session-id', sessionId] : ['--resume', sessionId]), ...budgetArgs(task.budgets),
    '--auto-approve', '--trust'];
  const collected = await environment.runPhase(name, args);
  // La phase est observée avant toute décision : son export est la preuve, même quand la tentative
  // s'arrête là, et la preuve de session la conserve.
  const observed = await exported(environment.resultDirectory, name);
  await recordPhase(environment.resultDirectory, phases, name, collected.exitCode, observed);
  if (collected.diagnostics.length) return collected;
  if (observed.sessionId === undefined) {
    return phaseFailure('vibe_invocation_failed',
      `Vibe wrote no readable export.json in ${observed.exportPath}, so the attempt has no durable session identity.`,
      collected.report, observed.exportPath);
  }
  // La sélection effective est relevée sur la session qui ouvre la conversation : c'est elle que
  // les corrections reprennent, et `--thinking` ne peut plus la changer ensuite.
  if (phase === 1) await recordSelection(environment.resultDirectory, name, task);
  if (observed.sessionId !== sessionId) {
    return phaseFailure('vibe_session_mismatch',
      `Vibe ran session ${observed.sessionId} while the attempt started ${sessionId}; the durable identity is contradicted.`,
      collected.report, observed.exportPath);
  }
  // Le verdict se lit dans le dernier message assistant, où qu'il soit publié : le flux s'il est
  // consommé, sinon le point de reprise du journal de session (`docs/vibe-stream-schema.md`).
  const message = await observedMessage(observed.directory, collected);
  // Mêmes règles d'acceptation que Pi : une seule ligne SLOPIFY_RESULT dans le dernier message.
  return { ...collected, report: collected.report || message, message, diagnostics: agentOutcomeDiagnostics(message) };
}

/**
 * Une phase revieweur : une session neuve, sans `--session-id` ni `--resume`, qui délègue les
 * deux axes et rend son verdict. La complétude se prouve par l'export observé, jamais par
 * l'auto-déclaration du revieweur.
 */
async function review(task: VibeAttemptTask, environment: VibeAttemptEnvironment, phases: PhaseEvidence[],
  implementerSessionId: string, cycle: number): Promise<{ result: PhaseResult; cycle: ReviewCycle }> {
  const name = `review-${cycle}`;
  const material = await environment.publishChange();
  if (material) return { result: material, cycle: unknownCycle(cycle) };
  // Le plafond de sous-agents n'est pas une variable d'environnement de Vibe : il est déclaré
  // dans la configuration de session, donc aucune surcharge n'est passée ici.
  const args = ['--prompt-file', path.join(environment.paths.config, REVIEW_PROMPT),
    '--system-prompt-file', path.join(environment.paths.config, REVIEWER_PROMPT),
    '--output', 'streaming', '--output-dir', path.join(environment.paths.output, name),
    // Une revue ouvre une session neuve à chaque cycle : le niveau de la tâche s'y applique, et
    // les plafonds du run la bornent comme l'implémentation.
    '--workdir', environment.paths.workspace, ...materialArgs(environment, 'review'),
    ...thinkingArgs(task, true), ...modelArgs(task, true),
    ...budgetArgs(task.budgets),
    '--auto-approve', '--trust'];
  const collected = await environment.runPhase(name, args);
  const observed = await exported(environment.resultDirectory, name);
  await recordPhase(environment.resultDirectory, phases, name, collected.exitCode, observed);
  if (collected.diagnostics.length) return { result: collected, cycle: unknownCycle(cycle) };
  /** Clôt un cycle : son adjonction entre dans le journal de workflow, quelle qu'elle soit. */
  const adjudicated = async (value: ReviewCycle): Promise<ReviewCycle> => {
    await appendWorkflowEvent(environment.resultDirectory, { type: 'review_adjudicated', cycle: value.cycle,
      axes: value.axes, ...(value.axesSource === undefined ? {} : { axesSource: value.axesSource }),
      adjudication: value.adjudication });
    return value;
  };
  const completeness = observedAxes(observed.export);
  const observedCycle: ReviewCycle = { cycle, reviewerSessionId: observed.sessionId, axes: completeness.axes,
    axesSource: completeness.source, adjudication: 'invalid' };
  // Une revue qui partage l'identité de l'implémenteur n'est pas indépendante : rien ne l'accepte.
  if (observed.sessionId === undefined || observed.sessionId === implementerSessionId) {
    return { result: phaseFailure('vibe_review_not_fresh',
      `The review ran session ${observed.sessionId ?? 'unknown'}, which is not a fresh session distinct from the implementer conversation ${implementerSessionId}.`,
      collected.report, observed.exportPath), cycle: await adjudicated({ ...observedCycle, reason: 'not a fresh session' }) };
  }
  // Le verdict est adjugé par les règles existantes : un rejet ouvre une correction, un verdict
  // illisible n'est jamais un succès et ne consomme aucun cycle.
  const message = await observedMessage(observed.directory, collected);
  const [verdict] = agentOutcomeDiagnostics(message);
  if (verdict?.code === 'agent_reported_failure') {
    return { result: collected, cycle: await adjudicated({ ...observedCycle, adjudication: 'rejected', reason: verdict.message }) };
  }
  if (verdict) {
    return { result: phaseFailure(verdict.code, `The independent review verdict is unusable: ${verdict.message}`,
      collected.report, observed.exportPath), cycle: await adjudicated({ ...observedCycle, reason: verdict.message }) };
  }
  // Une approbation sans les deux axes réellement exécutés est refusée, distinctement d'un rejet.
  if (completeness.source === undefined) {
    return { result: phaseFailure('vibe_review_incomplete',
      `The independent review approved the work without both axes: its session export names ${JSON.stringify(completeness.axes)}, so neither Standards nor Spec is proven to have run. A stream entry is no proof: its subagent shape is unverified.`,
      collected.report, observed.exportPath),
    cycle: await adjudicated({ ...observedCycle, adjudication: 'incomplete', reason: 'both axes are not observed' }) };
  }
  return { result: collected, cycle: await adjudicated({ ...observedCycle, adjudication: 'approved' }) };
}

/** Export d'une phase, tel qu'il a été collecté sous la tentative : absent s'il est illisible. */
async function exported(resultDirectory: string, name: string): Promise<{
  exportPath: string; directory: string; export: Record<string, unknown> | undefined; sessionId?: string }> {
  const directory = path.join(resultDirectory, COLLECTED_OUTPUT, name);
  const exportPath = path.join(directory, 'export.json');
  let file: Record<string, unknown> | undefined;
  try {
    file = asRecord(JSON.parse(await readFile(exportPath, 'utf8')));
  } catch {
    file = undefined;
  }
  return { exportPath, directory, export: file, sessionId: typeof file?.session_id === 'string' ? file.session_id : undefined };
}

/**
 * Clôt une invocation : ses preuves brutes sont rédigées puis rendues privées, et son export est
 * consulté à *chaque* invocation — c'est lui qui nomme l'arrêt, jamais le seul code de sortie.
 * Chaque plafond et l'annulation gardent donc leur propre diagnostic, et aucun n'est un succès,
 * même quand Vibe sort à zéro. Les deux transports passent par ici : une phase se lit pareil en
 * sandbox et sur l'hôte.
 */
export async function concludedPhase(resultDirectory: string, name: string,
  run: { exitCode: number; stderr: string; stream: string }): Promise<PhaseOutcome> {
  // La rédaction précède la lecture des preuves, jamais l'inverse, y compris pour une phase arrêtée.
  const evidenceDirectory = path.join(resultDirectory, COLLECTED_OUTPUT, name);
  await redactEvidenceTree(evidenceDirectory);
  await restrictEvidence(evidenceDirectory);
  const phase = await exported(resultDirectory, name);
  const trace = phaseTrace(run.stream);
  // Un alias de modèle inconnu est refusé avant tout appel modèle : la cause est nommée, et la
  // liste des alias acceptés est celle que Vibe imprime, jamais une liste inventée par Slopify.
  const refusal = unknownModelRefusal(run.stderr);
  if (refusal) {
    return { exitCode: run.exitCode,
      report: [trace.message, refusal, `Evidence: ${phase.exportPath}`].filter(Boolean).join('\n\n'),
      diagnostics: [{ code: VIBE_UNKNOWN_MODEL, message: refusal }], ...trace };
  }
  const outcome = typeof phase.export?.outcome === 'string' ? phase.export.outcome : undefined;
  const limited = outcome === undefined ? undefined : VIBE_OUTCOME_CODES[outcome];
  const unfinished = outcome !== undefined && outcome !== 'finished';
  if (limited === undefined && !unfinished && run.exitCode === 0) {
    return { exitCode: run.exitCode, report: trace.message, diagnostics: [], ...trace };
  }
  const observed = lastLine(run.stderr) || 'the work is unfinished and its export is kept as evidence';
  const stopped = unfinished
    ? `Vibe ended the run with outcome ${outcome} (exit code ${run.exitCode}) instead of finishing: ${observed}.`
    : `Vibe exited with code ${run.exitCode}: ${observed}`;
  return { exitCode: run.exitCode,
    report: [trace.message, stopped, `Evidence: ${phase.exportPath}`].filter(Boolean).join('\n\n'),
    diagnostics: [{ code: limited ?? 'vibe_invocation_failed', message: stopped }], ...trace };
}

/** Trace d'une invocation, lue dans son flux : le dernier message assistant en est le verdict. */
export function phaseTrace(stream: string): PhaseTrace {
  return { message: lastAssistantMessage(stream), stream };
}

/**
 * Publie la sélection de la tentative, telle que les exports de la phase la prouvent : `model` et
 * `reasoningEffort` ne portent que ce que la session a réellement enregistré, le niveau étant *lu*
 * et jamais re-déduit de l'effort (la traduction n'est pas injective). L'alias passé en `--model`
 * garde sa place dans les preuves sous `requestedModel` quand l'export ne l'imprime pas : la
 * valeur demandée reste durable sans jamais être présentée comme observée.
 */
async function recordSelection(resultDirectory: string, name: string, task: VibeAttemptTask): Promise<void> {
  const observed = await observedSelection(path.join(resultDirectory, COLLECTED_OUTPUT, name));
  const requestedModel = observed.model === undefined ? task.model : undefined;
  const requestedEffort = task.effort ? VIBE_THINKING_LEVELS[task.effort] : undefined;
  const observedEffort = observed.reasoningEffort;
  const reasoningEffort = observedEffort ?? requestedEffort;
  if (observed.model === undefined && requestedModel === undefined && reasoningEffort === undefined) return;
  const selection = {
    ...(observed.model === undefined ? {} : { model: observed.model }),
    ...(requestedModel === undefined ? {} : { requestedModel }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(reasoningEffort === undefined ? {} : { source: observedEffort === undefined ? 'requested' as const : 'export' as const }),
  };
  await writeEvidenceFile(path.join(resultDirectory, AGENT_SELECTION_EVIDENCE), selection);
}

/**
 * Sélection effective d'une phase, *lue* dans ses preuves : le résumé d'index de la session — forme
 * réelle, `entry.metadata`, avec la forme historique `metadata` conservée — et, à défaut, la
 * configuration de l'export. Le niveau de raisonnement n'est jamais re-déduit de l'effort : la
 * traduction n'est pas injective, donc seul ce que la session a enregistré compte.
 */
async function observedSelection(directory: string): Promise<{ model?: string; reasoningEffort?: string }> {
  const summary = asRecord(await json(path.join(directory, 'session', 'listing-summary.json')));
  const metadata = asRecord(summary?.metadata) ?? asRecord(asRecord(summary?.entry)?.metadata);
  const config = asRecord(asRecord(await json(path.join(directory, 'export.json')))?.config);
  const model = text(metadata?.active_model) ?? text(config?.active_model);
  return { ...(model === undefined ? {} : { model }), reasoningEffort: text(metadata?.reasoning_effort) };
}

/**
 * Enregistre une phase observée : son export est la source, le flux n'y sert à rien. Elle entre
 * dans la preuve de session et son achèvement dans le journal de workflow, y compris quand elle a
 * échoué — une tentative sans preuve exploitable reste une tentative documentée.
 */
async function recordPhase(resultDirectory: string, phases: PhaseEvidence[], phase: string, exitCode: number,
  observed: { export: Record<string, unknown> | undefined; sessionId?: string }): Promise<void> {
  const file = observed.export;
  const selection = await observedSelection(path.join(resultDirectory, COLLECTED_OUTPUT, phase));
  const subagents = subagentsOf(file);
  phases.push({
    phase, exitCode,
    ...(observed.sessionId === undefined ? {} : { sessionId: observed.sessionId }),
    ...exportedFields(file),
    ...(selection.model === undefined ? {} : { model: selection.model }),
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    ...(subagents.length ? { subagents } : {}),
    exportPath: path.join(COLLECTED_OUTPUT, phase, 'export.json'),
    journalDir: path.join(COLLECTED_OUTPUT, phase, 'session'),
  });
  await appendWorkflowEvent(resultDirectory, { type: 'phase_finished', phase, exitCode,
    ...(observed.sessionId === undefined ? {} : { sessionId: observed.sessionId }),
    ...(typeof file?.outcome === 'string' ? { outcome: file.outcome } : {}) });
}

/** Champs d'export qui font la preuve d'une phase : issue, arrêt, erreur, usage, coût et plafonds. */
function exportedFields(file: Record<string, unknown> | undefined): Partial<PhaseEvidence> {
  if (!file) return {};
  return {
    ...(typeof file.outcome === 'string' ? { outcome: file.outcome } : {}),
    ...(file.stop_reason === null || file.stop_reason === undefined ? {} : { stopReason: file.stop_reason }),
    ...(file.error === null || file.error === undefined ? {} : { error: file.error }),
    ...(asRecord(file.usage) === undefined ? {} : { usage: file.usage }),
    ...(typeof file.cost_usd === 'number' ? { costUsd: file.cost_usd } : {}),
    ...(typeof file.steps === 'number' ? { steps: file.steps } : {}),
    ...(typeof file.started_at === 'string' ? { startedAt: file.started_at } : {}),
    ...(typeof file.ended_at === 'string' ? { endedAt: file.ended_at } : {}),
    ...(asRecord(file.limits) === undefined ? {} : { limits: file.limits }),
  };
}

/** Sous-agents observés dans l'export : la délégation prouvée par la session, jamais la promesse. */
function subagentsOf(file: Record<string, unknown> | undefined): EvidenceSubagent[] {
  if (!Array.isArray(file?.subagents)) return [];
  const subagents: EvidenceSubagent[] = [];
  for (const value of file.subagents) {
    const subagent = asRecord(value);
    if (!subagent) continue;
    subagents.push({
      ...(typeof subagent.agent_name === 'string' ? { agentName: subagent.agent_name } : {}),
      ...(typeof subagent.session_id === 'string' ? { sessionId: subagent.session_id } : {}),
      ...(typeof subagent.status === 'string' ? { status: subagent.status } : {}),
      ...(subagent.journal_dir === undefined ? {} : { journalDir: subagent.journal_dir as string | null }),
    });
  }
  return subagents;
}

/** Diagnostic d'un alias de modèle que Vibe ne connaît pas : nommé, jamais remplacé en silence. */
export const VIBE_UNKNOWN_MODEL = 'vibe_unknown_model';

/**
 * Message d'un alias refusé, ou `undefined` quand Vibe n'a pas refusé de modèle. Vibe nomme
 * l'alias et la liste des alias déclarés : les deux sont repris tels quels, la liste multi-lignes
 * étant repliée en une seule ligne lisible. Un alias Vibe porte des points (`mistral-medium-3.5`),
 * donc l'alias est capturé jusqu'au `. Available:` qui le termine, jamais sur la première espace.
 */
function unknownModelRefusal(stderr: string): string | undefined {
  const refused = /Unknown model: (.+?)\.?\s*Available: ([\s\S]*)/.exec(stderr);
  if (!refused) return undefined;
  const [, alias, available] = refused;
  const list = available.trim().replace(/\s*\r?\n\s*/g, ' ');
  return `Vibe refused the model alias "${alias}" before any model call: Unknown model: ${alias}. `
    + `Available: ${list}. Declare the task model as one of the aliases Vibe lists.`;
}

/** Contenu JSON d'un fichier de preuve, ou `undefined` quand il est absent ou illisible. */
async function json(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Chaîne non vide d'une valeur de preuve ; toute autre forme est ignorée. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * Niveau de raisonnement demandé par la tâche, traduit dans l'échelle de Vibe. Une tâche sans
 * effort explicite n'en reçoit aucun : Vibe garde le niveau configuré du modèle, comme avant #211.
 */
function thinkingArgs(task: VibeAttemptTask, freshSession: boolean): string[] {
  if (!task.effort || !freshSession) return [];
  return ['--thinking', VIBE_THINKING_LEVELS[task.effort]];
}

/**
 * Alias de modèle demandé par la tâche, passé à chaque session neuve : Vibe n'applique `--model`
 * qu'à l'ouverture d'une session, donc une correction garde celui que sa conversation a démarré
 * avec. Un alias inconnu n'est jamais remplacé par le modèle actif : Vibe sort en erreur et le
 * diagnostic le nomme (voir `concludedPhase`).
 */
function modelArgs(task: VibeAttemptTask, freshSession: boolean): string[] {
  if (!task.model || !freshSession) return [];
  return ['--model', task.model];
}

/**
 * Les quatre plafonds du run, passés à chaque invocation : un cycle de correction est un nouveau
 * run pour Vibe et reçoit donc son propre budget, comme la première phase et comme la revue.
 */
function budgetArgs(budgets: TaskRunBudgets | undefined): string[] {
  if (!budgets) return [];
  return [
    ...(budgets.turns === undefined ? [] : ['--max-turns', String(budgets.turns)]),
    ...(budgets.tokens === undefined ? [] : ['--max-tokens', String(budgets.tokens)]),
    ...(budgets.priceUsd === undefined ? [] : ['--max-price', String(budgets.priceUsd)]),
    ...(budgets.durationSeconds === undefined ? [] : ['--time-limit', String(budgets.durationSeconds)]),
  ];
}

/**
 * Répertoires qu'une phase peut lire en plus de son clone : le contexte gelé pour toutes, le diff
 * publié pour la revue, et rien d'autre. Aucune phase ne reçoit le répertoire de sortie de la
 * tentative : la revue n'atteint donc ni l'export ni le journal de session de l'implémenteur.
 */
function materialArgs(environment: VibeAttemptEnvironment, phase: 'implement' | 'review'): string[] {
  const directories = phase === 'review'
    ? [environment.paths.context, path.dirname(environment.paths.change)]
    : [environment.paths.context];
  return directories.flatMap(directory => ['--add-dir', directory]);
}

/**
 * Publie un fichier de matériel de revue en lecture seule : le revieweur le lit, rien ne le
 * réécrit. La permission est levée avant l'écriture, jamais après : un cycle suivant republie le
 * diff sur le même chemin.
 */
export async function publishReadOnly(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await chmod(file, 0o600).catch(() => undefined);
  await writeFile(file, content, { mode: 0o600 });
  await chmod(file, 0o400);
}

/**
 * Configuration de session écrite par l'adaptateur, et par lui seul : le plafond de sous-agents de
 * la revue y est déclaré, parce que Vibe 3.2.3 ne connaît aucune variable d'environnement pour ce
 * réglage. `agentPaths` nomme les profils revieweurs quand ils vivent hors du VIBE_HOME (mode
 * local) ; en sandbox ils sont installés dans le home Vibe, donc la liste reste vide.
 */
export function vibeSessionConfig(agentPaths: readonly string[] = []): string {
  return [
    '# Written by the Slopify Vibe adapter for one attempt only: the user configuration stays',
    '# authoritative and is never copied, and the independent review delegates one subagent per axis.',
    `max_subagents = ${REVIEW_AXES.length}`,
    ...(agentPaths.length === 0 ? [] : [`agent_paths = [${agentPaths.map(agentPath => JSON.stringify(agentPath)).join(', ')}]`]),
    '',
  ].join('\n');
}

/** Section propre à Vibe ajoutée au prompt socle du lot, qui reste écrit par l'exécuteur. */
function implementerSection(task: VibeAttemptTask, environment: VibeAttemptEnvironment): string {
  return [
    `Vibe harness section for task ${task.taskId}. Preserve the supplied user prompt verbatim.`,
    `Read the complete frozen specification at ${environment.paths.context}/spec.md.`,
    `Task baseline: ${task.taskBaseCommit}. Run baseline: ${task.runBaseCommit}.`,
    environment.skills,
    'Vibe has no append-system-prompt: this file replaces the product prompt, and repository AGENTS.md still applies.',
    `Actual execution stdout and stderr are streamed to ${environment.resultDirectory}/stdout.log and ${environment.resultDirectory}/stderr.log; commands at ${environment.resultDirectory}/commands.jsonl. Keep them intact as evidence.`,
    'Read repository AGENTS.md and every applicable standard before implementation.',
    'An independent review follows each implementation phase and is never yours to run: do not delegate it, and do not perform it yourself.',
    'End your final assistant message with exactly one standalone SLOPIFY_RESULT line. Missing or invalid verdicts fail the attempt.',
  ].join('\n');
}

/** Rôle du revieweur : une session neuve qui délègue les deux axes puis rend un verdict unique. */
function reviewerSection(task: VibeAttemptTask, environment: VibeAttemptEnvironment): string {
  const material = path.dirname(environment.paths.change);
  return [
    `You are the independent Vibe reviewer of task ${task.taskId}. You never see the implementer conversation.`,
    'Judge nothing yourself: delegate the Standards and the Spec axes, each to its own subagent.',
    `Use the task tool exactly twice, once with agent "standards" and once with agent "spec". Never spawn a third subagent.`,
    `Both subagents are read-only: they may inspect and report, and must never edit, commit or run a mutating command.`,
    `The frozen specification is at ${environment.paths.context}/spec.md.`,
    `The observed change is at ${environment.paths.change}, against the task baseline ${task.taskBaseCommit}.`,
    `Repository standards and instructions are in the working directory. ${environment.skills}`,
    'Approve only if both axes actually ran and neither found a breach. Report the concrete findings of each axis.',
    'End your final assistant message with exactly one standalone line: SLOPIFY_RESULT={"status":"succeeded"} to approve, or SLOPIFY_RESULT={"status":"failed","reason":"the concrete breaches to correct"} to reject.',
    'A rejection opens a correction cycle in the implementer conversation; an unproven approval is refused by the harness.',
  ].join('\n');
}

/** Prompt de la session revieweur : la mission concrète, sans le socle implémenteur. */
function reviewPrompt(task: VibeAttemptTask, environment: VibeAttemptEnvironment): string {
  return [
    `Review the work of task ${task.taskId} at ${environment.paths.workspace}.`,
    `Frozen specification: ${environment.paths.context}/spec.md. Observed change: ${environment.paths.change}.`,
    `Task baseline: ${task.taskBaseCommit}. Run baseline: ${task.runBaseCommit}.`,
    `Delegate the Standards axis to the "standards" subagent and the Spec axis to the "spec" subagent, then render your single verdict.`,
  ].join('\n');
}

/** Prompt d'une correction : le retour de revue, et rien qui réécrive le ticket. */
function correctionPrompt(task: VibeAttemptTask, environment: VibeAttemptEnvironment, rejection: string): string {
  return [
    `The independent review of task ${task.taskId} rejected your work:`,
    rejection,
    'Address every finding in this same conversation, keep the approved public interfaces, run the validations and commit.',
    `The frozen specification remains ${environment.paths.context}/spec.md.`,
    'End your final assistant message with exactly one standalone SLOPIFY_RESULT line.',
  ].join('\n');
}

/**
 * Profil TOML d'un axe : un sous-agent déclaré par l'adaptateur, restreint aux outils de
 * lecture. C'est la seule source de restriction par sous-agent chez Vibe.
 */
function reviewerProfile(axis: ReviewAxis, task: VibeAttemptTask, environment: VibeAttemptEnvironment): string {
  return [
    `display_name = ${tomlString(axis === 'standards' ? 'Standards review' : 'Spec review')}`,
    `description = ${tomlString(`Independent read-only ${axis} review of one Slopify ticket`)}`,
    'agent_type = "subagent"',
    'safety = "safe"',
    `enabled_tools = ${JSON.stringify(READ_ONLY_TOOLS).replaceAll(',', ', ')}`,
    `instructions = ${tomlString(reviewerInstructions(axis, task, environment))}`,
    '',
  ].join('\n');
}

/** Consigne d'un axe : ce qu'il juge, sur quelles preuves, en lecture seule. */
function reviewerInstructions(axis: ReviewAxis, task: VibeAttemptTask, environment: VibeAttemptEnvironment): string {
  const focus = axis === 'standards'
    ? 'Does the change follow the documented standards of this repository? Read AGENTS.md, every applicable instruction file and every standard it references. Distinguish a documented breach from a heuristic smell; repository standards override any baseline.'
    : 'Does the change match what the frozen specification asked for? Quote every missing, wrong or extra requirement.';
  return [
    `Perform only the ${axis} review of task ${task.taskId}. You are read-only and have no shell: report, never edit and never commit.`,
    focus,
    `Read the complete frozen specification at ${environment.paths.context}/spec.md.`,
    `Read the observed change at ${environment.paths.change}; it is the diff against the task baseline ${task.taskBaseCommit}.`,
    `${environment.skills} Read the official review skill as needed.`,
    'Report findings as a list of concrete breaches with the file and the requirement they violate, and say explicitly when an element is unverified instead of inferring it.',
  ].join('\n');
}

/**
 * Preuves de revue de la tentative : les cycles observés, leurs axes réellement exécutés et
 * l'identité de session de chaque revieweur. Écrit en 0600, comme les autres preuves.
 */
async function writeReviewEvidence(task: VibeAttemptTask, environment: VibeAttemptEnvironment,
  implementerSessionId: string, cycles: ReviewCycle[]): Promise<string | undefined> {
  if (!cycles.length) return undefined;
  const reviewPath = path.join(environment.resultDirectory, REVIEW_EVIDENCE);
  const evidence = {
    taskId: task.taskId, attemptId: task.attemptId, implementerSessionId,
    cycles: cycles.map(cycle => ({
      cycle: cycle.cycle, reviewerSessionId: cycle.reviewerSessionId, axes: cycle.axes,
      axesSource: cycle.axesSource, adjudication: cycle.adjudication, reason: cycle.reason,
    })),
  };
  await writeEvidenceFile(reviewPath, evidence);
  return reviewPath;
}

/**
 * Sortie d'une tentative arrêtée avant la première session — configuration non publiée, capacité
 * absente, profils revieweurs non installés : le journal de workflow est refermé comme pour une
 * tentative qui a couru, pour qu'aucune tentative ne reste ouverte dans les preuves.
 */
async function unreached(environment: VibeAttemptEnvironment, result: PhaseResult): Promise<PhaseResult> {
  await appendWorkflowEvent(environment.resultDirectory, { type: 'attempt_finished', exitCode: result.exitCode,
    diagnostics: result.diagnostics });
  return result;
}

/** Clôture la tentative : preuves de revue écrites, rapport lisible, diagnostics intacts. */
async function finish(task: VibeAttemptTask, environment: VibeAttemptEnvironment, phases: PhaseEvidence[],
  implementerSessionId: string, cycles: ReviewCycle[], reports: string[], result: PhaseResult): Promise<PhaseResult> {
  const reviewPath = await writeReviewEvidence(task, environment, implementerSessionId, cycles);
  // La preuve de session est écrite sur tous les chemins de sortie, succès comme échec : c'est elle
  // qui rend la tentative lisible sans relire ni le flux ni les journaux bruts.
  const sessionPath = await writeSessionEvidence(environment.resultDirectory, { taskId: task.taskId,
    attemptId: task.attemptId, implementerSessionId, phases });
  await appendWorkflowEvent(environment.resultDirectory, { type: 'attempt_finished', taskId: task.taskId,
    attemptId: task.attemptId, exitCode: result.exitCode, diagnostics: result.diagnostics });
  const summaries = cycles.map(cycle => `## Independent review cycle ${cycle.cycle}: ${cycle.adjudication}\n` +
    `${cycle.adjudication === 'rejected' ? `${cycle.reason ?? 'no reason given'}\n` : ''}` +
    `Axes observed (${cycle.axesSource ?? 'none'}): standards ${cycle.axes.standards ? 'ran' : 'unproven'}, ` +
    `spec ${cycle.axes.spec ? 'ran' : 'unproven'}.`);
  const evidence = [
    `Vibe implementer session ${implementerSessionId}; exported evidence at ${path.join(environment.resultDirectory, COLLECTED_OUTPUT)}.`,
    `Observed sessions: ${sessionPath}`,
    reviewPath ? `Observed review results: ${reviewPath}` : '',
  ].filter(Boolean).join(' ');
  const report = [...reports, ...summaries, evidence].filter(Boolean).join('\n\n');
  return { ...result, report: report || result.report, diagnostics: result.diagnostics };
}

/**
 * Axes que l'export de session prouve avoir exécutés ; fail closed sinon. Le flux n'est jamais
 * consulté : sa forme de sous-agent n'est vérifiée nulle part (`docs/vibe-stream-schema.md`), donc
 * une complétude affirmée par le flux ne serait qu'une auto-déclaration.
 */
function observedAxes(exported_: Record<string, unknown> | undefined):
  { axes: Record<ReviewAxis, boolean>; source?: 'export' } {
  const observed = new Set<string>();
  const subagents = exported_?.subagents;
  if (Array.isArray(subagents)) {
    for (const value of subagents) {
      const name = axisName(asRecord(value)?.agent_name);
      if (name) observed.add(name);
    }
  }
  const source = REVIEW_AXES.every(axis => observed.has(axis)) ? 'export' as const : undefined;
  return { axes: { standards: observed.has('standards'), spec: observed.has('spec') }, source };
}

/** Dernier segment d'un nom d'agent, dans la forme que l'export et le flux partagent. */
function axisName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().split('/').filter(Boolean).at(-1)?.toLowerCase();
  return name || undefined;
}

/** Un cycle dont l'invocation s'est arrêtée avant toute observation. */
function unknownCycle(cycle: number): ReviewCycle {
  return { cycle, axes: { standards: false, spec: false }, adjudication: 'invalid', reason: 'the review did not run' };
}

/** Texte du dernier message assistant du flux `--output streaming`, seule source du verdict. */
export function lastAssistantMessage(stream: string): string {
  let final = '';
  for (const line of stream.split(/\r?\n/)) {
    const entry = asRecord(parse(line));
    if (entry?.type !== 'message' || entry.role !== 'assistant' || !Array.isArray(entry.content)) continue;
    const text = entry.content.map(item => {
      const part = asRecord(item);
      return part?.type === 'text' && typeof part.text === 'string' ? part.text : '';
    }).filter(Boolean).join('\n');
    if (text) final = text;
  }
  return final;
}

/** Texte assistant observé d'une phase : le flux quand il est consommé, sinon le journal de session. */
async function observedMessage(directory: string, collected: PhaseOutcome): Promise<string> {
  return lastAssistantMessage(collected.stream) || journalMessage(directory);
}

/**
 * Dernier message assistant lu dans le journal de session : le point de reprise du tour
 * (`session/generations/<génération>/checkpoint.json`) porte `turn.outcome.output[].text`. La
 * génération courante est celle qu'annonce `session/CURRENT` ; à défaut, la dernière par ordre de
 * nom. Un journal absent ou d'une autre forme rend une chaîne vide, jamais une erreur : c'est le
 * repli documenté du flux, pas une seconde source de vérité.
 */
async function journalMessage(directory: string): Promise<string> {
  const current = asRecord(await json(path.join(directory, 'session', 'CURRENT')));
  const announced = typeof current?.generation === 'string' ? [current.generation] : [];
  const generations = path.join(directory, 'session', 'generations');
  let present: string[] = [];
  try {
    present = (await readdir(generations)).sort().reverse();
  } catch {
    present = [];
  }
  for (const generation of [...announced, ...present]) {
    const checkpoint = asRecord(await json(path.join(generations, generation, 'checkpoint.json')));
    const output = asRecord(asRecord(checkpoint?.turn)?.outcome)?.output;
    const text = Array.isArray(output)
      ? output.map(part => asRecord(part)?.text).filter(value => typeof value === 'string').join('\n')
      : typeof output === 'string' ? output : '';
    if (text) return text;
  }
  return '';
}

/** Preuves privées : répertoires en 0700, fichiers en 0600, y compris le journal de session. */
export async function restrictEvidence(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) await chmod(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600);
  await chmod(directory, 0o700);
}

export function failure(code: string, message: string, exitCode = 1): PhaseResult {
  return { exitCode, report: message, diagnostics: [{ code, message }] };
}

function phaseFailure(code: string, message: string, report: string, exportPath: string,
  trace: PhaseTrace = NO_TRACE): PhaseOutcome {
  return { exitCode: 1, report: [report, message, `Evidence: ${exportPath}`].filter(Boolean).join('\n\n'),
    diagnostics: [{ code, message }], ...trace };
}

/** Chaîne TOML : les échappements JSON sont un sous-ensemble valide d'une chaîne TOML de base. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function lastLine(text: string): string {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
