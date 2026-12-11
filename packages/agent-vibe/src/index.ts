import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { TaskAgentAdapter, TaskAgentContext } from '@slopify/execution';
import { failure, lastAssistantMessage, restrictEvidence, REVIEW_AXES, runVibeAttempt, stoppedPhase, VIBE_CONFIG_FILE } from './attempt.js';
import { redactEvidenceTree } from './evidence.js';
import type { VibeAttemptEnvironment } from './attempt.js';

export { IMPLEMENTER_PROMPT, REVIEW_AXES, REVIEWER_PROMPT, runVibeAttempt, stoppedPhase, restrictEvidence, TASK_PROMPT, VIBE_CONFIG_FILE, VIBE_UNKNOWN_MODEL } from './attempt.js';
export type { PhaseOutcome, PhaseResult, ReviewAxis, VibeAttemptEnvironment, VibeAttemptTask, VibePaths } from './attempt.js';
export { EVENTS_EVIDENCE, redactEvidenceTree, REVIEW_EVIDENCE, SESSION_EVIDENCE, writeEvidenceFile, writeSessionEvidence }
  from './evidence.js';
export type { EvidenceSubagent, PhaseEvidence } from './evidence.js';

/** Image déclarative du worker Vibe ; `workers.image` de `.slopify/runtime.yaml` la remplace. */
export const VIBE_IMAGE = 'docker.io/sbx/vibe-image:latest';

/** Répertoire conteneur des prompts de rôle, des prompts de phase et des profils revieweurs. */
const CONTAINER_CONFIG = '/tmp/slopify-vibe-config';
/** Répertoire conteneur des exports et journaux de session, un sous-répertoire par phase. */
const CONTAINER_OUTPUT = '/tmp/slopify-vibe-output';
/** Seul hôte réseau autorisé : l'API du fournisseur, dont la clé est injectée par le proxy. */
const API_HOST = 'api.mistral.ai:443';

/**
 * Adaptateur Vibe en sandbox : kit et image du worker, sonde de capacité, invocation headless par
 * phase et collecte des preuves à travers `sbx`. Les phases elles-mêmes viennent de
 * `runVibeAttempt`, partagées avec le mode local : seul le transport change.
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
      // L'effort et les plafonds du run sont des faits de la tentative : le moteur de phases les
      // applique à chaque invocation, identiquement en sandbox et sur l'hôte (#211).
      return runVibeAttempt({ taskId: context.taskId, attemptId: context.attemptId, prompt: context.prompt,
        taskBaseCommit: context.taskBaseCommit, runBaseCommit: context.runBaseCommit,
        ...(context.model ? { model: context.model } : {}), ...(context.effort ? { effort: context.effort } : {}),
        ...(context.budgets ? { budgets: context.budgets } : {}) },
      sandboxEnvironment(context));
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
 * Transport sandbox : les fichiers sont écrits sous la tentative puis copiés dans la sandbox, et
 * chaque phase est une commande `sbx` routée par l'exécuteur.
 */
function sandboxEnvironment(context: TaskAgentContext): VibeAttemptEnvironment {
  const configPath = path.join(context.resultDirectory, 'vibe-config');
  return {
    resultDirectory: context.resultDirectory,
    paths: {
      workspace: context.containerWorkspacePath,
      context: context.containerContextPath,
      change: path.join(path.dirname(context.containerContextPath), 'vibe-review', 'change.patch'),
      config: CONTAINER_CONFIG,
      output: CONTAINER_OUTPUT,
    },
    skills: `Official skills and all their resources are mounted readonly at ${context.skillsStore}; the official review skill is at ${context.skillsStore}/code-review/SKILL.md.`,
    sessionConfig: sessionConfig(),
    readHarness: async () => readFile(path.join(context.containerContextPath, 'harness.txt'), 'utf8'),
    async publish(files) {
      await mkdir(path.join(configPath, 'agents'), { recursive: true });
      for (const [relative, content] of files) {
        await writeFile(path.join(configPath, relative), content, { mode: 0o600 });
      }
      const created = await context.command(['exec', context.sandboxName, 'mkdir', '-p',
        CONTAINER_CONFIG, `${CONTAINER_CONFIG}/agents`, CONTAINER_OUTPUT]);
      if (created.exitCode !== 0) {
        return failure('vibe_invocation_failed', `Cannot create the Vibe configuration directory: ${created.stderr || created.stdout}`);
      }
      for (const relative of files.keys()) {
        const copied = await context.command(['cp', path.join(configPath, relative),
          `${context.sandboxName}:${CONTAINER_CONFIG}/${relative}`]);
        if (copied.exitCode !== 0) {
          return failure('vibe_invocation_failed', `Cannot provide the Vibe ${relative}: ${copied.stderr || copied.stdout}`);
        }
      }
      return undefined;
    },
    async probe() {
      const readiness = await context.command(['exec', context.sandboxName, 'sh', '-c', probeScript(context)]);
      if (readiness.exitCode === 0) return undefined;
      return failure('vibe_capability', readiness.stderr.trim()
        || 'The Vibe binary, the official readonly skills, the prepared role prompts and the prepared session configuration must be readable in the sandbox.');
    },
    async installReviewers() {
      const installed = await context.command(['exec', context.sandboxName, 'sh', '-c', installReviewerSetup()]);
      if (installed.exitCode === 0) return undefined;
      return failure('vibe_capability',
        `Cannot install the read-only reviewer profiles and the subagent cap: ${installed.stderr || installed.stdout}`);
    },
    async publishChange() {
      const directory = path.join(context.resultDirectory, 'vibe-review');
      await mkdir(directory, { recursive: true });
      const diff = await context.command(['exec', '-w', context.containerWorkspacePath, context.sandboxName,
        'git', 'diff', context.taskBaseCommit]);
      if (diff.exitCode !== 0) {
        return failure('vibe_invocation_failed', `Cannot read the change under review: ${diff.stderr || diff.stdout}`);
      }
      await writeFile(path.join(directory, 'change.patch'), diff.stdout, { mode: 0o600 });
      return undefined;
    },
    async runPhase(name, args) {
      const created = await context.command(['exec', context.sandboxName, 'mkdir', '-p', `${CONTAINER_OUTPUT}/${name}`]);
      if (created.exitCode !== 0) {
        return { ...failure('vibe_invocation_failed',
          `Cannot create the Vibe output directory ${CONTAINER_OUTPUT}/${name}: ${created.stderr || created.stdout}`), message: '', stream: '' };
      }
      const run = await context.command(['exec', '-w', context.containerWorkspacePath, context.sandboxName, 'vibe', ...args]);
      const collected = await context.command(['cp', `${context.sandboxName}:${CONTAINER_OUTPUT}/${name}`,
        path.join(context.resultDirectory, 'vibe-output', name)]);
      if (collected.exitCode === 0) {
        // La copie brute est transitoire : l'export et le journal sont rédigés puis rendus privés
        // avant d'être lus, y compris quand la phase s'est arrêtée sur un plafond.
        const evidence = path.join(context.resultDirectory, 'vibe-output', name);
        await redactEvidenceTree(evidence);
        await restrictEvidence(evidence);
      }
      const message = lastAssistantMessage(run.stdout);
      if (run.exitCode !== 0) {
        // Un arrêt sur plafond garde son propre diagnostic, lu dans l'export collecté.
        return stoppedPhase(context.resultDirectory, name, run.exitCode, run.stderr, { message, stream: run.stdout });
      }
      if (collected.exitCode !== 0) {
        return { ...failure('vibe_invocation_failed',
          `Cannot collect the Vibe export and session journal: ${collected.stderr || collected.stdout}`), message, stream: run.stdout };
      }
      return { exitCode: 0, report: message, diagnostics: [], message, stream: run.stdout };
    },
  };
}

/**
 * Configuration de session écrite par l'adaptateur : le plafond de sous-agents de la revue y est
 * déclaré, parce que Vibe 3.2.3 ne connaît aucune variable d'environnement pour ce réglage. Le
 * fichier ne porte que ce que l'adaptateur possède : tout le reste reste aux défauts de Vibe.
 */
function sessionConfig(): string {
  return [
    '# Written by the Slopify Vibe adapter: the independent review delegates one subagent per axis.',
    `max_subagents = ${REVIEW_AXES.length}`,
    '',
  ].join('\n');
}

/**
 * Déclare les deux profils revieweurs et le plafond de sous-agents dans le VIBE_HOME de la
 * sandbox : la seule source où Vibe découvre un sous-agent et où il lit `max_subagents`. Le
 * fichier de configuration n'est créé que si l'adaptateur possède ce home : une configuration
 * déjà là appartient à l'utilisateur (mode local, #212), elle n'est jamais écrasée, et la revue
 * ne s'ouvre pas tant que le plafond n'est pas déclaré.
 */
function installReviewerSetup(): string {
  return [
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

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
