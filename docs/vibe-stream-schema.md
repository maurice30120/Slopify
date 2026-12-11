# Schéma de la sortie en flux et de l'export Vibe

Relevé empirique, puis figé ici pour les implémentations suivantes. Le format de `--output streaming`
n'est documenté nulle part dans le paquet installé : il vit dans le binaire. Ce document sépare
explicitement **ce qui a été observé** de **ce qui reste supposé**.

## 0. Provenance

- Un run headless court, hors dépôt, le 2026-12-11, `vibe 3.2.3` :
  `vibe -p "<prompt>" --output streaming --output-dir <dir> --max-turns 2 --max-price 0.05`,
  sortie `EXIT=0`, `outcome: "finished"`.
- **Vérifié** = lu dans les octets réels de ce run.
- **(non vérifié)** = schéma exact d'après les modèles du paquet, jamais observé : aucune preuve
  n'en a été produite, et rien dans Slopify ne doit en dépendre.
- Le run était volontairement trivial (aucun outil, aucun sous-agent), donc les formes riches —
  outils, sous-agents, arrêt sur plafond — sont prouvées autrement : par le faux binaire des tests
  (`packages/task-batches/test/fakeVibeBinary.ts`), qui reproduit les formes ci-dessous.

Aucun test Slopify n'exige un run réel : un run payant n'est jamais un test.

## 1. `--output streaming` : une entrée d'historique publique par ligne

Stdout = **JSONL**, un objet par ligne, chacun une *entrée d'historique publique de session*
(« history entry »), publiée au fil de son ajout. Aucune enveloppe, aucun événement terminal, aucun
résumé final.

Enveloppe commune (vérifiée) :

```json
{"id":"assistant-82fa87a8-…","sessionId":"36c9fda7-…","turnId":"turn-cb27…",
 "inputEntryId":"user-turn-cb27…","createdAt":1796990116475,"updatedAt":1796990116475,
 "generationStatus":"completed","relatedEntryId":null,"type":"message"}
```

| champ | note |
|---|---|
| `type` | discriminant de l'entrée |
| `sessionId` | identité de la session, répétée sur chaque ligne |
| `turnId` | tour courant |
| `createdAt` / `updatedAt` | **epoch en millisecondes** (l'export, lui, écrit de l'ISO-8601) |
| `generationStatus` | `completed` sur les entrées publiées |

Vocabulaire complet de `type` (vérifié dans les modèles du paquet, deux seulement observés) :

```
message | reasoning | effect | callback | checkpoint | notice | agent_result
```

### 1.1 Les quatre entrées utiles

- **`message`** — `{role: "user"|"assistant", content: [{type:"text", text}], source: "turn_start"|"harness",
  outcome: {type:"committed"} | {type:"discarded"} | null}`. Le **dernier** `message` de rôle
  `assistant` est le message final de l'agent ; son texte est la concaténation des `content[].text`.
  C'est la seule source du verdict `SLOPIFY_RESULT=` quand le flux est consommé.
- **`agent_result`** — `{agent_path:"/root/<axe>", child_session_id, outcome:"completed"|"failed"|"cancelled",
  message, output}` : une entrée par tour de sous-agent, telle que le modèle parent la reçoit.
- **`effect`** — `{detail:{kind, …}, …}` ; `detail.kind == "subagent"` porte
  `{input:{task, agent}, child_session_id, agent_name}`. Les autres `kind` (`shell`, `file_read`,
  `file_edit`, `skill`, …) ne portent aucun verdict.
- **`notice`** — `{level:"info"|"warning"|"error", message, detail:{kind}}` : bruit légitime, jamais un
  verdict, mais utile pour expliquer un arrêt.

### 1.2 Ce qu'il ne faut pas construire

L'union d'événements **internes** de l'app-server (`SessionSnapshot`, `TurnStarted`, `TurnCompleted`,
`StatsUpdated`, `ChildSessionUpdated`, `ServerError`, …) est bien plus large. **Aucun de ces
événements n'apparaît sur ce flux** : `--output streaming` n'imprime que des entrées d'historique.
Un parseur bâti sur l'union interne serait faux.

## 2. `--output-dir` : `export.json` et le journal de session

Vibe écrit, à chaque sortie (y compris non nulle) :

```
<DIR>/export.json
<DIR>/session/                        # copie du journal, chemin relatif dans export.journal_dir
    CURRENT                           # {"generation","manifest_sha256","session_id","store_format"}
    meta.json                         # métadonnées de session, config déjà rédigée par Vibe
    listing-summary.json              # entrée d'index : entry.metadata.{active_model,reasoning_effort}
    context-breakdown.json            # {"system":N,"tools":N,"skills":N,"conversation":N}
    journal/<sequence>.jsonl          # journal de récupération, chaîné par hachage
    generations/<génération>/         # {checkpoint,manifest,projection-state,runtime-state}.json
    chunks/<sha256>.json              # magasin de contenus adressé par hachage
<DIR>/subagents/<session enfant>/     # seulement si la session a lancé des sous-agents
```

### 2.1 `export.json`, champ par champ (vérifié)

```json
{"outcome":"finished","stop_reason":null,"error":null,"session_id":"36c9fda7-…",
 "usage":{"input_tokens":10299,"output_tokens":3,"cached_input_tokens":640,"total_tokens":10302},
 "cost_usd":0.00290578,"steps":1,"schema_version":1,"vibe_version":"3.2.3","journal_dir":"session",
 "started_at":"2026-12-11T11:55:12.313934Z","ended_at":"2026-12-11T11:55:16.784104Z",
 "limits":{"max_turns":2,"max_price":0.05,"max_tokens":null,"time_limit_s":null},"exit_code":0}
```

| champ | sens | usage côté Slopify |
|---|---|---|
| `outcome` | issue enumérée (voir 2.2) | un code de diagnostic par valeur, jamais « échec » |
| `exit_code` | dérivé de `outcome` | comparé au code de sortie du processus |
| `stop_reason` | arrêt du **tour**, `null` sur une fin propre | secondaire ; `outcome` fait foi |
| `error` | `{message, code}` ou `null` | message et code repris tels quels dans le diagnostic |
| `session_id` | UUID de session, identique au `sessionId` du flux | identité durable, celle que `--resume` reprend |
| `usage` | tokens de **ce run**, racine et sous-agents | preuve d'usage, champs `*_tokens` |
| `cost_usd` | dollars de ce run | preuve de coût |
| `steps` | appels modèle de l'agent racine, **hors** sous-agents | jamais un signal de budget |
| `config` | configuration effective rédigée (~150 Ko) | modèle et effort effectifs |
| `limits` | écho des quatre plafonds réellement en vigueur | prouve que les plafonds sont appliqués |
| `subagents` | `RunSubagent[]`, **clé absente** quand aucun | preuve de délégation (voir §3) |
| `warnings` | absents quand aucun | problème non fatal |

### 2.2 Taxonomie de `outcome` et codes de diagnostic

| `outcome` | exit | sens | code Slopify |
|---|---|---|---|
| `finished` | 0 | l'agent a terminé | — |
| `usage_error`, `config_error` | 1 | le run ne pouvait pas démarrer comme demandé | `vibe_invocation_failed` |
| `infrastructure_failure` | 2 | API modèle après reprises, ou runtime | `vibe_invocation_failed` |
| `turn_limit`, `token_limit`, `price_limit`, `deadline` | 3 | arrêté sans finir, plafond atteint | `vibe_turn_limit`, `vibe_token_limit`, `vibe_price_limit`, `vibe_deadline` |
| `terminated` | 3 | annulé | `vibe_cancelled` |
| `length`, `refusal`, `aborted` | 3 / 4 | fin de longueur, refus du modèle, abandon serveur | `vibe_invocation_failed` |

### 2.3 `session/listing-summary.json` : la sélection effective

`entry.metadata.active_model` et `entry.metadata.reasoning_effort` sont le modèle et le niveau de
raisonnement **réellement** utilisés. Le niveau est *lu*, jamais re-déduit de l'effort demandé : la
traduction n'est pas injective (deux efforts Slopify visent le même niveau Vibe). `meta.json` porte
la même information sous `config.{active_model,model_name}`, configuration déjà rédigée par Vibe.

### 2.4 `session/generations/<génération>/checkpoint.json` : le dernier message

Le point de reprise du tour porte le résultat du tour :

```json
{"turn":{"type":"terminal","turn_id":"turn-cb27…",
  "outcome":{"type":"completed","output":[{"type":"text","text":"ready"}]}},
 "committed_token_usage":{"input_tokens":10299,"output_tokens":3,"cached_input_tokens":640}}
```

**`turn.outcome.output[].text` est le message final de l'agent.** C'est ce qui rend la preuve
exploitable sans le flux : le verdict `SLOPIFY_RESULT=` y est relisible. La génération courante est
celle qu'annonce `session/CURRENT` ; à défaut, la dernière par ordre de nom.

## 3. Sous-agents

Trois traces indépendantes, dont **une seule est une preuve** : la complétude d'une revue se lit
dans `export.json`, jamais dans le flux. Les deux autres documentent, elles ne prouvent pas.

1. **`export.json.subagents[]`** — `{session_id, parent_session_id, root_session_id, agent_name,
   agent_type, spawn_action_id, spawn_call_id, status, model, usage, cost_usd, steps, journal_dir}`.
   `journal_dir` vaut `null` quand l'enfant n'a laissé aucun journal (lancement échoué) : c'est en
   soi un signal. **(non vérifié : aucun sous-agent n'a tourné lors du relevé ; la forme vient des
   modèles du paquet et est reproduite par le faux binaire.)**
2. **Journal de l'enfant** — `subagents/<session enfant>/`, même disposition que `session/`.
   **(non vérifié)**
3. **Historique du parent** — `agent_result` et `effect` (`detail.kind == "subagent"`) dans le flux,
   et les mêmes entrées dans le journal de la session parente. **(vérifié pour la forme de l'entrée ;
   non vérifié pour une entrée réellement produite par un sous-agent.)**

## 4. Ce que l'adaptateur en fait, et pourquoi il reste tolérant

- **Le flux est un bonus, pas une dépendance.** Le verdict se lit dans le dernier message assistant
  du flux **ou**, s'il est absent, dans `turn.outcome.output[].text` du journal de session
  (`journalMessage` dans `packages/agent-vibe/src/attempt.ts`). Une preuve finale reste donc
  exploitable quand seuls l'export et le journal sont disponibles.
- **L'export est consulté à chaque invocation** (`concludedPhase`), jamais seulement après un code
  de sortie non nul : une issue de plafond écrite avec un exit zéro garde son propre diagnostic et
  n'est pas un succès. Le code de sortie du processus est conservé tel qu'observé.
- **La complétude de la revue vient de l'export, et de lui seul** (`subagents[].agent_name`). Le
  flux n'est jamais un repli : sa forme de sous-agent reste non vérifiée (§3), donc une revue qui
  ne prouverait ses deux axes que par `agent_result` ou `effect.subagent` serait une
  auto-déclaration. Une approbation sans les deux axes dans l'export est refusée
  (`vibe_review_incomplete`), et le cycle ne conserve alors aucune provenance.
- **Les preuves brutes collectées sont rédigées avant d'être lues** (`redactEvidenceTree`), et les
  preuves normalisées le sont avant écriture : rien dans une preuve de tentative ne dépend d'une
  rédaction à la lecture.
- **Les codes de diagnostic ne sont jamais l'exemption Codex.** `codex_evidence_unavailable` reste
  réservé aux rollouts natifs Codex ; tout diagnostic Vibe fait échouer la tentative.

## 5. Ce qui reste non vérifié

- La forme **peuplée** de `stop_reason` et de `error` sur un arrêt réel (tous deux `null` au relevé).
- Un **échantillon réel de sous-agent** (export, journal enfant, entrées du parent).
- Le cadrage de `--output text` et de `--output json`.
- Le comportement de `--output-dir` sur une sortie non nulle.
- La sémantique exacte de `--resume` en argv.

Ces points ne sont pas des prérequis : rien dans Slopify n'en dépend, et le faux binaire des tests
couvre les formes documentées ici sans exiger un run payant.
