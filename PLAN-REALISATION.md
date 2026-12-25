# Wally — plan de réalisation après audit

Ce plan complète le handoff historique `PLAN.md` ; il ne considère pas ses phases marquées « DONE » comme une preuve des garanties ci-dessous. Objectif : reconstruire exactement le fichier malgré les pertes, le désordre et les transitions de connexion, puis mesurer et améliorer les performances sans masquer les échecs.

**Avancement :** commande `npm test` ajoutée ; corrections partielles de la phase 1 sur META, la validation des fragments, la reconstruction et le récepteur WebRTC. Les fragments précédant META sont ignorés. L'interface distingue désormais résultat inconnu et succès ; le chemin WebTransport dispose d'une annulation locale, de compteurs d'émission et lit les gros fichiers par vagues. Les décodeurs et écrivains sont libérés dans plusieurs chemins et les symboles en attente sont bornés. Le relais ne supprime plus une room active à son expiration et rejette les identifiants invalides. Les copies `public/` sont servies en priorité par l'API de production et doivent être synchronisées avec `web/` et `shared/`.

Le protocole v2 ajoute une enveloppe à identifiant de transfert, ainsi que des acquittements et répétitions pour META et DONE. Il est incompatible avec les anciens clients ; l'identifiant ne constitue pas une authentification.

**Publication et vérifications :** le dépôt public GitHub est relié à Vercel ; le commit `0fb18c8` a été déployé et la CI GitHub Actions a réussi `npm test`. La suite couvre notamment des transferts simulés et la perte initiale de META_ACK et DONE sur les deux chemins simulés. La CI et le déploiement Vercel s'exécutent indépendamment : la réussite de la CI ne conditionne pas encore la mise en production. Les services VPS sur UDP 443 et 4444 ont été constatés actifs ; le code du relais présent dans le dépôt n'a pas été déployé sur le VPS lors de cette publication. Aucun test de transfert complet en navigateur réel n'a été établi par ces vérifications.

**État de la version publiée par phase :** 0 partielle (tests automatisés et copie `public/` identifiée, matrice de compatibilité à compléter) ; 1 partielle (invariants et WebRTC corrigés en partie, couverture incomplète) ; 2 partielle (identifiant, META/DONE acquittés et annulation locale, sans reprise) ; 3 non achevée (pas d'authentification ni E2EE) ; 4 partielle (simulations et quelques pertes de contrôle, sans matrice de panne complète) ; 5 partielle (compteurs d'émission, sans référence par chemin) ; 6 partielle (lecture des gros fichiers par vagues côté WebTransport, réception en mémoire et WASM sur le thread principal) ; 7 non évaluée (deux ports sur le même hôte ne démontrent pas l'indépendance des chemins).

**Tests de panne :** le scénario de coupure du chemin secondaire a été corrigé : l'ancienne URL de test empêchait la coupure de viser la bonne room et le simulateur continuait à livrer des messages après fermeture. Le scénario bloque désormais les deux sens et vérifie que le chemin principal transporte des données après la coupure ; un fichier de 12 Mio a été reconstruit à l'identique en simulation. Cela ne valide ni une panne de relais réel ni les autres scénarios de la phase 4.

**Optimisation du 25 décembre 2026 (post-mortem du run du 1er décembre) :** le run réel de 381 062 824 octets (557 420 datagrammes émis sur les deux relais, ~57 min, débit utile ≈ 0,11 Mo/s) a été analysé avec les journaux VPS. Causes corrigées : (1) l'AIMD comptait les doublons de sauvetage comme du gaspillage et ramenait la pompe au plancher de 32 sym/s (0,125 Mio/s ; reproduit à 2 % de perte simulée : 84 s pour 12 Mio) ; (2) la persistance chiffrée d'une vague (SHA-256 + AES-GCM + IndexedDB `strict`) bloquait `WAVEDONE` et donc la vague suivante, pendant que l'émetteur réémettait des trous ; (3) le bitmap de sauvetage utilisé datait d'avant la fin de la passe principale et réémettait 125–400 symboles déjà en vol ; (4) le fichier était haché deux fois côté émetteur ; (5) datagrammes fixés à 1200 octets avec remplissage aléatoire et en-tête long de 89 octets. Correctifs : plancher de pompe à 128 sym/s et recul uniquement au-delà de 35 % de gaspillage « utile » (fragments de symboles non encore acceptés, comptés par le récepteur) ; sauvetage sur bitmap postérieur à la passe principale et attente d'un nouveau bitmap ; décodage acquitté immédiatement, persistance en arrière-plan ne bloquant que le `DONE` final (au plus 3 vagues en attente, reprise = renvoi de la vague non persistée) ; détection du silence récepteur (pause d'émission après 4 s, abandon après 25 s au lieu de 34 500 datagrammes perdus en 3,5 min) ; format v3 à en-tête court de 13 octets et sans remplissage (lien `#wally4`), surcoût filaire mesuré 1,043× sans perte et 1,121× à 2 % en simulation sécurisée ; hachage du manifeste unique. Tests : `waves.test.mjs` mesure les fragments réellement émis et impose durée/débit ; 12 Mio à 2 % de perte : 84 s → 12,4 s (0,97 MiB/s), 1 % : 0,99 MiB/s, 0 % : 1,05 MiB/s ; 12 Mio sécurisé et repris à 2 % : 1,22 MiB/s. Validation restante : run réel sur deux machines avec le déploiement, WASM en Worker, revue de sécurité indépendante.

**Moteur Worker et pipeline de vagues (25 décembre 2026, suite) :** pour tenir une cible de 1,5 Mio/s constants même sans les deux fenêtres visibles simultanément, le moteur complet (pompe, WebTransport, WASM, AES-GCM, IndexedDB) tourne désormais dans un Web Worker dédié (`web/worker-client.js` + `web/transfer-worker.js`, fallback direct pour les tests et le chemin WebRTC) ; les timers du Worker ne sont pas bridés par l'onglet caché. La pompe passe à 1536 sym/s de plafond (départ 512), les vagues sont pipelinées sur 3 vagues (la passe principale de la suivante démarre pendant le sauvetage), le feedback bitmap/progress passe à 250 ms, un trou n'est requêté qu'après 800 ms et le sauvetage n'injecte qu'après stabilisation du nombre de trous (ou 2,5 s max) pour ne pas réémettre les symboles encore en vol/en file de déchiffrement. Résultats simulés (Node/Chrome Worker, RTT 336 ms + 1 % de perte) : 24 Mio en 8,9 s (2,71 Mio/s, surcoût 1,042×) non sécurisé et 10,6 s (2,27 Mio/s, 1,095×) sécurisé ; Chrome Worker headless 24 Mio RTT 336 ms + 1 % : 9,3 s (2,59 Mio/s) ; 12 Mio sans perte sécurisé : 4,4 s (2,72 Mio/s, 1,043×) ; 2 % perte sécurisé : 6,5 s (1,84 Mio/s, 1,123×). Les tests `waves.test.mjs` mesurent les fragments réellement émis et incluent le scénario RTT 336 ms ; le test navigateur `?live` (64 Kio sur le VPS réel) couvre le chemin Worker + téléchargement + sauvegarde. Reste à confirmer par un transfert réel de 381 Mo sur deux réseaux/machines avec les deux fenêtres en arrière-plan ; si un « creux » de ligne persiste, l'étape suivante est la grange chiffrée sur le VPS (dépôt puis récupération différée).

**Incident du 1er décembre 2026 :** un transfert réel de 381 062 824 octets a échoué sur la vague 32 après l'expiration de la room au bout de 30 minutes. Les relais VPS utilisaient encore une ancienne version qui supprimait aussi les rooms actives ; la version corrigée a été compilée, testée et déployée sur les deux services. Le client corrige aussi le calcul du débit moyen et évite de réduire davantage le rythme lorsque l'émetteur ne produit pas au rythme demandé et qu'aucun gaspillage n'est observé ; le chiffrement des fragments d'un symbole est effectué en parallèle de façon bornée. L'impact sur le débit réel et la tenue au-delà de 30 minutes restent à confirmer sur deux machines.

**Rejets d'écriture :** côté émetteur WebTransport, un symbole partiellement écrit est réémis intégralement sur un autre chemin disponible ; si tous les chemins rejettent l'écriture, l'erreur remonte. Les écrivains déjà obtenus et l'encodeur sont libérés si l'acquisition d'un écrivain échoue. Ces cas sont couverts par des tests ciblés ; ils ne couvrent pas encore toutes les coupures ni les erreurs côté récepteur et WebRTC.

**Fermeture des chemins de réception :** le récepteur WebTransport laisse un chemin survivant continuer si l'autre échoue. Si tous les chemins se ferment avant la reconstruction, il remonte une erreur, arrête ses temporisateurs et l'interface affiche l'échec. Les tests ciblés simulent les deux cas ; ils ne remplacent pas les tests navigateur ni la reprise après coupure.

**Prototype de reprise et de protection :** les blocs reçus sont persistés chiffrés et acquittés après transaction ; le fichier source et le fichier reconstruit sont vérifiés par manifeste SHA-256. Les scénarios de redémarrage de l'émetteur, du destinataire ou des deux passent en simulation ; une reprise après redémarrage de Chrome passe également sur les relais VPS réels avec un fichier synthétique. L'interface utilise un lien contenant une capacité secrète et des datagrammes chiffrés avec clés éphémères X25519, HKDF et AES-GCM. Le code affiché vérifie le lien, pas l'identité individuelle de chaque détenteur. La sécurité reste expérimentale et non auditée ; voir `SECURITY-MODEL.md`. Le prototype est déployé depuis la branche `main` pour les essais réels.

**Validation restante :** les tests simulés de 1 Gio et de 3 Gio avec redémarrage Chrome, écriture progressive et vérification du manifeste du fichier écrit ont réussi. Le transport et le sélecteur de fichier sont simulés ; ce n'est pas une mesure de débit Internet ni une validation sur deux machines. Il faut encore les cas de panne et de stockage manquants, une vérification sur deux ordinateurs et réseaux distincts, le traitement WASM hors du thread principal, ainsi qu'une revue indépendante du protocole avant toute revendication de sécurité forte.

Ces avancées ne clôturent aucun jalon : il manque notamment une couverture complète du contrôle et des interruptions, la validation indépendante de l'authentification et du chiffrement, les quotas et protections contre les abus, les mesures par chemin et le Worker WASM. La validation sur machines et réseaux indépendants et l'évaluation de relais indépendants restent à réaliser.

## Cible produit retenue

- **Plateforme :** Google Chrome sur ordinateur en priorité. Les autres navigateurs et les appareils mobiles ne bloquent pas le premier jalon de disponibilité ; conserver le chemin WebRTC existant sans lui attribuer de garantie non testée.
- **Capacité :** prendre en charge des fichiers jusqu'à 3 Go dans un premier temps ; pour la validation, couvrir au moins 3 Gio (3 × 2³⁰ octets), seuil plus exigeant. Les 3 Gio ont été reconstruits en simulation après redémarrage ; leur transfert entre machines réelles reste à démontrer. Tester la place disque, la mémoire maximale, la réactivité et l'intégrité de bout en bout.
- **Confidentialité :** viser le chiffrement authentifié de bout en bout et considérer le relais et la signalisation comme non fiables pour le contenu. Authentifier les participants et lier les clés, métadonnées et états du transfert ; prévoir une vérification des correspondants par un canal indépendant pour détecter une substitution. Chiffrer notamment le nom, la taille exacte et les sommes de contrôle ; limiter les métadonnées exposées et étudier le bourrage et le coût de sa mise en œuvre. Les adresses réseau, les volumes et horaires de trafic peuvent rester observables : documenter les fuites résiduelles, y compris celles de WebRTC.
- **Frontière de confiance :** l'application et le navigateur des participants doivent être intègres ; un serveur qui remplace le code JavaScript peut compromettre les clés et les fichiers. Étudier les mécanismes de distribution et de vérification de l'application ; ne pas promettre une protection contre un terminal compromis ou un code malveillant servi aux participants. Faire relire le protocole et son implémentation avant d'affirmer une garantie de sécurité.
- **Reprise :** reprendre après interruption réseau, fermeture d'onglet ou du navigateur et redémarrage de la machine, de l'un ou des deux côtés. Persister un journal vérifié des blocs et l'état cryptographique, retrouver ou redemander les autorisations d'accès aux fichiers et vérifier l'identité et l'intégrité du fichier source avant toute reprise. Prévoir une récupération protégée des clés et une politique d'expiration et de suppression explicite ; interdire toute réutilisation dangereuse de nonce après redémarrage.
- **Limites de reprise :** une reprise ne peut pas être garantie si le fichier source, les données locales ou les clés sont supprimés ou corrompus, si l'espace disque manque, si les autorisations sont refusées ou si le correspondant reste indisponible. Détecter ces cas, expliquer l'action nécessaire et ne jamais annoncer une reprise réussie sans vérification.

La persistance, la sécurité et le traitement progressif deviennent des dépendances du premier parcours produit 3 Gio : les concevoir ensemble dès le protocole, même si la correction des invariants et des simulateurs reste la première étape. La définition technique des primitives et du stockage exige un prototype, une vérification des API Chrome ciblées et une revue de sécurité ; elle n'est pas encore validée.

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
- [ ] Implémenter annulation et reprise explicites après coupure, fermeture et redémarrage, avec stockage persistant et récupération protégée des clés. Définir les cas irréversibles et les messages présentés à l'utilisateur.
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
