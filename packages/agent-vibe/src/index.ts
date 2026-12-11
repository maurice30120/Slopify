import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { agentOutcomeDiagnostics } from '@slopify/execution';
import type { TaskAgentAdapter, TaskAgentContext, TaskDiagnostic } from '@slopify/execution';

/** Image déclarative du worker Vibe ; `workers.image` de `.slopify/runtime.yaml` la remplace. */
export const VIBE_IMAGE = 'docker.io/sbx/vibe-image:latest';

/** Répertoire conteneur du prompt de rôle et du prompt figé de la tentative. */
const CONTAINER_CONFIG = '/tmp/slopify-vibe-config';
/** Répertoire conteneur de l'export et du journal de session Vibe. */
const CONTAINER_OUTPUT = '/tmp/slopify-vibe-output';
/** Seul hôte réseau autorisé : l'API du fournisseur, dont la clé est injectée par le proxy. */
const API_HOST = 'api.mistral.ai:443';
/** Fichiers de configuration copiés dans la sandbox avant l'invocation. */
const STAGED_FILES = ['system-prompt.md', 'prompt.txt'];

/**
 * Adaptateur Vibe : kit et image du worker, sonde de capacité, invocation headless
 * unique, verdict machine sur le dernier message assistant et preuves de tentative.
 * Aucun moteur d'exécution n'est importé : la sandbox fournit la commande routée.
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
      const outputPath = path.join(context.resultDirectory, 'vibe-output');
      const systemPromptPath = `${CONTAINER_CONFIG}/system-prompt.md`;
      const promptPath = `${CONTAINER_CONFIG}/prompt.txt`;
      await mkdir(configPath, { recursive: true });
      const sharedHarness = await readFile(path.join(context.containerContextPath, 'harness.txt'), 'utf8');
      await writeFile(path.join(configPath, 'system-prompt.md'),
        [sharedHarness, vibeSection(context)].join('\n'), { mode: 0o600 });
      await writeFile(path.join(configPath, 'prompt.txt'), context.prompt, { mode: 0o600 });
      const staged = await stage(context, configPath);
      if (staged) return staged;
      // La sonde précède tout appel modèle : une capacité absente ne consomme aucun jeton.
      const readiness = await context.command(['exec', context.sandboxName, 'sh', '-c',
        probeScript(context, systemPromptPath, promptPath)]);
      if (readiness.exitCode !== 0) {
        return { exitCode: readiness.exitCode, report: readiness.stderr, diagnostics: [{ code: 'vibe_capability',
          message: readiness.stderr.trim() || 'The Vibe binary, the official readonly skills and the prepared role prompt must be readable in the sandbox.' }] };
      }
      // L'identité durable est celle que l'adaptateur génère : c'est elle que `--resume` exigera.
      const sessionId = randomUUID();
      const run = await context.command(['exec', '-w', context.containerWorkspacePath, context.sandboxName,
        'vibe', '--prompt-file', promptPath, '--system-prompt-file', systemPromptPath,
        '--output', 'streaming', '--output-dir', CONTAINER_OUTPUT, '--workdir', context.containerWorkspacePath,
        '--session-id', sessionId, '--auto-approve', '--trust']);
      const finalMessage = lastAssistantMessage(run.stdout);
      // L'export et son journal sont copiés même en échec : la tentative garde sa trace.
      const collected = await context.command(['cp', `${context.sandboxName}:${CONTAINER_OUTPUT}`, outputPath]);
      if (collected.exitCode === 0) await restrict(outputPath);
      const observed = await exportedSessionId(outputPath);
      const diagnostics: TaskDiagnostic[] = [];
      if (run.exitCode !== 0) {
        diagnostics.push({ code: 'vibe_invocation_failed',
          message: `Vibe exited with code ${run.exitCode}: ${lastLine(run.stderr) || 'no failure was written to stderr.'}` });
      } else if (collected.exitCode !== 0) {
        diagnostics.push({ code: 'vibe_invocation_failed',
          message: `Cannot collect the Vibe export and session journal: ${collected.stderr || collected.stdout}` });
      } else if (observed === undefined) {
        diagnostics.push({ code: 'vibe_invocation_failed',
          message: `Vibe wrote no readable export.json in ${outputPath}, so the attempt has no durable session identity.` });
      } else if (observed !== sessionId) {
        diagnostics.push({ code: 'vibe_session_mismatch',
          message: `Vibe ran session ${observed} while the attempt started ${sessionId}; the durable identity is contradicted.` });
      } else {
        // Mêmes règles d'acceptation que Pi : une seule ligne SLOPIFY_RESULT dans le dernier message.
        diagnostics.push(...agentOutcomeDiagnostics(finalMessage));
      }
      const report = [finalMessage || lastLine(run.stderr), `Vibe session ${sessionId}; exported evidence at ${outputPath}.`]
        .filter(Boolean).join('\n\n') || run.stdout || run.stderr;
      return { exitCode: run.exitCode, report, diagnostics };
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
 * Crée le répertoire de configuration et y copie les fichiers préparés.
 * Rend un résultat en échec quand la copie ne peut pas être faite, `undefined` sinon.
 */
async function stage(context: TaskAgentContext, configPath: string):
  Promise<{ exitCode: number; report: string; diagnostics: TaskDiagnostic[] } | undefined> {
  const created = await context.command(['exec', context.sandboxName, 'mkdir', '-p', CONTAINER_CONFIG, CONTAINER_OUTPUT]);
  if (created.exitCode !== 0) {
    return { exitCode: created.exitCode, report: created.stderr, diagnostics: [{ code: 'vibe_invocation_failed',
      message: `Cannot create the Vibe configuration directory: ${created.stderr || created.stdout}` }] };
  }
  for (const relative of STAGED_FILES) {
    const copied = await context.command(['cp', path.join(configPath, relative), `${context.sandboxName}:${CONTAINER_CONFIG}/${relative}`]);
    if (copied.exitCode !== 0) {
      return { exitCode: copied.exitCode, report: copied.stderr, diagnostics: [{ code: 'vibe_invocation_failed',
        message: `Cannot provide the Vibe ${relative}: ${copied.stderr || copied.stdout}` }] };
    }
  }
  return undefined;
}

/**
 * Sonde de capacité : binaire présent, ressources de workflow lisibles et montées en
 * lecture seule, configuration préparée utilisable. Aucun appel modèle n'a lieu avant.
 */
function probeScript(context: TaskAgentContext, systemPromptPath: string, promptPath: string): string {
  const skills = shellQuote(context.skillsStore);
  return [
    'set -eu',
    'vibe --version',
    `for skill in implement tdd code-review; do test -r ${skills}/"$skill"/SKILL.md; done`,
    `options=$(findmnt -n -o OPTIONS -T ${skills}); case ",$options," in *,ro,*) ;; *) echo "Official skills are writable" >&2; exit 1;; esac`,
    `test -s ${shellQuote(systemPromptPath)}`,
    `test -s ${shellQuote(promptPath)}`,
  ].join('\n');
}

/** Section propre à Vibe ajoutée au prompt socle du lot, qui reste écrit par l'exécuteur. */
function vibeSection(context: TaskAgentContext): string {
  const evidence = path.dirname(context.containerContextPath);
  return [
    `Vibe harness section for task ${context.taskId}. Preserve the supplied user prompt verbatim.`,
    `Read the complete frozen specification at ${context.containerContextPath}/spec.md.`,
    `Task baseline: ${context.taskBaseCommit}. Run baseline: ${context.runBaseCommit}.`,
    `Official skills and all their resources are mounted readonly at ${context.skillsStore}.`,
    'Vibe has no append-system-prompt: this file replaces the product prompt, and repository AGENTS.md still applies.',
    `Actual execution stdout and stderr are streamed to ${evidence}/stdout.log and ${evidence}/stderr.log; commands at ${evidence}/commands.jsonl. Keep them intact as evidence.`,
    'Read repository AGENTS.md and every applicable standard before implementation.',
    'End your final assistant message with exactly one standalone SLOPIFY_RESULT line. Missing or invalid verdicts fail the attempt.',
  ].join('\n');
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

/** Identité de session réellement persistée par Vibe dans son export, absente s'il est illisible. */
async function exportedSessionId(outputPath: string): Promise<string | undefined> {
  try {
    const exported = record(JSON.parse(await readFile(path.join(outputPath, 'export.json'), 'utf8')));
    return typeof exported?.session_id === 'string' ? exported.session_id : undefined;
  } catch {
    return undefined;
  }
}

/** Preuves privées : répertoires en 0700, fichiers en 0600, y compris le journal de session. */
async function restrict(directory: string): Promise<void> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) await chmod(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600);
  await chmod(directory, 0o700);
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
