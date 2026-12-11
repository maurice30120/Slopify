import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

/** Verdict d'une revue simulée : les axes que l'export prouve, et l'issue rendue. */
export interface FakeVibeReview {
  /** Axes nommés par `export.json.subagents[].agent_name` : la preuve de complétude. */
  axes: readonly string[];
  verdict: 'approved' | 'rejected';
}

export interface FakeVibeOptions {
  /** Revues successives ; la dernière est rejouée quand la boucle en demande davantage. */
  reviews?: readonly FakeVibeReview[];
  /** Code de sortie de la phase implémenteur au lieu de zéro : un démarrage qui n'aboutit pas. */
  implementExitCode?: number;
  /** Code de sortie de la sonde `--version` : un binaire présent mais inutilisable. */
  versionExitCode?: number;
  /** Fichier où une phase en échec note le PID du descendant qu'elle laisse derrière elle. */
  childPidFile?: string;
  /**
   * Secret que la vraie CLI recopierait dans ses preuves brutes : le flux, l'export, le journal de
   * session et stderr. Aucune preuve persistée ne doit le contenir.
   */
  sentinel?: string;
  /** La phase n'écrit aucun flux sur stdout : seuls l'export et le journal de session restent. */
  silentStream?: boolean;
  /** La phase n'écrit ni export ni journal de session : la tentative n'a aucune preuve exploitable. */
  noEvidence?: boolean;
  /**
   * La session n'imprime ni modèle actif ni niveau de raisonnement : le résumé d'index et la
   * configuration de l'export restent muets, et seul l'alias demandé nomme la sélection.
   */
  silentSelection?: boolean;
  /** Champs ajoutés à l'export, comme une issue de plafond ou une erreur de fournisseur. */
  exportFields?: Record<string, unknown>;
}

/** Une invocation headless observée par le faux binaire, telle que le processus l'a reçue. */
export interface FakeVibeInvocation {
  phase: 'implement' | 'correction' | 'review';
  argv: string[];
  cwd: string;
  /** Le `config.toml` de projet que le vrai Vibe aurait lu, absent s'il n'en existe aucun. */
  projectConfig?: string;
}

/**
 * Écrit un faux binaire `vibe` dans `<root>/bin` : les commandes headless réelles s'y exécutent
 * sans réseau ni fournisseur. Il enregistre chaque invocation, écrit un `export.json` sous
 * `--output-dir` et rend le flux `--output streaming` que la vraie CLI produirait.
 */
export async function fakeVibeBinary(root: string, options: FakeVibeOptions = {}):
  Promise<{ bin: string; log: string; invocationCount: () => Promise<number> }> {
  const bin = path.join(root, 'bin');
  await mkdir(bin, { recursive: true });
  const log = path.join(bin, 'invocations.jsonl');
  await writeFile(path.join(bin, 'reviews.json'), JSON.stringify(options.reviews
    ?? [{ axes: ['standards', 'spec'], verdict: 'approved' }]));
  await writeFile(path.join(bin, 'implement-exit-code'), String(options.implementExitCode ?? 0));
  await writeFile(path.join(bin, 'version-exit-code'), String(options.versionExitCode ?? 0));
  await writeFile(path.join(bin, 'child-pid-file'), options.childPidFile ?? '');
  await writeFile(path.join(bin, 'sentinel'), options.sentinel ?? '');
  await writeFile(path.join(bin, 'silent-stream'), options.silentStream ? '1' : '');
  await writeFile(path.join(bin, 'no-evidence'), options.noEvidence ? '1' : '');
  await writeFile(path.join(bin, 'silent-selection'), options.silentSelection ? '1' : '');
  await writeFile(path.join(bin, 'export-fields.json'), JSON.stringify(options.exportFields ?? {}));
  await writeFile(path.join(bin, 'vibe'), script, { mode: 0o755 });
  const invocationCount = async () => {
    try {
      return (await readFile(log, 'utf8')).split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  return { bin, log, invocationCount };
}

/** Lit les invocations observées, dans l'ordre où les phases les ont produites. */
export async function viewInvocations(log: string): Promise<FakeVibeInvocation[]> {
  try {
    return (await readFile(log, 'utf8')).split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as FakeVibeInvocation);
  } catch {
    return [];
  }
}

/** Le faux binaire : une phase = un processus, son flux sur stdout et son export sous --output-dir. */
const script = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const here = __dirname;
const argv = process.argv.slice(2);
const value = name => { const at = argv.indexOf(name); return at < 0 ? undefined : argv[at + 1]; };
const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; } };
if (argv.includes('--version')) {
  process.stdout.write('vibe 3.2.3\n');
  process.exit(Number(read(path.join(here, 'version-exit-code')) || '0'));
}
const logPath = path.join(here, 'invocations.jsonl');
const seen = (read(logPath) || '').split('\n').filter(Boolean).map(line => JSON.parse(line));
const reviewer = String(value('--system-prompt-file') || '').endsWith('reviewer-system-prompt.md');
const phase = reviewer ? 'review' : (argv.includes('--resume') ? 'correction' : 'implement');
const cwd = process.cwd();
fs.appendFileSync(logPath, JSON.stringify({ phase, argv, cwd,
  projectConfig: read(path.join(cwd, '.vibe', 'config.toml')) }) + '\n');
const outputDir = value('--output-dir');
// Une phase qui n'aboutit pas sort non zéro sans rien écrire dans son clone.
const exitCode = Number(read(path.join(here, phase + '-exit-code')) || '0');
if (exitCode) {
  // Un démarrage qui n'aboutit pas laisse un descendant en arrière-plan : le groupe local doit
  // le récupérer, et l'attempt doit échouer proprement plutôt que de laisser un orphelin.
  const pidFile = read(path.join(here, 'child-pid-file'));
  if (pidFile) {
    const descendant = require('node:child_process').spawn('sleep', ['300'], { stdio: 'ignore' });
    fs.writeFileSync(pidFile, String(descendant.pid));
  }
  process.stderr.write('vibe: the ' + phase + ' run could not start\n');
  process.exit(exitCode);
}
const reviews = seen.filter(entry => entry.phase === 'review').length;
const sessionId = value('--session-id') || value('--resume') || 'reviewer-session-' + (reviews + 1);
const sentinel = read(path.join(here, 'sentinel')) || '';
const silentStream = read(path.join(here, 'silent-stream')) === '1';
const noEvidence = read(path.join(here, 'no-evidence')) === '1';
const silentSelection = read(path.join(here, 'silent-selection')) === '1';
const exported = Object.assign({ schema_version: 1, vibe_version: '3.2.3', outcome: 'finished',
  stop_reason: null, error: null, session_id: sessionId, steps: 2,
  usage: { input_tokens: 10299, output_tokens: 3, cached_input_tokens: 640, total_tokens: 10302 },
  cost_usd: 0.00290578, journal_dir: 'session', started_at: '2026-12-11T11:55:12.313934Z',
  ended_at: '2026-12-11T11:55:16.784104Z', exit_code: 0,
  limits: { max_turns: null, max_price: null, max_tokens: null, time_limit_s: null },
  config: { ...(silentSelection ? {} : { active_model: 'vibe-test-model' }), enable_subagents: true, max_subagents: 2 } },
  JSON.parse(read(path.join(here, 'export-fields.json')) || '{}'));
if (sentinel) {
  // Ce que la vraie CLI recopie sans le rédiger : la configuration effective, un avertissement, et
  // la commande de credential qu'elle a lue.
  exported.config.providers = [{ name: 'mistral', api_key_env_var: 'MISTRAL_API_KEY',
    extra_headers: { authorization: 'Bearer ' + sentinel }, credential_command: 'printf ' + sentinel }];
  exported.warnings = [{ message: 'provider retried with ' + sentinel }];
}
const planned = reviewer ? JSON.parse(read(path.join(here, 'reviews.json'))) : undefined;
const verdict = planned && planned[Math.min(reviews, planned.length - 1)];
if (reviewer) {
  exported.subagents = verdict.axes.map(axis => ({ session_id: axis + '-child', parent_session_id: sessionId,
    root_session_id: sessionId, agent_name: axis, agent_type: 'subagent', status: 'idle', model: 'vibe-test-model',
    usage: { input_tokens: 12, output_tokens: 2, cached_input_tokens: 0, total_tokens: 14 }, cost_usd: 0.0001,
    steps: 1, journal_dir: null }));
}
const finalText = reviewer
  ? (verdict.verdict === 'approved' ? 'approved\nSLOPIFY_RESULT={"status":"succeeded"}'
    : 'rejected\nSLOPIFY_RESULT={"status":"failed","reason":"the observed change does not match the specification"}')
  : phase === 'correction' ? 'vibe corrected report\nSLOPIFY_RESULT={"status":"succeeded"}'
    : 'vibe local report\nSLOPIFY_RESULT={"status":"succeeded"}';
if (!noEvidence) {
  // export.json et le journal de session : les deux seules preuves qui restent quand le flux n'est
  // pas consommé. Le dernier message assistant y est lisible dans le point de reprise du tour.
  fs.mkdirSync(path.join(outputDir, 'session', 'generations', '0000000000000020', 'journal'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'export.json'), JSON.stringify(exported, null, 2));
  fs.writeFileSync(path.join(outputDir, 'session', 'meta.json'), JSON.stringify({ session_id: sessionId,
    context_tokens: 10302, config: { active_model: 'vibe-test-model', model_name: 'vibe-test-model',
      ...(sentinel ? { api_key: sentinel } : {}) } }));
  fs.writeFileSync(path.join(outputDir, 'session', 'listing-summary.json'), JSON.stringify({ summary_version: 1,
    entry: { session_id: sessionId, metadata: { cwd: cwd, agent_name: 'accept-edits',
      ...(silentSelection ? {} : { active_model: 'vibe-test-model', reasoning_effort: 'max' }) },
      identity: { kind: reviewer ? 'root' : 'root', session_id: sessionId, depth: 0 } } }));
  fs.writeFileSync(path.join(outputDir, 'session', 'CURRENT'), JSON.stringify({ generation: '0000000000000020',
    session_id: sessionId, store_format: 'mistral.vibe.unified-session-store/v1' }));
  fs.writeFileSync(path.join(outputDir, 'session', 'generations', '0000000000000020', 'checkpoint.json'),
    JSON.stringify({ checkpoint_version: 1, last_finished_turn_id: 'turn-1',
      committed_token_usage: { input_tokens: 10299, output_tokens: 3, cached_input_tokens: 640 },
      turn: { type: 'terminal', turn_id: 'turn-1',
        outcome: { type: 'completed', output: [{ type: 'text', text: (sentinel ? sentinel + '\n' : '') + finalText }] } } }));
  fs.writeFileSync(path.join(outputDir, 'session', 'generations', '0000000000000020', 'journal',
    '0000000000000001.jsonl'), JSON.stringify({ type: 'projection_delta', sequence: 1 }) + '\n');
}
if (!reviewer) {
  fs.writeFileSync(path.join(cwd, phase === 'correction' ? 'corrected.txt' : 'vibe.txt'),
    phase === 'correction' ? 'vibe corrected result' : 'vibe local result');
}
if (silentStream) {
  if (sentinel) process.stderr.write('vibe: retried once, request ' + sentinel + '\n');
  process.exit(0);
}
if (sentinel) {
  process.stderr.write('vibe: reading the provider credential ' + sentinel + '\n');
  process.stdout.write(JSON.stringify({ type: 'notice', level: 'warning', message: 'retried with ' + sentinel,
    detail: { kind: 'provider_retry' } }) + '\n');
}
if (reviewer) {
  for (const axis of verdict.axes) {
    process.stdout.write(JSON.stringify({ type: 'agent_result', agent_path: '/root/' + axis,
      child_session_id: axis + '-child', outcome: 'completed', message: null, output: axis + ' review' }) + '\n');
  }
  process.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: finalText }],
    outcome: { type: 'committed' } }) + '\n');
} else {
  process.stdout.write(JSON.stringify({ type: 'effect', detail: { kind: 'file_write', path: 'vibe.txt' } }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'message', role: 'assistant',
    content: [{ type: 'text', text: finalText }], outcome: { type: 'committed' } }) + '\n');
}
process.exit(0);
`;
