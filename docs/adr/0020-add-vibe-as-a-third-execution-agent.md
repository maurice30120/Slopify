---
status: accepted
---

# Ajouter Vibe comme troisième agent d'exécution

## Contexte

L'[ADR 0011](0011-replace-vibe-with-pi-codex-for-v2.md) a retiré Vibe du périmètre V2 et déclaré
Pi et Codex seuls agents d'implémentation autorisés. Cette décision portait sur la cible de
l'époque : elle ne dit rien du moteur d'exécution actuel, qui route une tâche vers un adaptateur
d'agent choisi par le lot (`agent: "vibe"`).

La CLI Vibe 3.2.3 a depuis été relevée et outillée : invocation headless par phase, identité de
session durable, export machine à chaque sortie, profils de sous-agents en lecture seule, et un
schéma de flux documenté avec ce qui reste non vérifié (`docs/vibe-stream-schema.md`). Un
adaptateur existe en sandbox et en mode local, sur les mêmes phases et le même moteur que Pi et
Codex ([ADR 0015](0015-v2-dual-mode-and-packages.md)).

## Décision

1. **Vibe est un troisième agent d'exécution.** Le lot peut déclarer `agent: "vibe"` ; ses tâches
   suivent les mêmes phases que les autres : implémentation, revue indépendante à deux axes,
   cycles de correction bornés. Vibe reste un **implémenteur** : la coordination reste à Pi, et
   l'ADR 0011 garde ce point.
2. **Headless uniquement.** Une phase est un processus `vibe` en mode programme, sans pilotage en
   cours de tour. L'annulation est un `SIGTERM`, suivi de la lecture de l'export : c'est le seul
   canal d'arrêt.
3. **Facturation : l'allocation API Mistral, par invocation.** Chaque phase, chaque correction et
   chaque cycle de revue sont un run distinct, facturé à l'allocation du compte. Les plafonds
   `--max-turns`, `--max-tokens`, `--max-price` et `--time-limit` sont **à l'échelle du run, sous-agents compris** :
   une revue qui délègue deux axes dépense depuis le budget de son parent, et chaque cycle reçoit
   son propre budget. `--max-price 0` n'est jamais un défaut : il arrête le run avant l'appel
   suivant dès qu'un appel a coûté.
4. **Une revue réellement indépendante.** La revue est une session neuve par cycle, distincte de la
   conversation de l'implémenteur, qui délègue les axes à deux profils de sous-agents en lecture
   seule, plafonnés par `max_subagents`. Sa complétude se prouve dans `export.json.subagents[]` et
   **jamais** dans le flux : une approbation non prouvée est refusée.
5. **Aucun plafond n'est un succès.** L'export est consulté à *chaque* invocation. Chaque issue de
   la taxonomie `outcome` garde son propre diagnostic et son état durable, y compris quand la CLI
   sort à zéro ; aucun arrêt sur plafond ne se lit comme une réussite.
6. **La sélection est nommée pour ce qu'elle est.** Le modèle et le niveau de raisonnement
   *observés* dans les preuves sont distingués de l'alias *demandé* : une valeur que l'export ne
   prouve pas n'est jamais présentée comme observée, dans l'état durable comme dans le rapport. La
   traduction de l'effort n'est pas injective (`minimal` n'a pas d'analogue), et un alias inconnu
   est refusé par la CLI avant tout appel modèle, sans repli silencieux.
7. **Preuves rédigées avant persistance.** Exports, journaux de session, flux et journaux de
   commandes sont rédigés puis rendus privés avant d'être lus ; la règle vaut pour les trois
   agents, pas seulement pour Vibe.
8. **Mode local comme les autres.** La configuration Vibe native de l'utilisateur reste
   autoritative : l'adaptateur n'écrit qu'un `config.toml` de projet dans le clone de la tentative,
   jamais dans le home, et ne l'écrase jamais. Chaque phase ne reçoit que les répertoires qu'elle
   doit lire, et le matériel de revue est publié en lecture seule.

## Conséquences

- L'ADR 0011 est **remplacée** sur le périmètre des implémenteurs : il n'y a plus deux agents
  autorisés mais trois. Son refus de confier la coordination à Vibe reste valable.
- Trois runtimes coexistent : le moteur doit garder la frontière adaptateur/contrat d'exécution, et
  chaque agent conserve son vocabulaire de diagnostic. Un diagnostic Vibe n'est jamais exempté.
- Un run Vibe coûte par tentative *et* par cycle de revue, et les sous-agents dépensent depuis le
  budget du run : un éventail de revue peut épuiser le run. C'est voulu, et les plafonds déclarés
  dans `.slopify/runtime.yaml` sont la seule borne.
- Vibe rédige la copie qu'il publie, pas tout ce qu'il écrit : la rédaction Slopify reste
  nécessaire, et les preuves brutes sont conservées lisibles après rédaction.
- Un projet qui livre déjà son propre `.vibe/config.toml` n'est jamais écrasé : la revue ne
  s'ouvre pas, et l'échec est diagnostiqué plutôt que contourné.
- La CI reste sans appel fournisseur : un run payant n'est jamais un test, et le faux binaire
  couvre les formes documentées.

## Alternatives envisagées

1. **Rester à Pi et Codex** — Rejeté : la surface Vibe est relevée, outillée et vérifiée, et le
   contrat d'exécution accepte déjà un troisième adaptateur sans changer le format de lot.
2. **Confier la coordination à Vibe** — Rejeté : l'absence de pilotage en cours de tour et de canal
   d'événements rend la reprise et le suivi du run moins sûrs que Pi, qui garde ce rôle.
3. **Limiter Vibe à la sandbox** — Rejeté : le contrat de modes de l'ADR 0015 vaut pour tous les
   agents, et un mode local réservé à certains runtimes rendrait le lot dépendant de Docker.
