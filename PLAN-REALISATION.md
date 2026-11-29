# Wally — plan de réalisation après audit

Ce plan complète le handoff historique `PLAN.md` ; il ne considère pas ses phases marquées « DONE » comme une preuve des garanties ci-dessous. Objectif : reconstruire exactement le fichier malgré les pertes, le désordre et les transitions de connexion, puis mesurer et améliorer les performances sans masquer les échecs.

**Avancement :** commande `npm test` ajoutée ; corrections partielles de la phase 1 sur META, la validation des fragments, la reconstruction et le récepteur WebRTC. Les fragments précédant META sont ignorés. L'interface distingue désormais résultat inconnu et succès ; le chemin WebTransport dispose d'une annulation locale, de compteurs d'émission et lit les gros fichiers par vagues. Les décodeurs et écrivains sont libérés dans plusieurs chemins et les symboles en attente sont bornés. Le relais ne supprime plus une room active à son expiration et rejette les identifiants invalides. Les copies `public/` sont servies en priorité par l'API de production et doivent être synchronisées avec `web/` et `shared/`.

Le protocole v2 ajoute une enveloppe à identifiant de transfert, ainsi que des acquittements et répétitions pour META et DONE. Il est incompatible avec les anciens clients ; l'identifiant ne constitue pas une authentification.

**Publication et vérifications :** le dépôt public GitHub est relié à Vercel ; le commit `0fb18c8` a été déployé et la CI GitHub Actions a réussi `npm test`. La suite couvre notamment des transferts simulés et la perte initiale de META_ACK et DONE sur les deux chemins simulés. La CI et le déploiement Vercel s'exécutent indépendamment : la réussite de la CI ne conditionne pas encore la mise en production. Les services VPS sur UDP 443 et 4444 ont été constatés actifs ; le code du relais présent dans le dépôt n'a pas été déployé sur le VPS lors de cette publication. Aucun test de transfert complet en navigateur réel n'a été établi par ces vérifications.

**État par phase :** 0 partielle (tests automatisés et copie `public/` identifiée, matrice de compatibilité à compléter) ; 1 partielle (invariants et WebRTC corrigés en partie, couverture incomplète) ; 2 partielle (identifiant, META/DONE acquittés et annulation locale, sans reprise) ; 3 non achevée (pas d'authentification ni E2EE) ; 4 partielle (simulations et quelques pertes de contrôle, sans matrice de panne complète) ; 5 partielle (compteurs d'émission, sans référence par chemin) ; 6 partielle (lecture des gros fichiers par vagues côté WebTransport, réception en mémoire et WASM sur le thread principal) ; 7 non évaluée (deux ports sur le même hôte ne démontrent pas l'indépendance des chemins).

Ces avancées ne clôturent aucun jalon : il manque notamment l'acquittement généralisé du contrôle, l'annulation distante et la reprise, l'authentification et les quotas des rooms, le chiffrement, les mesures par chemin, l'écriture progressive et le Worker WASM. Les tests en navigateur et l'évaluation de relais indépendants restent à réaliser.

## Principes et dépendances

- Livrer chaque étape avec ses tests de régression et une démonstration reproductible. Les tests de panne sont construits dès les premières corrections ; la phase 4 étend ensuite leur couverture.
- Définir et versionner le protocole avant toute modification incompatible ; documenter le comportement entre anciennes et nouvelles versions. Refuser explicitement une version incompatible si l'interopérabilité n'est pas assurée.
- Un transfert n'est réussi que lorsque le récepteur a reconstruit et vérifié le contenu et que l'émetteur a reçu la confirmation correspondante. Une confirmation perdue peut laisser l'émetteur dans un état **résultat inconnu**, sans remettre en cause la réception locale.
- Les estimations éventuelles seront établies après les premières investigations ; les choix cryptographiques, la reprise durable et le stockage navigateur comportent des inconnues majeures.

## 0. Cadrage et référence

- [ ] Recenser les points d'entrée réels : `web/client.js`, `web/webrtc.js`, `shared/frames.js`, `server/src/main.rs`, signalisation et interface ; clarifier le rôle des copies `public/` et leur génération pour éviter les divergences.
- [ ] Exécuter les suites existantes (`tests/datagram.test.mjs`, `tests/waves.test.mjs`, `tests/api.test.mjs`) et consigner commandes, environnement, résultats et limites. Ajouter une commande de test unique et l'exécution automatisée si nécessaire.
- [ ] Définir les navigateurs, tailles de fichiers, transports et modes de déploiement couverts ; reproduire les défauts de l'audit et conserver des scénarios minimaux.
- **Livrable :** référence reproductible, inventaire des écarts et matrice de compatibilité initiale.

## 1. Invariants de correction — priorité critique

- [ ] Corriger les défauts du chemin WebRTC identifiés à la reproduction et aligner ses garanties sur celles du chemin WebTransport.
- [ ] Définir la machine à états commune aux deux transports, pour les modes normal et par vagues. Valider type, taille, bornes, cohérence et état attendu avant toute mutation ou allocation significative.
- [ ] Rendre une META répétée identique idempotente ; rejeter une META contradictoire sans réinitialiser un décodeur actif. Encadrer le stockage temporaire des fragments arrivés avant META (taille, durée et éviction) ou les ignorer selon une règle explicite et testée.
- [ ] Vérifier le réassemblage : fragments tronqués, doublons, chevauchements, offsets, indices et tailles incohérents ; limiter les ressources utilisées par des entrées invalides.
- **Validation :** tests déterministes de désordre, répétition, corruption et trames invalides sur les deux transports et les deux modes ; reconstruction et checksum identiques à l'original, sans régression d'état.

## 2. Contrôle fiable du transfert

- [ ] Définir un identifiant unique par transfert, porté et vérifié sur toutes les trames pertinentes, y compris les vagues et les messages de contrôle ; ignorer les messages tardifs d'un autre transfert.
- [ ] Spécifier les états, délais et transitions : préparation, actif, pause éventuelle, terminé, annulé, échoué et résultat inconnu. Propager les erreurs d'écriture et de fermeture à l'interface.
- [ ] Concevoir les acquittements, retransmissions bornées et messages idempotents pour l'initialisation, les vagues et la fin ; tester la perte de chaque message et de son acquittement. Éviter toute confirmation prématurée de succès.
- [ ] Implémenter annulation et reprise explicites. Distinguer reprise après coupure dans la session et reprise après rechargement : cette dernière dépend d'un stockage persistant et d'une stratégie de conservation des clés ; la spécifier et l'implémenter seulement si elle entre dans le périmètre retenu.
- **Validation :** transferts successifs, trames périmées, perte d'acquittement, interruption dans les deux sens et reprise selon les garanties documentées ; aucun échec ni résultat inconnu affiché comme succès confirmé.

## 3. Sécurité des rooms et des contenus

- [ ] Définir le modèle de menace : participants, relais et service de signalisation de confiance ou non, durée de vie des liens, capacités d'un tiers et fuite éventuelle des métadonnées.
- [ ] Définir les rôles et autorisations ; vérifier côté serveur admission, appartenance, expiration, révocation, limites de participants, quotas de taille, débit et durée. Protéger les ressources avant allocation.
- [ ] Authentifier les métadonnées et leur association à la session et au transfert. Si le relais doit rester aveugle, concevoir le chiffrement de bout en bout et la distribution/vérification des clés, les nonces et l'intégrité, y compris les implications de la reprise ; utiliser des primitives reconnues et faire relire le protocole.
- **Validation :** tests d'accès non autorisé, rejeu, altération, dépassement des quotas et expiration ; si E2EE retenu, tests de bout en bout et revue de sécurité avant exposition comme garantie.

## 4. Harness et tests de panne

- [ ] Corriger les simulateurs pour agir réellement sur les deux directions et sur les événements de transport ; rendre les scénarios déterministes par graine et horloge contrôlée lorsque possible.
- [ ] Couvrir pertes, duplication, réordonnancement, retard, coupures et reconnexions, rejets d'écriture, fermeture et perte de messages de contrôle, avant META, pendant chaque vague et à la fin.
- [ ] Ajouter des tests d'intégration sur les chemins réels et une matrice navigateur ciblée ; distinguer simulation, test local et validation Internet réelle.
- **Validation :** chaque panne injectée est observable et vérifiée ; les tests terminent avec un délai borné et attestent intégrité, état final et nettoyage des ressources.

## 5. Mesure et réglage de la pompe

- [ ] Instrumenter séparément octets et fragments émis, reçus, rejetés et dupliqués, symboles distincts complets et injectés, délais, taux de complétion et erreurs ; définir unités, périmètre et mode de calcul.
- [ ] Établir une référence reproductible par taille, perte et transport. Distinguer pertes observées, estimations et éléments impossibles à déduire directement ; mesurer aussi CPU et mémoire si disponibles.
- [ ] Modifier le pacing, les budgets et la stratégie de secours uniquement après mesure ; comparer débit utile, surcharge, latence et fiabilité avec la référence.
- **Validation :** scénarios identiques avant/après, résultats et variance publiés, sans baisse des garanties des phases précédentes.

## 6. Fichiers progressifs et ressources

- [ ] Auditer les copies et allocations de bout en bout : le mode par vagues existe déjà, mais ne démontre pas à lui seul une mémoire bornée.
- [ ] Lire, encoder, décoder et écrire progressivement par blocs ; choisir une solution de stockage compatible avec les navigateurs visés et définir le repli lorsqu'une API n'est pas disponible.
- [ ] Déplacer les calculs WASM coûteux dans un Web Worker ; limiter les files et libérer décodeurs, buffers, lecteurs et writers à la fin, à l'annulation et en cas d'erreur.
- **Validation :** fichiers représentatifs et gros fichiers sur navigateurs cibles ; mesurer mémoire maximale, réactivité et nettoyage après succès et interruption, puis vérifier l'intégrité.

## 7. Évaluation des relais indépendants

- [ ] Définir ce que signifie indépendance : instances, hébergement et chemins réseau distincts ; documenter les points communs qui restent des causes de panne partagées.
- [ ] Comparer un relais et plusieurs chemins, à charge et conditions comparables, avec statistiques par chemin, perte d'un relais et coût supplémentaire.
- **Validation :** présenter distributions, limites et reproductibilité ; ne retenir l'agrégation que si elle apporte un gain mesuré sans dégrader la correction ou la sécurité.

## Jalons de décision

1. **Fiabilité minimale** : phases 0 à 2 terminées, tests de régression verts et états de résultat explicites.
2. **Ouverture maîtrisée** : modèle de menace et protections de la phase 3 validés, couverture de panne de la phase 4 satisfaisante. Toute promesse E2EE dépend de sa mise en œuvre et de sa revue.
3. **Optimisation fondée sur des preuves** : phase 5, puis phase 6 ; phase 7 seulement après une référence fiable.

À chaque jalon, documenter les scénarios couverts, les limites restantes et les versions de protocole compatibles. Les critères chiffrés de capacité et de performance seront fixés après la référence de la phase 0 et les mesures de la phase 5.
