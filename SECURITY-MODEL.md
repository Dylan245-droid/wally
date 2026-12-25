# Modèle de sécurité de Wally — version expérimentale

Ce document décrit le prototype local ; il n'est pas une certification. Le protocole et son implémentation n'ont pas encore fait l'objet d'une revue cryptographique indépendante. Ne pas présenter le système comme audité avant cette revue et les tests de sécurité associés.

## Objectif et hypothèses

Les navigateurs des participants et le code JavaScript chargé par chacun sont considérés intègres. Le relais WebTransport et le service de signalisation sont considérés non fiables pour le contenu : ils ne doivent pas obtenir le fichier, son nom exact, sa taille exacte ou son manifeste à partir des trames chiffrées. Un utilisateur partage le lien complet par un canal qu'il juge approprié et compare le code affiché par un autre canal.

Le lien (`#wally4.<transferId>.<secret>`) est une **capacité au porteur** : toute personne qui obtient son secret peut tenter de participer. Le code affiché confirme que les deux parties ont le même lien ; il ne distingue pas deux personnes qui possèdent toutes deux ce lien. Ne pas confondre cette vérification avec une identité personnelle forte ou une autorisation nominative.

Un relais peut observer les adresses réseau, l'identifiant de room, les identifiants et clés publiques éphémères présents dans les trames longues (présence et META), les horaires, le nombre de datagrammes et le volume de trafic. Depuis le format v3, les datagrammes ne sont plus complétés à taille fixe : la longueur de chaque trame chiffrée est visible, ainsi que, sur le trafic établi, un tag d'époque de 4 octets et le numéro de séquence de 8 octets (en-tête court de 13 octets). La taille du fichier reste estimable par le trafic et la durée. Un relais ou un participant malveillant peut retarder, supprimer ou rejouer des paquets et provoquer un déni de service.

## Transport expérimental

- Une capacité aléatoire de 256 bits et l'identifiant de transfert sont placés dans le fragment du lien. Le fragment n'est pas transmis dans la requête HTTP normale ; il peut néanmoins fuiter par le partage du lien, un script du même site, une extension, l'historique ou un appareil compromis.
- Chaque exécution crée une paire X25519 éphémère et un identifiant d'époque aléatoire. La présence du destinataire est authentifiée par la capacité ; les clés de trafic sont dérivées de la capacité (et du secret X25519) avec HKDF-SHA-256 (contexte `wally-secure-datagram-v3`), séparées par direction et époque. Les clés privées éphémères ne sont pas stockées dans les checkpoints.
- Les trames de données et de contrôle sont protégées par AES-GCM ; l'en-tête (long de 89 octets pour présence/META, court de 13 octets une fois les pairs connus : type, tag d'époque de 4 octets, séquence 64 bits) est lié comme donnée authentifiée. Un compteur par époque sert à construire le nonce et n'est jamais réutilisé avec la même clé. Des époques et clés éphémères nouvelles sont créées après redémarrage. Le récepteur vérifie l'époque destinataire et une fenêtre anti-rejeu de 8192 paquets par identité de pair ; des paquets très désordonnés peuvent être rejetés et doivent être compensés par le protocole de transfert. Un paquet court n'est accepté qu'après adoption de l'identité du pair (trame longue de présence ou META) et si son tag d'époque correspond.
- Le manifeste SHA-256 lie les blocs au contenu attendu ; le récepteur vérifie le manifeste avant de confirmer la fin et à nouveau avant la fermeture du fichier sauvegardé. Le manifeste n'authentifie pas à lui seul l'identité d'un participant.

Ces propriétés dépendent de l'utilisation correcte du lien secret et de l'intégrité du code. Elles doivent être confirmées par une revue indépendante, des tests de substitution active, de rejeu et de reprise, ainsi que par une vérification de la gestion des clés et nonces sur toute la durée de vie du transfert.

## Persistance et reprise

Les checkpoints locaux sont chiffrés avec AES-GCM et une clé non extractible conservée dans IndexedDB. Les identifiants de transfert et indices de vagues restent visibles dans la structure locale de la base. Les écritures de checkpoint demandent une durabilité `strict` ; c'est une indication au navigateur et au système, pas une garantie absolue contre toute panne matérielle.

Le moteur de transfert s'exécute dans un Web Worker de même origine en production ; cela ne change pas la frontière de confiance (le code JavaScript servi par l'origine reste supposé intègre) mais retire la dépendance aux timers du thread principal en arrière-plan.

La reconstruction d'une vague est acquittée dès qu'elle est décodée, puis sa vérification SHA-256 et son écriture chiffrée durable sont effectuées en arrière-plan (au plus trois vagues en attente ; la lecture des datagrammes est ralentie au-delà). La confirmation finale `DONE` n'est envoyée qu'après l'achèvement de toutes les écritures durables et la vérification de la racine du manifeste. Une coupure entre décodage et écriture durable fait donc simplement rejouer cette vague lors d'une reprise : l'émetteur conserve son checkpoint tant que `DONE` n'est pas reçu.

Pour un fichier reçu de 128 Mio ou moins, l'interface reconstitue un Blob en mémoire après déchiffrement et vérification des vagues, puis déclenche le téléchargement automatique. Au-delà, l'écriture reste progressive via le sélecteur de fichier (« Enregistrer sous… ») afin de ne pas charger le fichier entier en mémoire. Le résultat fraîchement affiché est masqué de la liste des copies locales jusqu'au rechargement de la page ; la copie reste supprimable ensuite.

Cette protection locale ne résiste pas à du JavaScript malveillant exécuté sur la même origine, à une extension ayant accès au site ou à un système compromis. Les fichiers source et de sortie restent lisibles par leur propriétaire sur son ordinateur. Les checkpoints peuvent être supprimés par l'utilisateur ou par le navigateur selon sa politique de stockage ; une suppression des clés ou des blocs peut rendre la reprise impossible.

La reprise exige de retrouver le même fichier source. Son manifeste est recalculé avant la reprise et chaque bloc est revérifié avant son émission. Un fichier manquant, modifié ou corrompu doit être refusé. L'interface doit signaler les erreurs de quota, de permission et d'écriture sans confirmer à tort le transfert.

## Risques et validation encore ouverts

1. Revue externe du protocole, des primitives, du modèle d'identité, des nonces, de l'anti-rejeu et de la persistance des secrets ; aucune revendication de sécurité forte avant cette revue.
2. Contrôles d'accès et limites d'utilisation du relais : un maximum de sessions par room et un plafond global ne remplacent ni une authentification côté service, ni une limitation de débit ou une protection contre les abus.
3. Protection de la distribution du JavaScript et des dépendances : un serveur de l'application compromis peut livrer du code qui exfiltre les clés avant chiffrement.
4. Tests sur deux ordinateurs et réseaux indépendants, pannes des deux sens, altération, fausses confirmations, stockage plein, perte des clés et redémarrages aux frontières de transaction.
5. Vérifier la capacité de 3 Gio et l'écriture finale sur disque avec une marge d'espace suffisante, puis mesurer le débit et la mémoire ; les tests simulés et le test VPS sur un seul ordinateur ne démontrent pas à eux seuls ces points.
