import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { createEvidenceWriter, REDACTED, redactSecrets, redactText } from '../src/redaction.js';

test('a recursive key-name denylist redacts secret-shaped names at any depth', () => {
  const evidence = {
    outcome: 'finished',
    config: { providers: [{ name: 'mistral', api_key: 'plain-key', extra_headers: { authorization: 'whatever' } }] },
    warnings: [{ message: 'model switched', token: 'plain-token' }],
  };
  const redacted = redactSecrets(evidence) as typeof evidence;
  assert.equal(redacted.config.providers[0].api_key, REDACTED, 'a nested api key is redacted');
  assert.equal(redacted.config.providers[0].extra_headers.authorization, REDACTED, 'a nested header is redacted');
  assert.equal(redacted.warnings[0].token, REDACTED, 'a secret name inside an array is redacted');
  assert.equal(redacted.warnings[0].message, 'model switched', 'ordinary evidence survives');
  assert.equal(redacted.outcome, 'finished');
});

test('the denylist never destroys token accounting evidence', () => {
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12, cached_input_tokens: 0, max_tokens: 4096 };
  assert.deepEqual(redactSecrets(usage), usage, 'counters and caps are usage evidence, not secrets');
});

test('a value-shape scan redacts key-shaped and bearer values inside free text', () => {
  const evidence = {
    error: { message: 'provider rejected key sk-live-9f8b7c6d5e4a, retried with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig' },
    warnings: ['nested Authorization: Bearer abc123def456ghi'],
    summary: 'the run finished without any credential',
  };
  const redacted = redactSecrets(evidence) as typeof evidence;
  const serialised = JSON.stringify(redacted);
  assert.ok(!serialised.includes('sk-live-9f8b7c6d5e4a'), 'a key-shaped value never survives');
  assert.ok(!serialised.includes('eyJhbGciOiJIUzI1NiJ9'), 'a bearer token never survives');
  assert.ok(!serialised.includes('abc123def456ghi'), 'a nested bearer token never survives');
  assert.match(redacted.error.message, /provider rejected key \[redacted\]/);
  assert.equal(redacted.summary, 'the run finished without any credential', 'ordinary prose survives');
});

test('a JSONL evidence line stays parseable after its secret-name values are redacted', () => {
  const line = JSON.stringify({ type: 'start', command: 'sbx',
    args: ['-e', 'MISTRAL_API_KEY=plainvalueinargv', 'exec'], headers: { Authorization: 'plainvalueheader' },
    usage: { total_tokens: 12 } });
  const redacted = redactText(line);
  assert.ok(!redacted.includes('plainvalueinargv'), 'a credential in an argv assignment is redacted');
  assert.ok(!redacted.includes('plainvalueheader'), 'a credential named by its key is redacted');
  const parsed = JSON.parse(redacted) as { args: string[]; headers: Record<string, string>; usage: unknown };
  assert.equal(parsed.headers.Authorization, REDACTED);
  assert.equal(parsed.args[0], '-e', 'the shape of the record is preserved');
  assert.equal(parsed.args[2], 'exec');
  assert.deepEqual(parsed.usage, { total_tokens: 12 }, 'usage evidence survives in text mode too');
});

test('a streamed evidence log is redacted before it reaches the file', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-redaction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'stdout.log');
  const writer = createEvidenceWriter(file);
  // Le flux arrive par morceaux : la moitié d'un secret ne suffit pas à le reconnaître, donc la
  // ligne incomplète attend la fin de la ligne avant d'être rédigée puis écrite.
  writer.write('assistant: sk-live-9f8b');
  writer.write('7c6d5e4a\nready\nlast line without newline');
  writer.close();
  assert.equal(await readFile(file, 'utf8'),
    'assistant: [redacted]\nready\nlast line without newline', 'the split secret never lands on disk');
});

test('every evidence log is redacted, whatever the agent that produced it', async t => {
  // Une seule règle pour les trois runtimes : toute preuve que Slopify écrit est rédigée avant
  // persistance, sans exception par agent. Aucun appelant ne choisit de garder des octets bruts.
  const root = await mkdtemp(path.join(tmpdir(), 'slopify-redaction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'stdout.log');
  const writer = createEvidenceWriter(file);
  writer.write('partial line sk-live-9f8b');
  writer.write('7c6d5e4a');
  writer.close();
  assert.equal(await readFile(file, 'utf8'), 'partial line [redacted]',
    'the last incomplete line is redacted too, before it lands on disk');
});
