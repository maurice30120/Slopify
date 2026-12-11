import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { AGENT_SELECTION_EVIDENCE, agentOutcomeDiagnostics } from '@slopify/execution';
import type { TaskAgentAdapter, TaskAgentContext, TaskDiagnostic, TaskEffort, TaskRunBudgets } from '@slopify/execution';

/** Image déclarative du worker Vibe ; `workers.image` de `.slopify/runtime.yaml` la remplace. */
export const VIBE_IMAGE = 'docker.io/sbx/vibe-image:latest';

/** Répertoire conteneur des prompts de rôle, des prompts de phase et des profils revieweurs. */
const CONTAINER_CONFIG = '/tmp/slopify-vibe-config';
/** Répertoire conteneur des exports et journaux de session, un sous-répertoire par phase. */
const CONTAINER_OUTPUT = '/tmp/slopify-vibe-output';
/** Seul hôte réseau autorisé : l'API du fournisseur, dont la clé est injectée par le proxy. */
const API_HOST = 'api.mistral.ai:443';
/** Les deux axes de la revue indépendante, déclarés comme deux sous-agents distincts. */
const REVIEW_AXES = ['standards', 'spec'] as const;
type ReviewAxis = (typeof REVIEW_AXES)[number];
/** Les seuls outils Vibe qui ne peuvent pas modifier le dépôt : la lecture, et rien d'autre. */
const READ_ONLY_TOOLS = ['grep', 'read_file', 'skill'];
/** Trois rejets bloquent la tâche : aucune quatrième revue n'est ouverte. */
const MAX_REVIEWS = 3;
/** Configuration de session de Vibe, celle que l'adaptateur possède : le plafond y est déclaré. */
const VIBE_CONFIG_FILE = 'config.toml';
/** Fichiers de configuration copiés dans la sandbox avant la première invocation. */
const STAGED_FILES = ['implementer-system-prompt.md', 'reviewer-system-prompt.md', 'prompt.txt', 'review.txt',
  VIBE_CONFIG_FILE, ...REVIEW_AXES.map(axis => `agents/${axis}.toml`)];
/** Preuve normalisée des revues de la tentative, à côté de l'export brut de chaque phase. */
const REVIEW_EVIDENCE = 'vibe-review-results.json';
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
interface PhaseResult {
  exitCode: number;
  report: string;
  diagnostics: TaskDiagnostic[];
}

/** Une revue observée : ce que la session a prouvé, et ce que son verdict a décidé. */
interface ReviewCycle {
  cycle: number;
  reviewerSessionId?: string;
  axes: Record<ReviewAxis, boolean>;
  axesSource?: 'export' | 'stream';
  adjudication: 'approved' | 'rejected' | 'invalid' | 'incomplete';
  reason?: string;
}

/**
 * Adaptateur Vibe : kit et image du worker, sonde de capacité, invocation headless par phase,
 * boucle implémentation → revue indépendante à deux axes → corrections, verdict machine sur le
 * dernier message assistant et preuves de tentative. Aucun moteur d'exécution n'est importé :
 * la sandbox fournit la commande routée.
 */
export function createVibeTaskAdapter(): TaskAgentAdapter {
  return {
    agent: 'vibe',
    async prepare(context) {
      const kitPath = path.join(context.resultDirectory, 'vibe-kit');
      await mkdir(kitPath, { recursive: true });
      await writeFile(path.join(kitPath, 'spec.yaml'), JSON.stringify(vibeKit(), null, 2));
      const validation = await context.command(['kit', 'validate', kitPath, '--json']);
      if (validation.exitCode !== 0) throw new Error(`Vibe kit validation failed: ${validation.stderr || validation.stdout}`);
      return { createTarget: kitPath, createMounts: [`${context.skillsStore}:ro`] };
    },
    async run(context) {
      const configPath = path.join(context.resultDirectory, 'vibe-config');
      await mkdir(path.join(configPath, 'agents'), { recursive: true });
      const sharedHarness = await readFile(path.join(context.containerContextPath, 'harness.txt'), 'utf8');
      await writeFile(path.join(configPath, 'implementer-system-prompt.md'),
        [sharedHarness, implementerSection(context)].join('\n'), { mode: 0o600 });
      await writeFile(path.join(configPath, 'reviewer-system-prompt.md'), reviewerSection(context), { mode: 0o600 });
      await writeFile(path.join(configPath, 'prompt.txt'), context.prompt, { mode: 0o600 });
      await writeFile(path.join(configPath, 'review.txt'), reviewPrompt(context), { mode: 0o600 });
      for (const axis of REVIEW_AXES) {
        await writeFile(path.join(configPath, 'agents', `${axis}.toml`), reviewerProfile(axis, context), { mode: 0o600 });
      }
      await writeFile(path.join(configPath, VIBE_CONFIG_FILE), vibeConfig(), { mode: 0o600 });
      const staged = await stage(context, configPath);
      if (staged) return staged;
      // La sonde précède tout appel modèle : une capacité absente ne consomme aucun jeton.
      const readiness = await context.command(['exec', context.sandboxName, 'sh', '-c', probeScript(context)]);
      if (readiness.exitCode !== 0) {
        return { exitCode: readiness.exitCode, report: readiness.stderr, diagnostics: [{ code: 'vibe_capability',
          message: readiness.stderr.trim() || 'The Vibe binary, the official readonly skills, the prepared role prompts and the prepared session configuration must be readable in the sandbox.' }] };
      }
      const setup = await installReviewerSetup(context);
      if (setup) return setup;

      // L'identité durable est celle que l'adaptateur génère : c'est elle que `--resume` exigera.
      const implementerSessionId = randomUUID();
      const cycles: ReviewCycle[] = [];
      const reports: string[] = [];
      let implementation = await implement(context, configPath, implementerSessionId, 1, undefined);
      reports.push(implementation.report);
      if (implementation.diagnostics.length) {
        return finish(context, implementerSessionId, cycles, reports, implementation);
      }
      let rejection: string | undefined;
      for (let cycle = 1; cycle <= MAX_REVIEWS; cycle++) {
        const observed = await review(context, implementerSessionId, cycle);
        cycles.push(observed.cycle);
        reports.push(observed.result.report);
        if (observed.result.diagnostics.length) {
          return finish(context, implementerSessionId, cycles, reports, observed.result);
        }
        if (observed.cycle.adjudication === 'approved') {
          return finish(context, implementerSessionId, cycles, reports, observed.result);
        }
        rejection = observed.cycle.reason;
        // Un rejet ouvre un cycle de correction dans la conversation de l'implémenteur, jamais après
        // le troisième : la tâche est bloquée sans quatrième cycle.
        if (cycle === MAX_REVIEWS) break;
        implementation = await implement(context, configPath, implementerSessionId, cycle + 1, rejection);
        reports.push(implementation.report);
        if (implementation.diagnostics.length) {
          return finish(context, implementerSessionId, cycles, reports, implementation);
        }
      }
      return finish(context, implementerSessionId, cycles, reports, failure('vibe_review_rejected',
        `The independent review rejected the work ${MAX_REVIEWS} times; the task is blocked without a further cycle. Last reason: ${rejection ?? 'none given'}`));
    },
  };
}

/** Kit Vibe : image déclarative, hôte API unique et clé du fournisseur gérée par le proxy. */
function vibeKit(): Record<string, unknown> {
  return {
    schemaVersion: '2', kind: 'sandbox', name: 'slopify-vibe-mistral',
    displayName: 'Slopify Vibe with Mistral',
    description: 'Vibe task execution with proxy-managed Mistral credentials',
    sandbox: { image: VIBE_IMAGE, entrypoint: ['vibe'] },
    agentInstructions: { filename: 'AGENTS.md' },
    permissions: { network: { allow: [API_HOST] } },
    credentials: [{ service: 'mistral', apiKey: {
      name: 'MISTRAL_API_KEY', proxyManaged: true,
      inject: [{ domain: 'api.mistral.ai', header: 'Authorization', format: 'Bearer %s' }],
    } }],
  };
}

/**
 * Une phase implémenteur : la première ouvre la session sous l'identité générée, chaque
 * correction reprend la même conversation, puis le verdict machine est adjugé.
 */
async function implement(context: TaskAgentContext, configPath: string, sessionId: string, phase: number,
  rejection: string | undefined): Promise<PhaseResult> {
  let promptFile = `${CONTAINER_CONFIG}/prompt.txt`;
  if (rejection !== undefined) {
    // Le retour de revue est le seul prompt de la correction : la conversation porte déjà le ticket.
    const relative = `correction-${phase}.txt`;
    await writeFile(path.join(configPath, relative), correctionPrompt(context, rejection), { mode: 0o600 });
    const copied = await context.command(['cp', path.join(configPath, relative), `${context.sandboxName}:${CONTAINER_CONFIG}/${relative}`]);
    if (copied.exitCode !== 0) {
      return failure('vibe_invocation_failed', `Cannot provide the Vibe ${relative}: ${copied.stderr || copied.stdout}`);
    }
    promptFile = `${CONTAINER_CONFIG}/${relative}`;
  }
  const name = phase === 1 ? 'implement' : `correction-${phase}`;
  const args = ['exec', '-w', context.containerWorkspacePath, context.sandboxName, 'vibe',
    '--prompt-file', promptFile, '--system-prompt-file', `${CONTAINER_CONFIG}/implementer-system-prompt.md`,
    '--output', 'streaming', '--output-dir', `${CONTAINER_OUTPUT}/${name}`, '--workdir', context.containerWorkspacePath,
    // `--thinking` n'est appliqué qu'à une session neuve : une correction reprend la conversation
    // ouverte au niveau de la tâche, et l'effort reste donc figé pour toute la tentative.
    ...thinkingArgs(context, rejection === undefined),
    ...(rejection === undefined ? ['--session-id', sessionId] : ['--resume', sessionId]), ...budgetArgs(context.budgets),
    '--auto-approve', '--trust'];
  const collected = await invoke(context, name, args);
  if (collected.diagnostics.length) return collected;
  const observed = await exported(context, name);
  if (observed.sessionId === undefined) {
    return phaseFailure('vibe_invocation_failed',
      `Vibe wrote no readable export.json in ${observed.exportPath}, so the attempt has no durable session identity.`,
      collected.report, observed.exportPath);
  }
  // La sélection effective est relevée sur la session qui ouvre la conversation : c'est elle que
  // les corrections reprennent, et `--thinking` ne peut plus la changer ensuite.
  if (phase === 1) await recordSelection(context, name);
  if (observed.sessionId !== sessionId) {
    return phaseFailure('vibe_session_mismatch',
      `Vibe ran session ${observed.sessionId} while the attempt started ${sessionId}; the durable identity is contradicted.`,
      collected.report, observed.exportPath);
  }
  // Mêmes règles d'acceptation que Pi : une seule ligne SLOPIFY_RESULT dans le dernier message.
  return { ...collected, diagnostics: agentOutcomeDiagnostics(collected.message) };
}

/**
 * Une phase revieweur : une session neuve, sans `--session-id` ni `--resume`, qui délègue les
 * deux axes et rend son verdict. La complétude se prouve par l'export observé, jamais par
 * l'auto-déclaration du revieweur.
 */
async function review(context: TaskAgentContext, implementerSessionId: string, cycle: number):
  Promise<{ result: PhaseResult; cycle: ReviewCycle }> {
  const name = `review-${cycle}`;
  const material = await publishReviewMaterial(context);
  if (material) return { result: material, cycle: unknownCycle(cycle) };
  // Le plafond de sous-agents n'est pas une variable d'environnement de Vibe : il est déclaré
  // dans la configuration de session (`vibeConfig`), donc aucune surcharge n'est passée ici.
  const args = ['exec', '-w', context.containerWorkspacePath, context.sandboxName, 'vibe',
    '--prompt-file', `${CONTAINER_CONFIG}/review.txt`, '--system-prompt-file', `${CONTAINER_CONFIG}/reviewer-system-prompt.md`,
    '--output', 'streaming', '--output-dir', `${CONTAINER_OUTPUT}/${name}`, '--workdir', context.containerWorkspacePath,
    // Une revue ouvre une session neuve à chaque cycle : le niveau de la tâche s'y applique.
    ...thinkingArgs(context, true), ...budgetArgs(context.budgets), '--auto-approve', '--trust'];
  const collected = await invoke(context, name, args);
  if (collected.diagnostics.length) return { result: collected, cycle: unknownCycle(cycle) };
  const observed = await exported(context, name);
  const completeness = observedAxes(observed.export, collected.stream);
  const observedCycle: ReviewCycle = { cycle, reviewerSessionId: observed.sessionId, axes: completeness.axes,
    axesSource: completeness.source, adjudication: 'invalid' };
  // Une revue qui partage l'identité de l'implémenteur n'est pas indépendante : rien ne l'accepte.
  if (observed.sessionId === undefined || observed.sessionId === implementerSessionId) {
    return { result: phaseFailure('vibe_review_not_fresh',
      `The review ran session ${observed.sessionId ?? 'unknown'}, which is not a fresh session distinct from the implementer conversation ${implementerSessionId}.`,
      collected.report, observed.exportPath), cycle: { ...observedCycle, reason: 'not a fresh session' } };
  }
  // Le verdict est adjugé par les règles existantes : un rejet ouvre une correction, un verdict
  // illisible n'est jamais un succès et ne consomme aucun cycle.
  const [verdict] = agentOutcomeDiagnostics(collected.message);
  if (verdict?.code === 'agent_reported_failure') {
    return { result: collected, cycle: { ...observedCycle, adjudication: 'rejected', reason: verdict.message } };
  }
  if (verdict) {
    return { result: phaseFailure(verdict.code, `The independent review verdict is unusable: ${verdict.message}`,
      collected.report, observed.exportPath), cycle: { ...observedCycle, reason: verdict.message } };
  }
  // Une approbation sans les deux axes réellement exécutés est refusée, distinctement d'un rejet.
  if (completeness.source === undefined) {
    return { result: phaseFailure('vibe_review_incomplete',
      `The independent review approved the work without both axes: observed ${JSON.stringify(completeness.axes)} in the session export and the stream, which proves neither Standards nor Spec ran.`,
      collected.report, observed.exportPath),
    cycle: { ...observedCycle, adjudication: 'incomplete', reason: 'both axes are not observed' } };
  }
  return { result: collected, cycle: { ...observedCycle, adjudication: 'approved' } };
}

/** Matière en lecture seule de la revue : le changement observé, publié avant chaque cycle. */
async function publishReviewMaterial(context: TaskAgentContext): Promise<PhaseResult | undefined> {
  const directory = path.join(context.resultDirectory, 'vibe-review');
  await mkdir(directory, { recursive: true });
  const diff = await context.command(['exec', '-w', context.containerWorkspacePath, context.sandboxName,
    'git', 'diff', context.taskBaseCommit]);
  if (diff.exitCode !== 0) {
    return failure('vibe_invocation_failed', `Cannot read the change under review: ${diff.stderr || diff.stdout}`);
  }
  await writeFile(path.join(directory, 'change.patch'), diff.stdout, { mode: 0o600 });
  return undefined;
}

/**
 * Une invocation headless : répertoire de sortie créé, flux conservé, export copié même en échec.
 * La tentative garde sa trace dans tous les cas.
 */
async function invoke(context: TaskAgentContext, name: string, args: string[]): Promise<PhaseResult & { message: string; stream: string }> {
  const created = await context.command(['exec', context.sandboxName, 'mkdir', '-p', `${CONTAINER_OUTPUT}/${name}`]);
  if (created.exitCode !== 0) {
    return { ...failure('vibe_invocation_failed',
      `Cannot create the Vibe output directory ${CONTAINER_OUTPUT}/${name}: ${created.stderr || created.stdout}`), message: '', stream: '' };
  }
  const run = await context.command(args);
  const collected = await context.command(['cp', `${context.sandboxName}:${CONTAINER_OUTPUT}/${name}`,
    path.join(context.resultDirectory, 'vibe-output', name)]);
  if (collected.exitCode === 0) await restrict(path.join(context.resultDirectory, 'vibe-output', name));
  const message = lastAssistantMessage(run.stdout);
  if (run.exitCode !== 0) {
    // L'export nomme la cause de l'arrêt : chaque plafond et l'annulation gardent leur propre
    // diagnostic plutôt que de se fondre dans un échec ordinaire, et aucun n'est un succès.
    const observed = await exported(context, name);
    const outcome = typeof observed.export?.outcome === 'string' ? observed.export.outcome : undefined;
    const limited = outcome === undefined ? undefined : VIBE_OUTCOME_CODES[outcome];
    const observedFailure = `Vibe exited with code ${run.exitCode}: ${lastLine(run.stderr) || 'no failure was written to stderr.'}`
      + (outcome && outcome !== 'finished' ? ` (exported outcome ${outcome})` : '');
    const stopped = limited === undefined ? observedFailure
      : `Vibe ended the run with outcome ${outcome} (exit code ${run.exitCode}) instead of finishing: the work is `
        + 'unfinished and the export records the stopped run.';
    return { exitCode: run.exitCode, report: [message, stopped, `Evidence: ${observed.exportPath}`].filter(Boolean).join('\n\n'),
      diagnostics: [{ code: limited ?? 'vibe_invocation_failed', message: stopped }], message, stream: run.stdout };
  }
  if (collected.exitCode !== 0) {
    return { ...failure('vibe_invocation_failed',
      `Cannot collect the Vibe export and session journal: ${collected.stderr || collected.stdout}`), message, stream: run.stdout };
  }
  return { exitCode: 0, report: message, diagnostics: [], message, stream: run.stdout };
}

/**
 * Publie la sélection effective de la tentative, relevée dans les exports de la phase : le modèle
 * et le niveau de raisonnement que la session a réellement enregistrés. Le niveau est *lu*, jamais
 * re-déduit de l'effort (la traduction n'est pas injective), et une valeur que l'export ne prouve
 * pas est nommée comme demandée plutôt que présentée comme observée.
 */
async function recordSelection(context: TaskAgentContext, name: string): Promise<void> {
  const directory = path.join(context.resultDirectory, 'vibe-output', name);
  const summary = record(await json(path.join(directory, 'session', 'listing-summary.json')));
  const metadata = record(summary?.metadata);
  const config = record(record(await json(path.join(directory, 'export.json')))?.config);
  const model = text(metadata?.active_model) ?? text(config?.active_model);
  const observed = text(metadata?.reasoning_effort);
  const requested = context.effort ? VIBE_THINKING_LEVELS[context.effort] : undefined;
  const reasoningEffort = observed ?? requested;
  if (model === undefined && reasoningEffort === undefined) return;
  const selection = { ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }), source: observed === undefined ? 'requested' : 'export' };
  await writeFile(path.join(context.resultDirectory, AGENT_SELECTION_EVIDENCE), JSON.stringify(selection, null, 2), { mode: 0o600 });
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

/** Export d'une phase, tel qu'il a été copié sous la tentative : absent s'il est illisible. */
async function exported(context: TaskAgentContext, name: string):
  Promise<{ exportPath: string; export: Record<string, unknown> | undefined; sessionId?: string }> {
  const exportPath = path.join(context.resultDirectory, 'vibe-output', name, 'export.json');
  let file: Record<string, unknown> | undefined;
  try {
    file = record(JSON.parse(await readFile(exportPath, 'utf8')));
  } catch {
    file = undefined;
  }
  return { exportPath, export: file, sessionId: typeof file?.session_id === 'string' ? file.session_id : undefined };
}

/**
 * Crée le répertoire de configuration et y copie les prompts et les profils préparés.
 * Rend un résultat en échec quand la copie ne peut pas être faite, `undefined` sinon.
 */
async function stage(context: TaskAgentContext, configPath: string): Promise<PhaseResult | undefined> {
  const created = await context.command(['exec', context.sandboxName, 'mkdir', '-p',
    CONTAINER_CONFIG, `${CONTAINER_CONFIG}/agents`, CONTAINER_OUTPUT]);
  if (created.exitCode !== 0) {
    return failure('vibe_invocation_failed', `Cannot create the Vibe configuration directory: ${created.stderr || created.stdout}`);
  }
  for (const relative of STAGED_FILES) {
    const copied = await context.command(['cp', path.join(configPath, relative), `${context.sandboxName}:${CONTAINER_CONFIG}/${relative}`]);
    if (copied.exitCode !== 0) {
      return failure('vibe_invocation_failed', `Cannot provide the Vibe ${relative}: ${copied.stderr || copied.stdout}`);
    }
  }
  return undefined;
}

/**
 * Déclare les deux profils revieweurs et le plafond de sous-agents dans le VIBE_HOME de la
 * sandbox : la seule source où Vibe découvre un sous-agent et où il lit `max_subagents`. Le
 * fichier de configuration n'est créé que si l'adaptateur possède ce home : une configuration
 * déjà là appartient à l'utilisateur (mode local, #212), elle n'est jamais écrasée, et la revue
 * ne s'ouvre pas tant que le plafond n'est pas déclaré.
 */
async function installReviewerSetup(context: TaskAgentContext): Promise<PhaseResult | undefined> {
  const script = [
    'set -eu',
    'home=${VIBE_HOME:-$HOME/.vibe}',
    'mkdir -p "$home/agents"',
    ...REVIEW_AXES.map(axis => `cp ${shellQuote(`${CONTAINER_CONFIG}/agents/${axis}.toml`)} "$home/agents/${axis}.toml"`),
    `if test -e "$home/${VIBE_CONFIG_FILE}"; then`,
    `  echo "The Vibe home $home already holds a ${VIBE_CONFIG_FILE} the adapter does not own: it is never overwritten, and a review whose subagent cap is not declared never runs" >&2`,
    '  exit 1',
    'fi',
    `cp ${shellQuote(`${CONTAINER_CONFIG}/${VIBE_CONFIG_FILE}`)} "$home/${VIBE_CONFIG_FILE}"`,
  ].join('\n');
  const installed = await context.command(['exec', context.sandboxName, 'sh', '-c', script]);
  if (installed.exitCode === 0) return undefined;
  return failure('vibe_capability',
    `Cannot install the read-only reviewer profiles and the subagent cap: ${installed.stderr || installed.stdout}`);
}

/**
 * Sonde de capacité : binaire présent, ressources de workflow lisibles et montées en
 * lecture seule, configuration préparée utilisable. Aucun appel modèle n'a lieu avant.
 */
function probeScript(context: TaskAgentContext): string {
  const skills = shellQuote(context.skillsStore);
  return [
    'set -eu',
    'vibe --version',
    `for skill in implement tdd code-review; do test -r ${skills}/"$skill"/SKILL.md; done`,
    `options=$(findmnt -n -o OPTIONS -T ${skills}); case ",$options," in *,ro,*) ;; *) echo "Official skills are writable" >&2; exit 1;; esac`,
    `test -s ${shellQuote(`${CONTAINER_CONFIG}/implementer-system-prompt.md`)}`,
    `test -s ${shellQuote(`${CONTAINER_CONFIG}/reviewer-system-prompt.md`)}`,
    `test -s ${shellQuote(`${CONTAINER_CONFIG}/prompt.txt`)}`,
    `test -s ${shellQuote(`${CONTAINER_CONFIG}/${VIBE_CONFIG_FILE}`)}`,
  ].join('\n');
}

/**
 * Niveau de raisonnement demandé par la tâche, traduit dans l'échelle de Vibe. Une tâche sans
 * effort explicite n'en reçoit aucun : Vibe garde le niveau configuré du modèle, comme avant #211.
 */
function thinkingArgs(context: TaskAgentContext, freshSession: boolean): string[] {
  if (!context.effort || !freshSession) return [];
  return ['--thinking', VIBE_THINKING_LEVELS[context.effort]];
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

/** Section propre à Vibe ajoutée au prompt socle du lot, qui reste écrit par l'exécuteur. */
function implementerSection(context: TaskAgentContext): string {
  const evidence = path.dirname(context.containerContextPath);
  return [
    `Vibe harness section for task ${context.taskId}. Preserve the supplied user prompt verbatim.`,
    `Read the complete frozen specification at ${context.containerContextPath}/spec.md.`,
    `Task baseline: ${context.taskBaseCommit}. Run baseline: ${context.runBaseCommit}.`,
    `Official skills and all their resources are mounted readonly at ${context.skillsStore}.`,
    'Vibe has no append-system-prompt: this file replaces the product prompt, and repository AGENTS.md still applies.',
    `Actual execution stdout and stderr are streamed to ${evidence}/stdout.log and ${evidence}/stderr.log; commands at ${evidence}/commands.jsonl. Keep them intact as evidence.`,
    'Read repository AGENTS.md and every applicable standard before implementation.',
    'An independent review follows each implementation phase and is never yours to run: do not delegate it, and do not perform it yourself.',
    'End your final assistant message with exactly one standalone SLOPIFY_RESULT line. Missing or invalid verdicts fail the attempt.',
  ].join('\n');
}

/** Rôle du revieweur : une session neuve qui délègue les deux axes puis rend un verdict unique. */
function reviewerSection(context: TaskAgentContext): string {
  const material = path.join(path.dirname(context.containerContextPath), 'vibe-review');
  return [
    `You are the independent Vibe reviewer of task ${context.taskId}. You never see the implementer conversation.`,
    'Judge nothing yourself: delegate the Standards and the Spec axes, each to its own subagent.',
    `Use the task tool exactly twice, once with agent "standards" and once with agent "spec". Never spawn a third subagent.`,
    `Both subagents are read-only: they may inspect and report, and must never edit, commit or run a mutating command.`,
    `The frozen specification is at ${context.containerContextPath}/spec.md.`,
    `The observed change is at ${material}/change.patch, against the task baseline ${context.taskBaseCommit}.`,
    `Repository standards and instructions are in the working directory; the official review skill is readonly at ${context.skillsStore}/code-review/SKILL.md.`,
    'Approve only if both axes actually ran and neither found a breach. Report the concrete findings of each axis.',
    'End your final assistant message with exactly one standalone line: SLOPIFY_RESULT={"status":"succeeded"} to approve, or SLOPIFY_RESULT={"status":"failed","reason":"the concrete breaches to correct"} to reject.',
    'A rejection opens a correction cycle in the implementer conversation; an unproven approval is refused by the harness.',
  ].join('\n');
}

/** Prompt de la session revieweur : la mission concrète, sans le socle implémenteur. */
function reviewPrompt(context: TaskAgentContext): string {
  const material = path.join(path.dirname(context.containerContextPath), 'vibe-review');
  return [
    `Review the work of task ${context.taskId} at ${context.containerWorkspacePath}.`,
    `Frozen specification: ${context.containerContextPath}/spec.md. Observed change: ${material}/change.patch.`,
    `Task baseline: ${context.taskBaseCommit}. Run baseline: ${context.runBaseCommit}.`,
    `Delegate the Standards axis to the "standards" subagent and the Spec axis to the "spec" subagent, then render your single verdict.`,
  ].join('\n');
}

/** Prompt d'une correction : le retour de revue, et rien qui réécrive le ticket. */
function correctionPrompt(context: TaskAgentContext, rejection: string): string {
  return [
    `The independent review of task ${context.taskId} rejected your work:`,
    rejection,
    'Address every finding in this same conversation, keep the approved public interfaces, run the validations and commit.',
    `The frozen specification remains ${context.containerContextPath}/spec.md.`,
    'End your final assistant message with exactly one standalone SLOPIFY_RESULT line.',
  ].join('\n');
}

/**
 * Profil TOML d'un axe : un sous-agent déclaré par l'adaptateur, restreint aux outils de
 * lecture. C'est la seule source de restriction par sous-agent chez Vibe.
 */
function reviewerProfile(axis: ReviewAxis, context: TaskAgentContext): string {
  return [
    `display_name = ${tomlString(axis === 'standards' ? 'Standards review' : 'Spec review')}`,
    `description = ${tomlString(`Independent read-only ${axis} review of one Slopify ticket`)}`,
    'agent_type = "subagent"',
    'safety = "safe"',
    `enabled_tools = ${JSON.stringify(READ_ONLY_TOOLS).replaceAll(',', ', ')}`,
    `instructions = ${tomlString(reviewerInstructions(axis, context))}`,
    '',
  ].join('\n');
}

/** Consigne d'un axe : ce qu'il juge, sur quelles preuves, en lecture seule. */
function reviewerInstructions(axis: ReviewAxis, context: TaskAgentContext): string {
  const material = path.join(path.dirname(context.containerContextPath), 'vibe-review');
  const focus = axis === 'standards'
    ? 'Does the change follow the documented standards of this repository? Read AGENTS.md, every applicable instruction file and every standard it references. Distinguish a documented breach from a heuristic smell; repository standards override any baseline.'
    : 'Does the change match what the frozen specification asked for? Quote every missing, wrong or extra requirement.';
  return [
    `Perform only the ${axis} review of task ${context.taskId}. You are read-only and have no shell: report, never edit and never commit.`,
    focus,
    `Read the complete frozen specification at ${context.containerContextPath}/spec.md.`,
    `Read the observed change at ${material}/change.patch; it is the diff against the task baseline ${context.taskBaseCommit}.`,
    `Read repository files and the official review skill at ${context.skillsStore}/code-review/SKILL.md as needed.`,
    'Report findings as a list of concrete breaches with the file and the requirement they violate, and say explicitly when an element is unverified instead of inferring it.',
  ].join('\n');
}

/**
 * Configuration de session écrite par l'adaptateur : le plafond de sous-agents de la revue y est
 * déclaré, parce que Vibe 3.2.3 ne connaît aucune variable d'environnement pour ce réglage. Le
 * fichier ne porte que ce que l'adaptateur possède : tout le reste reste aux défauts de Vibe.
 */
function vibeConfig(): string {
  return [
    '# Written by the Slopify Vibe adapter: the independent review delegates one subagent per axis.',
    `max_subagents = ${REVIEW_AXES.length}`,
    '',
  ].join('\n');
}

/**
 * Preuves de revue de la tentative : les cycles observés, leurs axes réellement exécutés et
 * l'identité de session de chaque revieweur. Écrit en 0600, comme les autres preuves.
 */
async function writeReviewEvidence(context: TaskAgentContext, implementerSessionId: string,
  cycles: ReviewCycle[]): Promise<string | undefined> {
  if (!cycles.length) return undefined;
  const reviewPath = path.join(context.resultDirectory, REVIEW_EVIDENCE);
  const evidence = {
    taskId: context.taskId, attemptId: context.attemptId, implementerSessionId,
    cycles: cycles.map(cycle => ({
      cycle: cycle.cycle, reviewerSessionId: cycle.reviewerSessionId, axes: cycle.axes,
      axesSource: cycle.axesSource, adjudication: cycle.adjudication, reason: cycle.reason,
    })),
  };
  await writeFile(reviewPath, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  return reviewPath;
}

/** Clôture la tentative : preuves de revue écrites, rapport lisible, diagnostics intacts. */
async function finish(context: TaskAgentContext, implementerSessionId: string, cycles: ReviewCycle[],
  reports: string[], result: PhaseResult): Promise<PhaseResult> {
  const reviewPath = await writeReviewEvidence(context, implementerSessionId, cycles);
  const summaries = cycles.map(cycle => `## Independent review cycle ${cycle.cycle}: ${cycle.adjudication}\n` +
    `${cycle.adjudication === 'rejected' ? `${cycle.reason ?? 'no reason given'}\n` : ''}` +
    `Axes observed (${cycle.axesSource ?? 'none'}): standards ${cycle.axes.standards ? 'ran' : 'unproven'}, ` +
    `spec ${cycle.axes.spec ? 'ran' : 'unproven'}.`);
  const evidence = [
    `Vibe implementer session ${implementerSessionId}; exported evidence at ${path.join(context.resultDirectory, 'vibe-output')}.`,
    reviewPath ? `Observed review results: ${reviewPath}` : '',
  ].filter(Boolean).join(' ');
  const report = [...reports, ...summaries, evidence].filter(Boolean).join('\n\n');
  return { ...result, report: report || result.report, diagnostics: result.diagnostics };
}

/** Axes que l'export de session prouve avoir exécutés, puis le flux en repli ; fail closed sinon. */
function observedAxes(exported_: Record<string, unknown> | undefined, stream: string):
  { axes: Record<ReviewAxis, boolean>; source?: 'export' | 'stream' } {
  const fromExport = new Set<string>();
  const subagents = exported_?.subagents;
  if (Array.isArray(subagents)) {
    for (const value of subagents) {
      const name = axisName(record(value)?.agent_name);
      if (name) fromExport.add(name);
    }
  }
  const fromStream = streamedAxes(stream);
  const complete = (names: Set<string>) => REVIEW_AXES.every(axis => names.has(axis));
  const source = complete(fromExport) ? 'export' as const : complete(fromStream) ? 'stream' as const : undefined;
  const observed = source === 'export' ? fromExport : source === 'stream' ? fromStream : new Set<string>();
  return { axes: { standards: observed.has('standards'), spec: observed.has('spec') }, source };
}

/** Sous-agents nommés par le flux : `agent_result` et `effect` de type `subagent`. */
function streamedAxes(stream: string): Set<string> {
  const names = new Set<string>();
  for (const line of stream.split(/\r?\n/)) {
    const entry = record(parse(line));
    if (!entry) continue;
    if (entry.type === 'agent_result') {
      const name = axisName(entry.agent_name) ?? axisName(entry.agent_path);
      if (name) names.add(name);
    } else if (entry.type === 'effect') {
      const detail = record(entry.detail);
      if (detail?.kind !== 'subagent') continue;
      const name = axisName(detail.agent_name) ?? axisName(record(detail.input)?.agent);
      if (name) names.add(name);
    }
  }
  return names;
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
function lastAssistantMessage(stream: string): string {
  let final = '';
  for (const line of stream.split(/\r?\n/)) {
    const entry = record(parse(line));
    if (entry?.type !== 'message' || entry.role !== 'assistant' || !Array.isArray(entry.content)) continue;
    const text = entry.content.map(item => {
      const part = record(item);
      return part?.type === 'text' && typeof part.text === 'string' ? part.text : '';
    }).filter(Boolean).join('\n');
    if (text) final = text;
  }
  return final;
}

/** Preuves privées : répertoires en 0700, fichiers en 0600, y compris le journal de session. */
async function restrict(directory: string): Promise<void> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) await chmod(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600);
  await chmod(directory, 0o700);
}

function failure(code: string, message: string, exitCode = 1): PhaseResult {
  return { exitCode, report: message, diagnostics: [{ code, message }] };
}

function phaseFailure(code: string, message: string, report: string, exportPath: string): PhaseResult {
  return { exitCode: 1, report: [report, message, `Evidence: ${exportPath}`].filter(Boolean).join('\n\n'),
    diagnostics: [{ code, message }] };
}

/** Chaîne TOML : les échappements JSON sont un sous-ensemble valide d'une chaîne TOML de base. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function lastLine(text: string): string {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
