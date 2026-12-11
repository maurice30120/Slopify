import { appendFileSync } from 'node:fs';

/**
 * Rédaction des secrets avant persistance des preuves : un seul module pour toutes les preuves
 * qu'un run écrit (flux bruts, journal de commandes, exports d'agents, preuves normalisées).
 * Rien ne rédige à la lecture : un fichier de preuve déjà écrit ne contient jamais de secret,
 * parce que la rédaction a eu lieu avant l'écriture.
 *
 * Le module ne connaît aucun fournisseur. Il applique deux règles indépendantes, parce qu'aucune
 * ne suffit seule : le **nom** de la clé, qui attrape un secret sans forme reconnaissable, et la
 * **forme** de la valeur, qui attrape un secret recopié dans une chaîne libre (message d'erreur,
 * ligne de commande, sortie d'outil).
 */

/** Valeur écrite à la place d'un secret : le nom de la clé reste, la valeur disparaît. */
export const REDACTED = '[redacted]';

/**
 * Noms de clés dont la valeur est un secret, comparés après normalisation (minuscules, sans
 * séparateurs). La liste est fermée et volontairement explicite : un nom absent d'ici reste de la
 * preuve, c'est pourquoi les compteurs d'usage (`input_tokens`, `total_tokens`) n'y figurent pas et
 * ne peuvent être attrapés par aucun suffixe.
 */
const DENIED_NAMES = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearer', 'cookie',
  'apikey', 'authorization', 'secret', 'secrets', 'clientsecret', 'password', 'passwd',
  'credential', 'credentials', 'privatekey', 'sessionkey', 'signingkey',
]);

/** Suffixes refusés : un nom composé propre à un fournisseur reste un secret par sa terminaison. */
const DENIED_SUFFIXES = [
  'apikey', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearer', 'secret',
  'password', 'passwd', 'credential', 'credentials', 'authorization', 'privatekey', 'sessionkey',
];

/** Un nom de clé est-il un nom de secret ? Comparaison sur la forme normalisée du nom. */
export function isSecretName(key: string): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return DENIED_NAMES.has(name) || DENIED_SUFFIXES.some(suffix => name.endsWith(suffix));
}

/**
 * Formes de secret reconnaissables sans son nom : une clé préfixée (`sk-`, forme des clés d'API)
 * et un jeton porteur, entier — le préfixe `Bearer` tombe avec le jeton, sinon la valeur resterait
 * lisible juste derrière un mot conservé. Les seuils de longueur évitent d'attraper une prose qui
 * ressemble de loin à une clé.
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

/** Paire clé/valeur d'un document JSON sérialisé : la clé garde sa place, sa valeur est rédigée. */
const JSON_PAIR = /"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g;

/** Affectation en ligne de commande ou environnement : `NAME=value`, rédigée si `NAME` est un secret. */
const NAME_ASSIGNMENT = /([A-Za-z_][A-Za-z0-9_]*)=("[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;]+)/g;

/**
 * Rédige un texte destiné à une preuve : flux brut, journal de commandes, ligne JSONL. Les deux
 * règles y sont appliquées dans le texte, puis par nom de clé — un document JSON sérialisé reste
 * un document JSON valide, parce qu'une valeur rédigée garde ses guillemets.
 */
export function redactText(text: string): string {
  return SECRET_SHAPES.reduce((shaped, shape) => shaped.replaceAll(shape, REDACTED), text)
    .replace(JSON_PAIR, (match, key: string, separator: string) =>
      isSecretName(key) ? `"${key}"${separator}"${REDACTED}"` : match)
    .replace(NAME_ASSIGNMENT, (match, name: string) => isSecretName(name) ? `${name}=${REDACTED}` : match);
}

/**
 * Rédige une structure JSON, à toute profondeur : un objet, un tableau d'objets, une chaîne
 * imbriquée dans l'un ou l'autre. La structure est recopiée, jamais modifiée sur place : la
 * preuve d'origine reste intacte en mémoire et seule la copie rédigée est persistée.
 */
export function redactSecrets(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return REDACTED;
    seen.add(value);
    return value.map(item => redactSecrets(item, seen));
  }
  const record = plainRecord(value);
  if (record) {
    if (seen.has(record)) return REDACTED;
    seen.add(record);
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      redacted[key] = isSecretName(key) ? REDACTED : redactSecrets(item, seen);
    }
    return redacted;
  }
  return typeof value === 'string' ? redactText(value) : value;
}

/** Objet non tableau d'une structure JSON ; toute autre valeur n'a pas de clés à inspecter. */
function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Attente maximale avant de vider une ligne sans fin : borne la mémoire d'un flux continu. */
const MAX_PENDING = 8192;
/** Fenêtre gardée en arrière d'une ligne interminable : un secret plus court qu'elle reste vu. */
const TAIL_WINDOW = 512;

/** Écriture d'une preuve au fil de l'eau : le secret est rédigé avant d'atteindre le fichier. */
export interface EvidenceWriter {
  /** Écrit un morceau de flux ; une ligne incomplète attend la suite avant d'être rédigée. */
  write(chunk: string): void;
  /** Vide ce qui reste en attente, rédigé : la dernière ligne incomplète entre dans la preuve. */
  close(): void;
}

/**
 * Écriture d'un flux de preuve (`stdout.log`, `stderr.log`) : la rédaction a lieu avant
 * l'écriture, jamais à la lecture. Les morceaux arrivent sans respecter les lignes, donc une ligne
 * incomplète attend la suite — un secret coupé par le flux est ainsi vu en entier — et seule elle
 * est retenue. Sans rédaction, l'écriture est directe : un agent qui n'est pas Vibe garde ses
 * octets d'origine.
 */
export function createEvidenceWriter(file: string, redact: boolean): EvidenceWriter {
  const append = (text: string) => {
    if (text) appendFileSync(file, text);
  };
  if (!redact) return { write: append, close: () => undefined };
  let pending = '';
  return {
    write(chunk) {
      pending += chunk;
      const end = pending.lastIndexOf('\n');
      if (end >= 0) {
        append(redactText(pending.slice(0, end + 1)));
        pending = pending.slice(end + 1);
      }
      if (pending.length > MAX_PENDING) {
        append(redactText(pending.slice(0, pending.length - TAIL_WINDOW)));
        pending = pending.slice(-TAIL_WINDOW);
      }
    },
    close() {
      append(redactText(pending));
      pending = '';
    },
  };
}
