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
fs.mkdirSync(path.join(outputDir, 'session'), { recursive: true });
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
const exported = { schema_version: 1, outcome: 'finished', session_id: sessionId, exit_code: 0 };
if (reviewer) {
  const planned = JSON.parse(read(path.join(here, 'reviews.json')));
  const verdict = planned[Math.min(reviews, planned.length - 1)];
  exported.subagents = verdict.axes.map(axis => ({ session_id: axis + '-child', parent_session_id: sessionId,
    root_session_id: sessionId, agent_name: axis, agent_type: 'subagent', status: 'idle', journal_dir: null }));
  fs.writeFileSync(path.join(outputDir, 'export.json'), JSON.stringify(exported));
  fs.writeFileSync(path.join(outputDir, 'session', 'meta.json'), JSON.stringify({ session_id: sessionId }));
  for (const axis of verdict.axes) {
    process.stdout.write(JSON.stringify({ type: 'agent_result', agent_path: '/root/' + axis,
      child_session_id: axis + '-child', outcome: 'completed', message: null, output: axis + ' review' }) + '\n');
  }
  const text = verdict.verdict === 'approved' ? 'approved\nSLOPIFY_RESULT={"status":"succeeded"}'
    : 'rejected\nSLOPIFY_RESULT={"status":"failed","reason":"the observed change does not match the specification"}';
  process.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }],
    outcome: { type: 'committed' } }) + '\n');
  process.exit(0);
}
fs.writeFileSync(path.join(outputDir, 'export.json'), JSON.stringify(exported));
fs.writeFileSync(path.join(outputDir, 'session', 'meta.json'), JSON.stringify({ session_id: sessionId }));
fs.writeFileSync(path.join(cwd, phase === 'correction' ? 'corrected.txt' : 'vibe.txt'),
  phase === 'correction' ? 'vibe corrected result' : 'vibe local result');
process.stdout.write(JSON.stringify({ type: 'effect', detail: { kind: 'file_write', path: 'vibe.txt' } }) + '\n');
process.stdout.write(JSON.stringify({ type: 'message', role: 'assistant',
  content: [{ type: 'text', text: 'vibe local report\nSLOPIFY_RESULT={"status":"succeeded"}' }],
  outcome: { type: 'committed' } }) + '\n');
process.exit(0);
`;
