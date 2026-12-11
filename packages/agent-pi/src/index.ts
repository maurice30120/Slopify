import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { TaskAgentAdapter, TaskAgentContext } from '@slopify/execution';
import type { TaskDiagnostic } from '@slopify/execution';
import { agentOutcomeDiagnostics } from '@slopify/execution';

/** L'image Pi exige la configuration explicite de Mistral et l'exemple officiel de délégation. */
export function createPiTaskAdapter(): TaskAgentAdapter {
  return {
    agent: 'pi',
/** Coordonne cette étape du cycle de vie du pipeline, en préservant l'état durable et les erreurs observables. */
    async prepare(context) {
      const kitPath = path.join(context.resultDirectory, 'pi-kit');
      await mkdir(kitPath, { recursive: true });
      await writeFile(path.join(kitPath, 'spec.yaml'), JSON.stringify({
        schemaVersion: '2', kind: 'sandbox', name: 'slopify-pi-mistral',
        displayName: 'Slopify Pi with Mistral',
        description: 'Pi task execution with proxy-managed Mistral credentials',
        sandbox: { image: 'docker.io/sbx/pi-image:latest', entrypoint: ['pi'] },
        agentInstructions: { filename: 'AGENTS.md' },
        permissions: { network: { allow: ['api.mistral.ai:443'] } },
        credentials: [{ service: 'mistral', apiKey: {
          name: 'MISTRAL_API_KEY', proxyManaged: true,
          inject: [{ domain: 'api.mistral.ai', header: 'Authorization', format: 'Bearer %s' }],
        } }],
        environment: { variables: { PI_OFFLINE: '1', PI_TELEMETRY: '0' } },
      }, null, 2));
      const validation = await context.command(['kit', 'validate', kitPath, '--json']);
      if (validation.exitCode !== 0) throw new Error(`Pi kit validation failed: ${validation.stderr || validation.stdout}`);
      return { createTarget: kitPath, createMounts: [`${context.skillsStore}:ro`] };
    },
/** Coordonne cette étape du cycle de vie du pipeline, en préservant l'état durable et les erreurs observables. */
    async run(context) {
      const skillsPath = shellQuote(context.skillsStore);
      const readiness = await context.command(['exec', context.sandboxName, 'sh', '-c',
        `set -eu; for skill in implement tdd code-review; do test -r ${skillsPath}/"$skill"/SKILL.md; done; ` +
        `options=$(findmnt -n -o OPTIONS -T ${skillsPath}); case ",$options," in *,ro,*) ;; *) echo "Official skills are writable" >&2; exit 1;; esac; pi --version`]);
      if (readiness.exitCode !== 0) {
        return { exitCode: readiness.exitCode, report: readiness.stderr, diagnostics: [{ code: 'pi_capability',
          message: readiness.stderr || 'Pi and the readonly official skill resources must be available.' }] };
      }
      const extension = await context.command(['exec', context.sandboxName, 'sh', '-lc',
        'root=$(npm root -g) && file="$root/@earendil-works/pi-coding-agent/examples/extensions/subagent/index.ts" && test -r "$file" && test -r "${file%/*}/agents.ts" && printf "%s\\n" "$file"']);
      const extensionPath = extension.stdout.trim().split('\n').at(-1);
      if (extension.exitCode !== 0 || !extensionPath?.startsWith('/') || !extensionPath.endsWith('/subagent/index.ts')) {
        return { exitCode: 1, report: '', diagnostics: [{ code: 'pi_subagent_unavailable',
          message: 'Pi requires the official examples/extensions/subagent extension and its agents.ts resource in the installed Pi package.' }] };
      }
      const configPath = path.join(context.resultDirectory, 'pi-config');
      const containerConfig = '/tmp/slopify-pi-config';
      await mkdir(path.join(configPath, 'agents'), { recursive: true });
      await writeFile(path.join(configPath, 'models.json'), JSON.stringify({ providers: {
        'slopify-mistral': {
          baseUrl: 'https://api.mistral.ai', api: 'mistral-conversations', apiKey: '${MISTRAL_API_KEY}',
          models: [{ id: 'zai-glm-5-3', name: 'GLM-5.3', reasoning: true,
            input: ['text'], contextWindow: 1000000, maxTokens: 131072,
            thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
            compat: { supportsStore: false } }],
        },
      } }, null, 2));
      const officialReview = await readFile(path.join(context.skillsStore, 'code-review', 'SKILL.md'), 'utf8');
      for (const axis of ['standards', 'spec'] as const) {
        await writeFile(path.join(configPath, 'agents', `${axis}.md`), reviewerRole(axis, context, officialReview));
      }
      const harnessPath = path.join(configPath, 'harness.md');
      const sharedHarness = await readFile(path.join(context.containerContextPath, 'harness.txt'), 'utf8');
      const evidenceDirectory = path.dirname(context.containerContextPath);
      await writeFile(harnessPath, [sharedHarness,
        `Harness context for task ${context.taskId}. Preserve the supplied user prompt verbatim.`,
        `Read the complete frozen specification at ${context.containerContextPath}/spec.md.`,
        `Task baseline: ${context.taskBaseCommit}. Run baseline: ${context.runBaseCommit}.`,
        `Official skills and all their resources are mounted readonly at ${context.skillsStore}.`,
        `Follow implement with TDD at the approved public seams; commit when green. Skip the implement skill's final /code-review step: independent per-ticket Standards/Spec reviews are not required; the host runs one combined code review on the integration branch when it closes the batch.`,
        `If the ticket prompt itself delegates a review, run only that delegation.`,
        `Give a delegated reviewer the chosen fixed point (task baseline for implementation, run baseline for a delegated review of the integrated work).`,
        `Subagent delegation always carries the complete task parameter: single mode is {agent, task}, parallel mode is {tasks: [{agent, task}]}, chain mode is {chain: [{agent, task}]}. A call missing task is invalid and answers "Invalid parameters. Provide exactly one mode"; fix the call shape instead of repeating it.`,
        `Delegated reviewer agents are named standards and spec; any other agent name is rejected as unknown. Delegating a review of the integrated work means one parallel call to both.`,
        `Actual execution stdout and stderr are streamed to ${evidenceDirectory}/stdout.log and ${evidenceDirectory}/stderr.log; commands at ${evidenceDirectory}/commands.jsonl. Keep them intact as evidence for the host closing review.`,
        `Read repository AGENTS.md and every applicable standard before implementation.`,
        `Report final validations honestly.`,
      ].join('\n'));
      const created = await context.command(['exec', context.sandboxName, 'mkdir', '-p', `${containerConfig}/agents`]);
      if (created.exitCode !== 0) throw new Error(`Cannot create Pi configuration directory: ${created.stderr}`);
      for (const relative of ['models.json', 'harness.md', 'agents/standards.md', 'agents/spec.md']) {
        const copied = await context.command(['cp', path.join(configPath, relative), `${context.sandboxName}:${containerConfig}/${relative}`]);
        if (copied.exitCode !== 0) throw new Error(`Cannot provide Pi ${relative}: ${copied.stderr}`);
      }
      const result = await context.command(['exec', '-w', context.containerWorkspacePath,
        '-e', `PI_CODING_AGENT_DIR=${containerConfig}`, context.sandboxName,
        'pi', '--extension', extensionPath, '--offline', '--approve',
        '--provider', 'slopify-mistral', '--model', 'zai-glm-5-3',
        '--skill', context.skillsStore, '--append-system-prompt', `${containerConfig}/harness.md`,
        '--mode', 'json', '--print', context.prompt]);
      const diagnostics: TaskDiagnostic[] = [];
      const reports: string[] = [];
      let finalParentMessage = '';
      const reviews: unknown[] = [];
      for (const line of result.stdout.split(/\r?\n/)) {
        let event: Record<string, unknown> | undefined;
        try { event = record(JSON.parse(line)); } catch { continue; }
        if (!event) continue;
        const completedMessages = event.type === 'message_end' ? [event.message]
          : event.type === 'agent_end' && Array.isArray(event.messages) ? event.messages : [];
        for (const value of completedMessages) {
          const text = assistantText(value);
          if (text) { reports.push(text); finalParentMessage = text; }
          const message = record(value);
          if (message?.stopReason === 'error' || message?.stopReason === 'aborted' || message?.errorMessage) {
            const error = String(message.errorMessage || message.stopReason);
            diagnostics.push({ code: 'pi_provider_error', message: error });
            reports.push(`Observed Pi provider error: ${error}`);
          }
        }
        if (event.type !== 'tool_execution_end' || event.toolName !== 'subagent') continue;
        const toolResult = record(event.result);
        const details = record(toolResult?.details);
        const children = Array.isArray(details?.results) ? details.results : [];
        reviews.push({ isError: event.isError, result: event.result });
        if (event.isError === true) diagnostics.push({ code: 'pi_subagent_error', message: 'Pi subagent tool failed.' });
        for (const value of children) {
          const child = record(value);
          if (!child) continue;
          const name = typeof child.agent === 'string' ? child.agent : 'unknown';
          const error = child.errorMessage || child.stderr || child.stopReason || 'unknown child failure';
          if (child.exitCode !== 0 || child.stopReason === 'error' || child.stopReason === 'aborted' || child.errorMessage) {
            diagnostics.push({ code: 'pi_subagent_error', message: `${name}: ${String(error)} (observed exit ${String(child.exitCode)})` });
          }
          const messages = Array.isArray(child.messages) ? child.messages : [];
          const text = messages.map(assistantText).filter(Boolean).join('\n\n');
          reports.push(`## Observed Pi subagent: ${name}\nExit code: ${String(child.exitCode)}\n${text || String(error)}`);
        }
      }
      diagnostics.push(...agentOutcomeDiagnostics(finalParentMessage));
      if (reviews.length) {
        const reviewPath = path.join(context.resultDirectory, 'pi-review-results.json');
        await writeFile(reviewPath, JSON.stringify(reviews, null, 2), { mode: 0o600 });
        reports.push(`Observed delegation results: ${reviewPath}`);
      }
      return { exitCode: result.exitCode, report: reports.join('\n\n') || result.stdout || result.stderr, diagnostics };
    },
  };
}

/** Point d'entrée record du cycle de vie du pipeline.
 * Garantit un résultat conforme au contrat et signale les entrées ou états qui ne peuvent pas être traités.
 */
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Point d'entrée shellQuote du cycle de vie du pipeline.
 * Garantit un résultat conforme au contrat et signale les entrées ou états qui ne peuvent pas être traités.
 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Point d'entrée assistantText du cycle de vie du pipeline.
 * Garantit un résultat conforme au contrat et signale les entrées ou états qui ne peuvent pas être traités.
 */
function assistantText(value: unknown): string {
  const message = record(value);
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content.map(value => {
    const item = record(value);
    return item?.type === 'text' && typeof item.text === 'string' ? item.text : '';
  }).filter(Boolean).join('\n');
}

/** Point d'entrée reviewerRole du cycle de vie du pipeline.
 * Garantit un résultat conforme au contrat et signale les entrées ou états qui ne peuvent pas être traités.
 */
function reviewerRole(axis: 'standards' | 'spec', context: TaskAgentContext, officialReview: string): string {
  return `---\nname: ${axis}\ndescription: Independent ${axis} review\ntools: read, grep, find, ls, bash\n---\n` +
    `Perform only the delegated ${axis} review. Read-only inspection; do not edit or commit.\n` +
    `Read the complete frozen spec at ${context.containerContextPath}/spec.md.\n` +
    `Read AGENTS.md and every applicable repository instruction and standards source, including inherited references.\n` +
    `Shared official skill source: ${context.skillsStore}/code-review/SKILL.md; all its referenced resources are available in that readonly store.\n` +
    `Default diff: git diff ${context.taskBaseCommit}...HEAD; commits: git log ${context.taskBaseCommit}..HEAD --oneline.\n` +
    `Run baseline is ${context.runBaseCommit}; if the delegated final review selects that baseline, use it instead.\n` +
    `Read the actual streamed execution traces at ${path.dirname(context.containerContextPath)}/stdout.log and ${path.dirname(context.containerContextPath)}/stderr.log, and observed commands at ${path.dirname(context.containerContextPath)}/commands.jsonl.\n` +
    `The task prompt is ${JSON.stringify(context.prompt)}. Do not mistake an agent declaration for observed process evidence.\n` +
    `Report missing evidence as unverified, rather than inferring TDD or successful commands from commits or a final diff.\n` +
    `For Standards distinguish documented breaches from heuristic smells; repository standards override the baseline. For Spec quote missing, wrong or extra requirements.\n` +
    `The following installed official skill is reference material, including its full fixed smell baseline. Perform only your delegated axis; do not repeat its parent delegation workflow.\n\n${officialReview}\n`;
}
