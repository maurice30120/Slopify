import type { TaskAgent, TaskDiagnostic } from './types.js';

/**
 * Code du diagnostic d'un agent déclaré dans le manifeste mais absent de
 * l'environnement d'exécution : le lot est valide, c'est le runtime qui manque.
 */
export const AGENT_RUNTIME_UNAVAILABLE = 'agent_runtime_unavailable';

/**
 * Diagnostic explicite et distinct d'un échec de tâche ordinaire : aucun
 * adaptateur n'existe pour cet agent, la tentative n'a donc pas de verdict.
 */
export function agentRuntimeUnavailable(agent: TaskAgent): TaskDiagnostic {
  return {
    code: AGENT_RUNTIME_UNAVAILABLE,
    message: `No ${agent} runtime is available here, so the task was not run. Provide a ${agent} adapter or move the task to an available agent.`,
  };
}
