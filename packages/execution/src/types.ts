/** Agents V2 pris en charge par les lots de tâches. */
export type TaskAgent = 'pi' | 'codex' | 'vibe';

/** Niveau d'effort transmis à l'agent quand il le supporte. */
export type TaskEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Plafonds d'un run entier, déclarés une fois pour toutes : tours, tokens, prix et durée.
 * Un run n'en applique que ceux qui sont déclarés ; aucun n'est inventé par défaut.
 */
export interface TaskRunBudgets {
  /** Tours assistant cumulés, sous-agents compris. */
  turns?: number;
  /** Tokens de prompt et de complétion cumulés, sous-agents compris. */
  tokens?: number;
  /** Coût cumulé en dollars, sous-agents compris. */
  priceUsd?: number;
  /** Durée murale d'une invocation, en secondes, avant interruption et export. */
  durationSeconds?: number;
}

/**
 * Sélection durable d'un agent : ce que ses preuves prouvent, et ce qui n'a été que demandé. La
 * traduction de l'effort n'est pas injective (deux efforts peuvent viser le même niveau), donc
 * l'état du run nomme ce qui a servi — et nomme séparément l'alias demandé quand aucune preuve ne
 * l'imprime, plutôt que de le présenter comme observé.
 */
export interface TaskAgentSelection {
  /** Alias de modèle réellement utilisé, tel que les preuves de l'agent le nomment. */
  model?: string;
  /** Alias passé à l'agent quand ses preuves ne nomment aucun modèle : demandé, jamais observé. */
  requestedModel?: string;
  /** Niveau de raisonnement effectivement appliqué, tel que les preuves l'enregistrent. */
  reasoningEffort?: string;
  /** Provenance du niveau de raisonnement : observé dans les exports, ou la valeur demandée à l'invocation. */
  source?: 'export' | 'requested';
}

/**
 * Nom du fichier de preuve par lequel un adaptateur publie sa sélection effective dans le
 * répertoire de la tentative ; le même nom est lu par le moteur de lots pour l'état du run.
 */
export const AGENT_SELECTION_EVIDENCE = 'agent-selection.json';

/** Diagnostic observable d'une tentative ou d'un lot : code, message humain, chemin concerné. */
export interface TaskDiagnostic {
  code: string;
  message: string;
  path?: string;
}
