---
status: accepted
---

# Retirer la revue finale du lot et échoer les commandes de validation

## Contexte

Un lot générait une tâche synthétique `final-review`, dépendante de toutes les
tâches déclarées, qui rejouait une revue combinée du diff complet du run dans un
worker. Cette tâche coûtait une exécution complète — facturée sur l'allocation API
pour Pi et Codex — pour produire une revue que l'Agent Hôte refaisait de toute
façon avant de fermer les tickets, et son verdict décidait seul du succès du run.

Le format de lot porte déjà `validationCommands`, les commandes de validation du
projet. Elles n'étaient consommées que par le prompt de cette tâche
synthétique : sans elle, elles n'auraient plus eu d'usage observable.

## Décision

1. **Aucune tâche de revue finale dans le lot.** Un run contient exactement les
   tâches déclarées dans `batch.json` ; Slopify n'en ajoute aucune, et le rapport
   ne compte plus de revue finale dans son manifeste.
2. **Aucun drapeau de revue finale dans le contrat d'exécution.** Le contrat
   (`TaskExecutionRequest`, adaptateurs d'agent, exécuteurs local et sandbox) ne
   transporte que la tâche réellement exécutée : il n'existe pas de mode « revue
   finale » qu'un worker pourrait recevoir. La résolution des `defaults` du lot
   qui n'existait que pour cette tâche disparaît avec elle.
3. **`validationCommands` reste un champ du format de lot.** La liste est
   validée au lancement (non vide, une commande par ligne, sans octet NUL), figée
   dans l'état durable du run, et **échoée** par `slopify tasks status` et par le
   rapport. Aucun worker ne les exécute : l'écho dit à l'Agent Hôte quoi lancer,
   il ne prouve pas qu'une validation a réussi.
4. **La clôture est le geste de l'Agent Hôte.** Elle suit toujours le même ordre
   sur la branche d'intégration : valider avec les commandes échoées, appeler la
   revue de code sur le diff complet du run, corriger les constats, puis fermer
   les tickets. Le guide du coordinateur porte cet ordre ; Slopify ne le
   mécanise pas.
5. **La règle est prospective.** Les états persistés qui contiennent déjà une
   tâche de revue finale restent lisibles et reprenables : elle est alors traitée
   comme une tâche ordinaire, et aucune nouvelle n'est générée. Un lot peut
   toujours déclarer sa propre tâche de vérification dépendante de toutes les
   autres : c'est une décision de l'hôte, pas une tâche synthétique.

## Conséquences

- Un run ne paie plus deux fois la même revue : la seule revue indépendante du
  lot est celle de l'Agent Hôte, hors allocation API des workers.
- Un run `succeeded` signifie que les tâches déclarées sont intégrées, rien de
  plus : il n'affirme plus que les validations du projet passent. Le statut et le
  rapport livrent les commandes à exécuter, et le bilan doit rester honnête sur ce
  point.
- Le format de lot et l'état durable ne changent pas de version : les lots
  existants restent valides, et l'ajout de `validationCommands` à l'état est
  facultatif.
- Les tests qui exerçaient la tâche synthétique sont supprimés ou réécrits vers
  l'écho des commandes et l'absence de revue dans le manifeste.
