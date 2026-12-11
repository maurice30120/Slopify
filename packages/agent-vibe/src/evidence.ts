import type { Dirent } from 'node:fs';
import { appendFile, readFile, readdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { redactSecrets, redactText } from '@slopify/execution';

/**
 * Preuves durables d'une tentative Vibe, dans le format que le run utilise déjà pour les autres
 * agents : un fichier JSON normalisé par famille de preuve, et un journal JSONL d'événements de
 * workflow. Les preuves brutes de Vibe — `export.json`, journal de session, flux, commandes —
 * restent sous le répertoire de la tentative, à côté de ces fichiers normalisés.
 *
 * Toute écriture passe par `redactSecrets` : la rédaction a lieu avant la persistance, jamais à la
 * lecture, et une preuve déjà écrite ne contient aucun secret.
 */

/** Sessions observées de la tentative : identité, issue, usage et sous-agents de chaque phase. */
export const SESSION_EVIDENCE = 'vibe-sessions.json';
/** Événements de workflow de la tentative, une ligne JSON par événement, comme `commands.jsonl`. */
export const EVENTS_EVIDENCE = 'vibe-events.jsonl';
/** Revues indépendantes, au nom et au mode que l'adaptateur Pi utilise déjà pour les siennes. */
export const REVIEW_EVIDENCE = 'vibe-review-results.json';

/** Un sous-agent observé dans l'export d'une phase : sa preuve de délégation, jamais sa promesse. */
export interface EvidenceSubagent {
  agentName?: string;
  sessionId?: string;
  status?: string;
  /** Répertoire du journal du sous-agent, tel que l'export le nomme. */
  journalDir?: string | null;
}

/** Une phase observée : ce que son export prouve, et où ses preuves brutes sont conservées. */
export interface PhaseEvidence {
  phase: string;
  /** Identité de session lue dans l'export ; absente quand l'export manque. */
  sessionId?: string;
  exitCode: number;
  outcome?: string;
  stopReason?: unknown;
  error?: unknown;
  usage?: unknown;
  costUsd?: number;
  steps?: number;
  startedAt?: string;
  endedAt?: string;
  limits?: unknown;
  model?: string;
  reasoningEffort?: string;
  subagents?: EvidenceSubagent[];
  /** Chemin relatif de l'export collecté, sous le répertoire de la tentative. */
  exportPath?: string;
  /** Chemin relatif du journal de session collecté. */
  journalDir?: string;
}

/**
 * Persiste une structure de preuve : recopiée, rédigée, puis écrite en 0600. Le mode privé est
 * celui de toutes les preuves de tentative, y compris quand le répertoire a déjà été créé.
 */
export async function writeEvidenceFile(file: string, value: unknown): Promise<string> {
  await writeFile(file, JSON.stringify(redactSecrets(value), null, 2), { mode: 0o600 });
  return file;
}

/** Session record de la tentative : l'en-tête de la tentative et une entrée par phase observée. */
export async function writeSessionEvidence(resultDirectory: string,
  record: Record<string, unknown> & { phases: PhaseEvidence[] }): Promise<string> {
  return writeEvidenceFile(path.join(resultDirectory, SESSION_EVIDENCE), record);
}

/**
 * Ajoute un événement de workflow au journal de la tentative. Le journal est ajouté au fil de
 * l'eau : une tentative interrompue garde les événements déjà observés, horodatés.
 */
export async function appendWorkflowEvent(resultDirectory: string, event: Record<string, unknown>): Promise<void> {
  const line = JSON.stringify(redactSecrets({ time: new Date().toISOString(), ...event }));
  await appendFile(path.join(resultDirectory, EVENTS_EVIDENCE), `${line}\n`, { mode: 0o600 });
}

/**
 * Rédige les preuves brutes d'une phase, fichier par fichier, avant que quiconque les lise :
 * l'export, le journal de session, ses générations et ses chunks. Vibe rédige déjà la copie qu'il
 * publie, mais pas tout ce qu'il écrit ; Slopify applique donc la même règle partout, et la forme
 * du document est conservée — un JSON reste un JSON lisible, une ligne JSONL reste une ligne.
 */
export async function redactEvidenceTree(directory: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { recursive: true, withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    await redactEvidenceFile(path.join(entry.parentPath, entry.name));
  }
}

/** Rédige un fichier de preuve, ou le laisse intact quand il n'est pas du texte. */
async function redactEvidenceFile(file: string): Promise<void> {
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch {
    return;
  }
  // Une preuve binaire (aucun cas connu aujourd'hui) ne se rédige pas sans se corrompre.
  if (content.includes('\u0000')) return;
  const redacted = redactDocument(content);
  if (redacted === content) return;
  await writeFile(file, redacted, { mode: 0o600 });
}

/** Rédige un document de preuve dans sa propre forme : le JSON entier, ou le texte ligne à ligne. */
function redactDocument(content: string): string {
  const trailing = content.endsWith('\n') ? '\n' : '';
  try {
    const parsed: unknown = JSON.parse(content);
    const indent = content.includes('\n') ? 2 : undefined;
    return JSON.stringify(redactSecrets(parsed), null, indent) + trailing;
  } catch {
    return content.split('\n').map(line => line ? redactText(line) : line).join('\n');
  }
}
