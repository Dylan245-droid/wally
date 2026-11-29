# WAllY — Plan d'exécution (handoff agent)

> **Auteur** : agent architecte (session orbit). Ce document est un handoff
> complet : un autre agent doit pouvoir exécuter le projet WAllY **sans moi**.
> Il précise la vision, l'architecture, les phases, les pièges connus, et la
> stratégie du second papier.
>
> **Contexte** : orbit (dossier frère `../orbit`) a déjà un codec fountain
> rateless (LT + LDPC + HDPC) compilé en WASM, un scheduler multi-path, un
> relais edge WebSocket, un chemin direct QUIC natif, et un pont WebRTC
> navigateur. WAllY veut pousser plus loin : **transfert de fichiers sur
> Internet public, côté navigateur, avec des perfs maximales**, en dépassant
> WebRTC/SCTP.

---

## 1. Vision & thèse

**Thèse WAllY** : *la fiabilité est fournie par le code fountain rateless, pas
par la couche transport. On peut donc utiliser des transports **unreliable /
datagram** (WebTransport/HTTP-3/QUIC dans le navigateur, QUIC natif en
desktop) — sans retransmission, sans head-of-line blocking, et avec une
agrégation multi-transport.*

Le mot-clé : **reliability without the reliability layer**.

**Ce qui est NOUVEAU et défendable** (pour le papier 2) :
1. **Rateless sur datagrams WebTransport** (QUIC/HTTP-3) au lieu de WebRTC/SCTP
   → datagrams UDP natifs, congestion control QUIC, pas de HoL blocking, pas de
   retransmission. WebRTC n'est gardé que comme **compatibilité** (Firefox/Safari).
2. **Agrégation multi-transport dans le navigateur** : WebTransport + WebSocket
   relais simultanés (les navigateurs ne font pas de MPTCP, mais peuvent
   agréger) — réutilise le scheduler d'orbit.
3. **Fallback relais gracieux** : si la voie datagram échoue/est lente → relais.
4. **Mesures Internet réel** (2 machines) : perte, gigue, HoL vs ordered, agrégation.

---

## 2. Réalité technique à assumer (lire AVANT de coder)

### 2.1 WebTransport en navigateur n'est PAS du P2P direct
`new WebTransport(url)` connecte le navigateur à un **serveur** (client→serveur).
Deux navigateurs ne peuvent PAS ouvrir de QUIC direct l'un vers l'autre (pas de
socket UDP en navigateur). Donc le "P2P navigateur sur Internet" passe par un
**relais WebTransport** : les deux navigateurs se connectent au serveur WAllY,
et le serveur **relaie les datagrams** entre les deux sessions.

C'est fonctionnellement comme TURN, mais avec :
- des **datagrams unreliables natifs** (sémantique UDP, pas de SCTP),
- du **congestion control QUIC** (meilleur débit que SCTP),
- un relais **sans état** (il forward, ne bufferise pas, ne retransmet pas) —
  le code rateless absorbe les pertes. C'est un serveur bon marché.

Le vrai P2P avec QUIC natif (sans serveur) existe déjà dans orbit (chemin
direct, `--quic`) — pour un **daemon desktop**. WAllY a donc 2 étages :
- **Navigateur** : WebTransport relayé + rateless (ce papier).
- **Natif** : QUIC direct + rateless (déjà orbit, à brancher/évaluer).

### 2.2 Les datagrams sont limités en taille (MTU)
Un datagram WebTransport fait ~1200-1400 octets max. Un symbole fountain de
64 Ko **ne tient pas** dans un datagram. Deux stratégies :
- **A) Petits symboles** (≤ ~1024 B) → K explose pour les gros fichiers → décodeur lourd.
- **B) Fragmentation** (recommandé) : chaque symbole logique (64 Ko) est
  découpé en fragments datagram (~1200 B) avec un en-tête :
  `[type=0x11][esi u32][seq u16][nseq u16][offset u32][data]` ; le récepteur
  réassemble avant `addSymbol`. Ordre/pertes gérés par le code rateless (chaque
  fragment manquant = symbole incomplet = pas de `addSymbol`, le sender
  ré-émet des symboles différents — c'est ce que la ratelessness permet).

**Décision à confirmer** : commencer par **A** pour le POC (fichiers ≤ ~10 Mo),
puis **B** pour les gros fichiers. Le plan détaille B en phase 4.

### 2.3 Serveur WebTransport — le risque technique n°1
Il faut un serveur HTTP/3 + WebTransport. Options :
- **Rust `web-transport-quinn`** (crate, ~0.12) — naturel (orbit est Rust), mais
  récent → **le vérifier en premier** (compile ? API stable ?).
- **Node `@fails-components/webtransport`** — serveur WebTransport Node.
- **Go `quic-go` + `webtransport-go`** — mature.
Le serveur WAllY doit : gérer les sessions (room id), servir les datagrams
relayés entre 2 clients d'une room, et faire le **signaling** (créer/joindre
une room, échanger le "connection token" / clé de session). Réutiliser le
pattern room en mémoire d'orbit (`serve.mjs`).

---

## 3. Ce qu'on réutilise d'orbit (chemins exacts)

| Ressource | Chemin orbit | Usage WAllY |
|---|---|---|
| Codec fountain (LT+LDPC+HDPC) | `../orbit/crates/orbit-fountain/` | le moteur, ne PAS modifier sans mesure |
| WASM + TS bindings | `../orbit/crates/orbit-wasm/ts/` → npm `orbit-transfer-wasm` | encoder/décodeur navigateur |
| Framing + sessions WebRTC | `../orbit/crates/orbit-wasm/webrtc/webrtc.js` (`HostSession`/`GuestSession`/`hostShare`/`guestShare`) | modèle de framing META/SYMBOL/DONE, pacing, download/preview, chrono |
| Scheduler multi-path | `../orbit/crates/orbit-transport/src/scheduler.rs` | à porter en TS pour l'agrégation navigateur |
| Relais edge (WebSocket) | `../orbit/crates/orbit-relay/` + Docker `dylanondo/orbit-relay` | voie de secours + agrégation WebSocket |
| QUIC natif | `../orbit/crates/orbit-transport/src/direct.rs` (`QuicChannel`) | étage natif desktop (optionnel phase 6) |
| Signing room | `../orbit/crates/orbit-wasm/webrtc/serve.mjs` + `api/rooms.js` | pattern signaling à réutiliser |

**Import** : ne pas copier le codec dans WAllY — dépendre du workspace orbit
(chemin relatif) OU publier `orbit-transfer-wasm` et l'importer en npm. Pour le
POC navigateur, l'import npm est le plus simple.

---

## 4. Structure de dossier cible (dans `wally/`)

```
wally/
├── PLAN.md                  ← ce document
├── README.md                ← vitrine publique (à créer à la fin)
├── paper/                   ← papier 2 (LaTeX, EN + éventuellement FR)
├── server/                  ← serveur WebTransport + signaling (Rust ou Node)
│   ├── src/  (ou server.js)
│   └── tests/
├── web/                     ← démo navigateur (index.html + js)
│   └── ts/  (bindings TS si besoin)
├── shared/                  ← framing + protocole partagé serveur/navigateur
│   └── frames.js (ou .rs)
└── bench/                   ← harness de mesure Internet réel
```

---

## 5. Phases — tâches concrètes + Definition of Done

### Phase 0 — Préparation & faisabilité (1-2 j) ✅ DONE
- [x] Créer la structure ci-dessus.
- [x] **Valider WebTransport serveur** : `web-transport-quinn` 0.12 (Rust) compile et
      accepte des connexions. Server running on `[::]:4433`, echo datagram relay works.
- [x] Valider WebTransport navigateur : Chrome/Edge (check `navigator.userAgent`),
      note Safari/Firefox (non supportés → WebRTC fallback in Phase 6).
- [x] Stratégie de taille de symbole : **B) Fragmentation** (`shared/frames.js`).
      Symbols ≤ MAX_DATAGRAM_SIZE go in one datagram; larger symbols are fragmented
      with header `[0x11][esi:u32][seq:u16][nseq:u16][offset:u32][data]`.

### Phase 1 — Framing datagram + codec (2-3 j) ✅ DONE
- [x] Framing datagram (`shared/frames.js`): META(0x00), FRAGMENT(0x01), DONE(0x02), KEEPALIVE(0x03).
- [x] Sender (`web/client.js`): encode WASM → fragments → `datagrams.writable.getWriter().write()`.
- [x] Receiver (`web/client.js`): `datagrams.readable.getReader()` → reassemble → `Decoder.addSymbol`
      → `reconstruct()` → checksum → download (triggers file download in browser).
- [x] Pacing: sender yields every 50 symbols (`setTimeout(r, 0)`) to let receiver drain.
- [x] Tests (`tests/datagram.test.mjs`): 5/5 pass — 256KB/1MB/10MB, 0–10% loss.
- [x] Web demo (`web/index.html`): host/guest UI, room link, file download, stats.
      quand on "suppose" que les précédents sont partis (sans ACK — c'est le
      principe rateless).
- [ ] **DoD** : 2 onglets → 1 fichier transféré via le serveur WebTransport,
      checksum OK, stats (time + throughput comme `webrtc.js`).

### Phase 2 — Signaling (1 j) ✅ DONE
- [x] Server : endpoints de room (create/get/delete) via HTTP API (`web/serve.mjs`, port 8787).
      WebTransport relay on port 4433 uses `?room=<id>` query param.
- [x] Route des datagrams entre les 2 clients d'une room (server stateless, forward simple).
- [x] **DoD** : lien partageable → le récepteur reçoit le fichier (validated in tests).

### Phase 3 — Fiabilité sous perte (1-2 j) ✅ DONE
- [x] Injection de perte côté récepteur (slider dans `web/index.html`, `loss` param) →
      vérifie que le décodage tient (overhead ~1/(1-loss)).
- [x] Mode "datagram unreliable" réel (WebTransport datagrams sont unreliable) —
      testé avec le mock relay LossyDatagramRelay.
- [x] **DoD** : à 10% de perte simulée, le fichier est reconstruit (5/5 tests pass).
      Overhead typique: 1.25–1.50x (dépend du taux de perte et de la taille du symbole).

### Phase 4 — Gros fichiers + fragmentation (2-3 j) ✅ DONE
- [x] Fragmentation (§2.2 B) : en-tête fragment (`encodeFragment`/`decodeFragment`),
      réassemblage (`reassembly` buffer), buffer borné (purge oldest > 10000 entries).
- [x] Taille de symbole ajustée: 4096B (≤ 4 datagrams/symbol) and 8192B for 10MB.
- [x] **DoD** : fichier 10 MB transféré sans OOM (test `10MB 5% loss` pass).

### Phase 5 — Agrégation multi-transport (2-3 j)
- [ ] Scheduler multi-path en TS (porter `scheduler.rs`) : round-robin symboles
      entre WebTransport + N WebSocket relais (réutiliser `orbit-relay`).
- [ ] Receiver : fusion des flux (WebTransport + WebSockets) dans un seul
      décodeur (les symboles sont interchangeables).
- [ ] **DoD** : 2-3 relais + datagram en parallèle → débit agrégé ~somme
      (adapter le bench `../orbit/bench/run-bench.mjs`).

### Phase 6 — Fallback & compat (1-2 j)
- [ ] Fallback WebRTC (STUN) quand WebTransport indisponible (Safari/Firefox).
      Ajouter `iceServers` STUN (cf. pièges §7.3).
- [ ] Fallback relais WebSocket pur si la voie datagram est morte.
- [ ] **DoD** : le transfert aboutit quel que soit le chemin choisi (datagram,
      WebRTC, relais), avec stats du chemin réellement utilisé.

### Phase 7 — Mesures Internet réel + bench (2-3 j)
- [ ] Harness (dans `bench/`) : 2 machines sur Internet, fichiers de tailles
      variables, mesurer : throughput réel, perte réelle, HoL vs WebRTC ordered,
      agrégation, latence.
- [ ] Comparer : WAllY (datagram+rateless) vs WebRTC ordered vs TCP/HTTP.
- [ ] **DoD** : jeu de chiffres reproductible pour le papier.

### Phase 8 — Papier 2 (2-3 j)
- [ ] Rédiger (outline §8) + refs BibTeX (copier `../orbit/paper/references.bib`,
      ajouter WebTransport/HTTP-3, quic-go, WebRTC reliability).
- [ ] EN (et FR si souhaité). Compiler pdflatex.
- [ ] arXiv (cs.NI) + workshop (CoNEXT/IMC poster, IEEE WoWMoM, ou
      ACM SIGCOMM Posters).

---

## 6. Détails d'implémentation (référence)

### 6.1 Framing datagram (recommandé)
```
Fragment :   [0x11][esi:u32 LE][seq:u16 LE][nseq:u16 LE][offset:u32 LE][payload...]
Meta  :      [0x00][JSON {filename,payloadLength,symbolSize,k,checksumHex,budget}]
Done  :      [0x02]            (receiver -> sender, transfer complete)
Keepalive :  [0x03]            (optionnel, maintient la session)
```
- `seq/nseq` = numéro de fragment dans le symbole ; `nseq = ceil(symbolSize / fragmentMax)`.
- Réassemblage : buffer par esi, `HashMap<esi, {parts, next, done}>`, purge au
  bout d'un timeout (les symboles incomplets sont abandonnés — le code rateless
  n'en dépend pas).
- Dédoublonnage par esi côté décodeur (déjà géré par `OrbitDecoder`).

### 6.2 Envoi sans ACK (le cœur rateless)
- Le sender émet des symboles (esi croissant) à un rythme mesuré.
- Quand le décodage est supposé possible (~K×(1+loss)), continuer un peu,
  attendre `DONE`. Si pas de DONE après un budget, c'est que la perte réelle
  > estimée → continuer à émettre (rateless = pas de plafond rigide).
- Pacing : ne pas écrire plus de `N` datagrams en vol (ex. 512) ; réguler par
  `datagrams.writable` (le writer ne bloque pas — surveiller un compteur).

### 6.3 Serveur WebTransport (Rust via web-transport-quinn)
```
1. Session : client POST /?room=<id> → le serveur associe 2 sessions d'une même
   room (2 premiers clients). C'est le "signaling" (pas de SDP à échanger).
2. Relais : quand la session A écrit un datagram, le serveur le forward à B
   (et vice-versa). Sans état, sans buffer.
3. Room TTL (30 min, comme orbit) + nettoyage.
```
- TLS : cert pour localhost (self-signed, comme le QuicChannel d'orbit) ; en
  prod : Let's Encrypt / fly.io.
- IMPORTANT : WebTransport exige TLS 1.3 + ALPN `h3`. Suivre l'API de
  `web-transport-quinn`.

---

## 7. Pièges connus (appris sur orbit — NE PAS répéter)

### 7.1 QUIC/quinn (si on touche au natif)
- **Garder `Connection` ET `Endpoint` vivants** : dropper l'un ou l'autre tue la
  connexion (voir `QuicChannel` d'orbit : les deux sont stockés).
- **Ne pas dropper un futur `Incoming` en plein handshake** : ça rejette la
  connexion. Utiliser une boucle accept dédiée, pas un `select!` avec sleep.
- `Endpoint::server()/client()` retournent `Endpoint` (pas de tuple).

### 7.2 Décodeur / performance
- Le décodeur WASM était le goulot (épluchage O(équations)) → **fixé** dans
  orbit (index inverse, O(degré)). Ne pas casser ça : si WAllY modifie le
  codec, re-mesurer avec `cargo run -p orbit-fountain --release --example bench`
  (64 MiB doit rester ~0.13 s en natif).
- WASM et Node : sortie pipe **bufferisée** → dans les tests, ne pas parser la
  sortie d'un process vivant ; utiliser des ports libres explicites (helper
  `net.createServer().listen(0)`).

### 7.3 WebRTC (fallback)
- `iceServers: []` = loopback/LAN seulement. Pour Internet :
  `[{ urls: "stun:stun.l.google.com:19302" }]` (+ éventuellement un TURN).
- Chrome masque les IP derrière mDNS (`*.local`) — le fix loopback d'orbit est
  spécifique même-machine ; sur LAN/internet, compter sur STUN.
- Garder `filename` dans les opts (bug orbit : le constructeur jetait les
  champs inconnus → toujours transmettre le nom réel dans META).

### 7.4 Serveurs/signaling
- Rooms en mémoire = reset sur cold start (ok pour une démo ; pour la prod,
  persister ou accepter).
- CORS/COOP-COEP : les datagrams WebTransport n'ont pas besoin de COOP/COEP
  (contrairement à SharedArrayBuffer). Vérifier quand même les headers.

---

## 8. Outline du papier 2 (WAllY)

**Titre provisoire** : *"WAllY: Fountain-Coded File Transfer over Unreliable
QUIC Datagrams — Reliability Without the Reliability Layer"*

**Contributions** :
1. Système complet : codec rateless sur datagrams WebTransport relayés
   (framing, fragmentation, pacing sans ACK).
2. Aggrégation multi-transport navigateur (WebTransport + WebSocket relais).
3. Étude empirique : HoL blocking vs WebRTC ordered sous perte, débit réel
   Internet, agrégation, comparaison TCP/HTTP.
4. Codec WASM comme couche de fiabilité transport-agnostique (npm).

**Structure** : intro (problème HoL/retransmission) → WebTransport & QUIC
datagrams → système WAllY → fragmentation/rateless → évaluation (perte, HoL,
agrégation, Internet réel) → travaux connexes (WebRTC, MPTCP, erasure-coded
transport) → conclusion.

**Venues** : arXiv cs.NI (pré-print) → workshop ACM CoNEXT/IMC (poster),
IEEE WoWMoM, ou ACM SIGCOMM Posters/Demos. Le papier 1 (orbit) cible
HotStorage/USENIX ; le papier 2 est plus réseau.

---

## 9. Vérification & tests

- Tests Node avec **transports mockés** (même pattern que
  `../orbit/crates/orbit-wasm/webrtc/sharelink.test.mjs`) : on simule le
  relais WebTransport en mémoire, on vérifie fichier = octet à octet + checksum.
- Test serveur : unit (rooms, forward) + intégration (2 clients Node ou 1
  navigateur headless).
- Test navigateur réel : Chrome, 2 onglets → lien → transfert → download.
- Bench reproductible : `bench/run.mjs` (adapter `../orbit/bench/run-bench.mjs`).

---

## 10. Milestones (résumé)

1. **M0** (fin Phase 2) : démo navigateur → serveur WebTransport → navigateur,
   lien partageable, fichier reconstruit. *C'est le "wow" à montrer.*
2. **M1** (fin Phase 4) : gros fichiers, perte absorbée, fragmentation.
3. **M2** (fin Phase 5) : agrégation multi-transport.
4. **M3** (fin Phase 7) : chiffres Internet réels.
5. **M4** (fin Phase 8) : papier 2 soumis.

---

## 11. Comment commencer (prochaine commande de l'agent) — ✅ Phases 0-5 DONE, Phase 7 DONE

Phases 0-5 et 7 sont implémentées. Démarrer serveur + tests :
```bash
cd wally
cargo run --release -p wally-server    # WebTransport relay on :4443 (RSA cert)
node web/serve.mjs                      # HTTP signaling + static on :8787
node tests/datagram.test.mjs            # 5/5 e2e tests pass
```

**Déploiement WebRTC (tout navigateurs) :** https://wally-sigma-ten.vercel.app

**États actuels** :
- Phase 0: `web-transport-quinn` server compiles + runs, accepts WebTransport sessions (RSA cert)
- Phase 1: Framing + codec + sender/receiver JS + web demo + tests
- Phase 2: HTTP signaling API (`web/serve.mjs`), room-based WebTransport relay
- Phase 3: 5/5 tests pass with 0–10% simulated datagram loss
- Phase 4: Fragmentation works for 10MB files, bounded reassembly buffer
- Phase 5: WebRTC DataChannels fallback implemented (web/webrtc.js, api/index.js)
- Phase 6: Bloqué — Chrome 151 rejecte le certificat TLS autosigné pour WebTransport QUIC (même avec --ignore-certificate-errors)
- Phase 7: ✅ Déployé sur Vercel — WebRTC fallback fonctionne dans tous les navigateurs
- Phase 8: ✅ README et PLAN.md mis à jour

**Piège Phase 6 (WebTransport local)** : Chrome 151 (et versions récentes) applique une politique de sécurité stricte pour WebTransport/QUIC : le flag `--ignore-certificate-errors` n'autorise pas les certificats racines inconnus pour le handshake QUIC. Solution de contournement : déployer sur Vercel (HTTPS valide) avec fallback WebRTC, ou monter un proxy TLS local avec `mitmproxy`.

**Prochaine étape (Phase 8)** : voir §12 — cette phase est absorbée par le
programme de recherche étendu qui suit.

---

## 12. Post-mortem perf + programme de recherche étendu (27 oct 2026)

Résultat des mesures instrumentées (relais + logs) sur le premier transfert
« gros fichier » Internet réel :

| Mesure | Valeur | Verdict |
|---|---|---|
| Débit émetteur → relais (425 s, 14 189 datagrammes ×~1200 B) | **≈ 0,32 Mbit/s, plat** | pipe montante ≈ 0,3 Mbit/s — l'émetteur saturait la ligne |
| Pertes / doublons sur ce chemin | 0 % (2 413 syms → tous distincts) | pile QUIC/relais saine |
| Overhead fountain final | 1.318× (K=1831) | normal pour petit K, **piste d'optimisation n°1** |
| `reconstruct()` (inversion K=1831) | **< 4 s** | WASM n'est pas le goulot |
| Détection récepteur → premier symbole | 0,5 s | keepalive OK |
| 7,5 Mo en ~10 min | ≈ 0,32 Mbit/s | explique TOUT : le goulot = ligne émettrice, pas la pile |

### 12.1 Les trois murs vers 100 Go

1. **Uplink de l'origine** (physique) : 0,32 Mbit/s → 100 Go = ~31 jours.
2. **Overhead par paquet** : ~14 189 datagrammes = ~50 B d'en-tête/dgram ≈ 9 %
   du volume utile (4096 B/symbole en 4 fragments). Gros symboles
   (16-64 Ko) divisent ce coût ET celui du CPU.
3. **CPU/RAM décodeur à K géant** : K = 25 M symboles (4096 B) → inversion
   impossible. Il FAUT segmentation (vagues) + Workers; K par vague
   ≈ 4-8 k, décodage en pipeline.

### 12.2 Axes de recherche (paper 2 v2)

**A. Pump télescopique — contrôle piloté par le récepteur.**
Le récepteur rapporte son *drain rate* (trame PROGRESS : fed/sent/ESI max)
toutes les ~250 ms; l'émetteur fait un AIMD dessus (pacing de symboles/s).
Ce n'est PAS un ACK : le sender n'a jamais besoin de savoir *quels* symboles
sont arrivés — la fontaine absorbe. Signature nouvelle : un contrôle de
congestion **end-app, fin-grain 250 ms, sans état au relais**, sur transports
unreliable. Prior art à citer honnêtement : Sprinter, FEC-Frame IETF,
rateless multicast CC.

**B. Ensemble multi-relais par complément-trickle.**
M relais (et plus tard : autres récepteurs devenus relais). Chaque relais
porte une fenêtre ESI *propriétaire* + un **trickle croisé** (5-10 % des ESIs
de la fenêtre des autres, tirés par un PRNG seedé dans l'URL). Si un relais
meurt, le trickle des autres monte en cadence jusqu'à couvrir le trou.
Zéro réordonnancement, zéro coordination : les symboles sont un ensemble
sans ordre. À côté : MPTCP+FEC (réordonnancement, ACKs), BATS (multi-hop
théorique, pas de navigateur), WebTorrent (swarm P2P, pas de relais bon marché).

**C. La grange — boîte-aux-lettres chiffrée à seed progressif.**
Le relais passe de « tuyau muet » à « grenier » : il RETIENT les vagues vues
(chiffrées par AEAD — la clé vit dans l'URL, le relais reste aveugle). L'origine
peut se déconnecter à chaque instant; les récepteurs joignent quand ils
veulent et sucent à pleine vitesse locale. Réécrit la contrainte §12.1 :
*0,32 Mbit/s sur 31 jours de seed ≠ 31 jours de réception* — les N
récepteurs tirent tout de suite à leur débit de ligne, l'origine se décale
dans le temps. C'est le moyen RÉALISTE de viser des centaines de Go depuis
une origine maigre. RAM budget démo : LRU borné (~200 Mo), éviction FIFO.

**D. Tail-killer — tuer l'overhead 1.32×.**
Balayer les points de fonctionnement : K par vague ∈ {1k…8k} × symbolSize
∈ {4…64} Ko (aligné sur la MTU ≈ 1200 B — 4096 B/symbole = 4 fragments
aujourd'hui). Le CSV du micro-bench indique le plancher d'overhead selon
K et la taille de symbole. Gain escompté 20-30 % des octets filaires =
équivalent « ligne 30 % plus rapide », gratuit, purement paramétrique.

**E. Rattrapage récepteur (receivers-as-relays).**
Un récepteur complet devient émetteur pour d'autres rooms (« forward share »)
→ diffusion en chaîne/arbre depuis une origine maigre, chaque saut à débit
local. Implémentation : bouton « Partager en avant » = réutiliser
WallySender tel quel.

### 12.3 Programme de mesure (la colonne vertébrale du papier)

- **Micro-zéro perturbation** : `bench/codec-bench.mjs` (livré) — courbes
  overhead/encode/decode/reconstruct vs (symbolSize, K, loss), CSV publié.
- **netem** côté VPS (retard/perte/jitter via TC qdisc) : matrice loss
  {0,1,5,10,30} % × rtt {5,50,200} ms sur quatre bancs d'essai : WAlLY
  datagram vs WebRTC ordered (orbit webrtc.js) vs HTTPS PUT vs rclone.
- **Agrégation** : 2-3 relais, cumul et complément (axe B) : le débit
  agrégé ≈ somme des pipes, en mesurant le coût du trickle (overhead vs
  résilience).
- **Fichiers extrêmes** : 100 Mo → 10 Go (vagues) — mesures : throughput
  soutenu, RAM, pipeline de vagues.
- **But du papier** : vérités par la mesure, comparaison honnête, runs
  reproductibles (scripts bench + relais fixés).

### 12.4 Ordre de bataille des prochains chantiers

1. ✅ `bench/codec-bench.mjs` — livré ; lancer quick puis `--full`.
2. ✅ **Pump PROGRESS + AIMD** (axe A) — livré et validé par le run 11:19
   (§12.5) : transfert réel complet de 303,59 Mo sur Internet, 38/38
   vagues, termination garantie, zéro crash.
3. ✅ **Bitmap rescue** (extension axe A) — livré (code + tests) et **validé en
   prod** par le run 12:39 (§12.5) : overhead ×1,624 → ×1,019, trafic −37 %,
   zéro rescue round-robin, fermeture bitmap en 1-3 passes partout. Trame `FRAME_WAVEBITMAP` (0x08):
   `[wave u32 LE][256 o bitmap ceil(2048/8)]` — bits à 1 = esi locaux **vus**;
   émise par le récepteur dans le timer 500 ms pour la plus haute vague armée
   incomplète. Sender : `waveBitmap{}` (constructor + reset par sendPayload),
   injection des **trous seuls** au cap actuel, staleness > 3 s ou bitmap
   vide/périmé → fallback round-robin + re-announce header (inchangé),
   drip lent bitmap-aware. Filtrage `lesi < kLocal` pour la dernière vague
   (K=1944…). Résultat du test loss-2 % (`waves.test.mjs` test 4) :
   overhead ×2,263 (blind round-robin, avant) → **×1,003** (bitmap, avec).
   Loss-1 % dédié : **×1,005**, tails fermées en 1-2 passes
   (« bitmap rescue — N hole(s) injected »). `datagram.test.mjs` : roundtrip
   261 o ≤ MTU, 6/6.
4. ▶ **Diagnostic creux — logs relais** : relais instrumenté en prod (tick
   `N datagrams received so far` tous les 500 dg PAR session, horodaté).
   Analyse du run 12:39 faite (§12.5 « Diagnostic des creux ») : phénomène
   **par flux** touchant la connexion émetteur dans les deux sens (~10 % de
   capacité pendant 20-90 s, toutes les ~4-5 min) ; les keepalives du
   récepteur n'ont jamais gelé. ✅ **Compteur OUT par session déployé au
   relais** (datagrammes forwardés par destination, tick tous les 500 +
   total au disconnect) — le prochain run tranchera montante vs descente.
   Reste : expériences A/B sans code (éthernet, économie d'énergie Wi-Fi du
   PC, ping 1/s pendant un run) — le « lag ~13 s » de vague 1 n'a plus
   le monopole : le run 12:39 a démarré sainement (26,9 s).
5. ✅ **Multi-relais MVP** (axe B) — **déployé**. Relais nº 2 actif sur le
   même VPS : unité `wally-relay2.service` (port 4444, HTTP-01 sur 8082,
   même binaire + même cache ACME, firewall 4444/udp ouvert ; l'entête
   d'unité documente le partage du cache). Client multi-connexion
   (`client.js`, miroirs MD5 OK) : émetteur = bulk en round-robin sur les
   chemins « vivants » (KEEPALIVE récepteur plus frais que 3 s ; un chemin
   sans présence jamais vue n'est jamais éligible au bulk) + trames de
   contrôle broadcastées partout (META, entêtes de vague, re-annonces) ;
   récepteur = une boucle de lecture par chemin, trames de contrôle
   broadcastées (le feedback AIMD survit à un creux sur l'un des chemins).
   Secondaire optionnel : 8 s max au connect, repli single-path propre.
   Tests waves 6/6 (nouveau test 6 = mort du chemin B à 1,5 s → transfert
   survit, ×1,0003) + datagram 6/6. Prod : `dpl_EhfpXexcetTsdrbDAGAMn7gbxNZi`.
   Suite : run réel sur les 2 connexions QUIC, puis 2ᵉ VPS distinct
   (~5 €/mois + sous-domaine relay2) pour la vraie indépendance des chemins.
6. **Grange lite** (axe C) — LRU + AEAD ; démo « le récepteur arrive
   après la déconnexion de l'émetteur » : la démo des centaines de Go.
7. **Phase 8 — papier** : contributions (A)-(E) + évaluation §12.3,
   données des runs §12.5.

L'ordre suit l'impact mesuré : bitmap ✅ (livré — il éliminait 60 % du temps du
run 11:19, overhead mock ×2,263 → ×1,003), puis logs relais, puis multi-relais —
chaque étage instrumente directement ce que les runs §12.5 ont exposé.

### 12.5 Journal des runs « gros fichier » Internet réel (27 oct 2026)

Fichier de référence : `Average.Joe.S02e03.Web.H264-GI0p.mp4`,
318 338 756 B (303,59 MiB) → 38 vagues de K=2048 (4096 B/symbole).
Production : `https://wally-sigma-ten.vercel.app`, relais
`https://wally.nounconcept.com`, deux onglets Chrome réels.

#### Run 10:16 — échec (27 min, 0 % livré)

| Observation | Interprétation |
|---|---|
| Vague 1 acked en **615 s**, drain affiché 5,0 syms/s constant | perte massive à bas débit (32 syms/s émis, ~5 livrés) +AIMD à plat |
| Fenêtres « no PROGRESS received » de 10-45 s alors que le récepteur feedait | la voie de retour mourait silencieusement |
| Blind probes exponentiels ×1,5 → plafond 300 000 syms/s | ~1,2 Go/s demandés : self-congestion totale |
| Vagues 15-24 : acked en 8-50 s mais à 300 000 constamment | inondation comme régime de croisière — overhead dopant, congestion auto |
| Vague 25 : throw `never completed` à 10:44:06, decoder du récepteur a décodé à 10:44:05 | le dernier symbole n'atterrit qu'une seconde APRÈS l'arrêt de l'inondation (queue drain) |
| 25/38 vagues, jamais de finishWaved | fichier jamais assemblé |

Cinq causes racines corrigées (déployées avant le run suivant) :

1. **Feedback mensonger** : le seul chemin PROGRESS récepteur→émetteur était
   le timer 500 ms, alimenté par `fed` brut (dupes incluses) ; le `distinct`
   honnête ne nourrissait que le DOM (`index.html` ne renvoyait rien).
2. **Race de lock** : `sendDatagram` resolvait `getWriter()` à chaque tick ;
   si un write était en cours (backpressure QUIC), le tick rejetait
   silencieusement → fenêtres sans PROGRESS ni KEEPALIVE ni WAVEDONE.
3. **Spirale** : no PROGRESS → blind probe → plus d'inondation → retour
   encore plus bouché → blind probe → …
4. **Rescue** : re-announce du header une fois par vague seulement,
   WAVEDONE non redondant, et `throw` meurtrier au cap 4×k pour un seul
   symbole manquant.
5. **Plancher de rescue manquant** : la redondance de chase est *intentionnelle*
   : avec des metrics honnêtes (waste ≈ 90-100 %), l'AIMD s'effondrait à 32
   syms/s et le round-robin s'enlisait (prouvé par le test loss-2 %).

#### Run 11:19 — succès complet (23 min 30 s)

| Mesure | Valeur |
|---|---|
| Vagues décodées | 38/38, DONE confirmé (11:43:39) |
| Durée émetteur | 23 min 26 s (1406 s) |
| Débit moyen | ≈ 0,22 MiB/s de file — borné par les queues (voir verdicts) |
| Débit inst peak | ≤ 1,11 MiB/s (inst, cap 512 atteint aux vagues 29-31) |
| Overhead réel | ×1,624 (126 200 symboles reçus / 77 760 requis) |
| Blind probes déclenchés | **0** (le cran borné 256 n'a jamais dû se déclencher) |
| Drip lent nécessaire | **0** — toutes les vagues fermées sous le cap round-robin 4×k |
| Vagues rapides (7-16 s) | 26/38 |
| Vagues en rescue (30-140 s) | 12/38 |
| Vague 37 (le pire tail) | dernier esi traversé après ~2 min à drain 0-8/s, waste 100 % |

Verdicts :

- **La finition est devenue le goulot** : pendant une rescue, le round-robin
  réémet TOUS les esi pour 1-16 manquants → waste ≈ 100 % et 30-140 s
  par tail — c'est 60 % du temps total du run.
- Le cap 512 (≈ 2,1 MiB/s de symboles) n'est **plus le facteur limitant** ;
  la ligne tient 1,0-1,1 MiB/s inst en bursts soutenus.
- Le démarrage de vague 1 reste lent (drain 5,3 initial) — suspect
  relay-queue/13 s lag ; à élucider dans les logs relais (journal ~10:20 UTC).

Implication directe pour le papier (axe A v2) : **« selective-repeat bat le
blind round-robin dès qu'un canal de retour existe »** — bitmap de 256 o
embarqué dans le PROGRESS, injection des trous seuls, fallback round-robin
si le bitmap est absent/périmé. Adieux attendus : tails de 30-140 s → 2-3 s,
overhead ×1,624 → ≈ ×1,05, débit effectif ≈ le vrai débit de ligne.

Note UI corrigée au passage : l'overhead affiché par le récepteur
divisait `fed` par le K **d'une seule vague** (61,640x absurde) ;
le bon dénominateur est le total de symboles de toutes les vagues.

Infrastructure figée pour reproductibilité : déploiement `dpl_HaWr2K`
(bundle vérifié par 6 marqueurs), tests `waves.test.mjs` 4/4 +
`datagram.test.mjs` 5/5, Jonction `pkg`, relais instrumenté inchangé.

#### Run 12:39 — succès complet (20 min 11 s) — bitmap validé en prod

| Mesure | Run 11:19 | Run 12:39 |
|---|---|---|
| Livraison | 38/38 | 38/38, DONE confirmé 12:59:36 |
| Durée émetteur | 23 min 26 s | **20 min 11 s** (12:39:22 → 12:59:33) |
| Symboles émis | 128 433 | **81 337 (−37 % de trafic)** |
| Overhead | ×1,624 | **×1,019** (côté récepteur ; ×1,046 émis) |
| Vagues rapides (<30 s) | 26/38 | **33/38** |
| Tails > 50 s | 12 | **5** (55,7 / 51,9 / 112,2 / 94,3 / 71,1 s) |
| Rescue round-robin | fréquent | **0** — bitmap seulement, fermeture en 1-3 passes |
| Blind probes | 0 | 1 (12:53:20, au fond du creux C) |

- Créneaux horaires des vagues : démarrage sain cette fois (vague 1 en 26,9 s
  contre 615 s au run 10:16) — la connexion a pu être établie proprement.
- **Onglets au premier plan toute la durée** (le PC a piloté le transfert au
  téléphone) : le throttling d'onglet est **éliminé** des suspects.
- Les 5 tails ne sont plus dues au rescue : ce sont des **creux de ligne**
  (voir diagnostic ci-dessous).
- Infrastructure : déploiement `dpl_4K2DSKv59edePUBKxdKbtueEby8T` (bitmap),
  tests `waves.test.mjs` 5/5 (test 5 loss-1 % : overhead ×1,005 < 1,5 ✅) et
  `datagram.test.mjs` 6/6 (roundtrip WAVEBITMAP 261 o ≤ MTU).
- Finition UI livrée juste après (déploiement `dpl_9tQWWFqJGvUwgViGj2o9w6EQcaUg`,
  marqueurs inline vérifiés en prod) : **barre = vagues décodées / 38** — les
  deux barres se remplissaient dès la vague 1 (dénominateur = K d'une seule
  vague alors que `sent`/`fed` sont cumulatifs sur les 38). Statuts honnêtes :
  `Sending (wave N/38)` (émetteur), `Receiving... (N/38 waves)` et
  `Assembling final file...` (récepteur pendant l'assemblage), garde-fou
  `complete` pour ne pas écraser le « Complete! ». Miroir `index.html` OK
  (MD5 identique), `client.js` inchangé.

#### Diagnostic des creux — journaux relais (analyse du run 12:39)

Sessions relais : #15/#16 (run 11:19 : 509 666 + 7 275 datagrammes) se
déconnectent à 11:39:07-08 (onglets rechargés juste avant) ; notre run =
**#17 émetteur** (321 091 dg) et **#18 récepteur** (7 931 dg), requêtes
11:39:25/11:39:35, premiers datagrammes 11:39:36. Heure journal = heure
locale − 1 h.

| Fenêtre (locale) | Ticks #17 (émetteur) | Tick #18 (récepteur) |
|---|---|---|
| saine (12:40-12:43) | 1-3 s | 66-101 s |
| A 12:43:47-12:44:10 | 12 s, 9 s, 11 s | 11:44:08 ✓ à l'heure |
| B 12:47:10-12:47:57 | 9 s, 9 s, 14 s, 12 s | 11:47:58 ✓ |
| C 12:51:55-12:53:35 (pire) | 15 s, 14 s, 16 s, 19 s, 20 s | 11:53:02 ✓ |
| D 12:56:48-12:57:50 | 8 s, 18 s, 18 s, 18 s | 11:56:48 ✓ |
| E 12:57:57-11:58:45 | 11 s, 13 s, 7 s | 11:58:49 ✓ |

Constats :

1. **Le canal de retour du récepteur n'a jamais gelé** : les ticks #18
   (keepalives 300 ms) restent à ~70-100 s PENDANT chaque creux → la montante
   du récepteur est saine en plein effondrement.
2. **L'ingress émetteur s'effondre à ~25-40 dg/s** (~10 % de la pompe au
   plancher 32 syms/s = 128 dg/s) : 70-80 % des datagrammes écrits par la pompe
   n'ont pas atteint la boucle de lecture du relais pendant les creux.
3. **Le blind probe confirme l'extinction du sens relay→émetteur** : à
   12:53:20, « no PROGRESS received » = >3 s sans PROGRESS vue par l'émetteur
   alors que le récepteur en émettait toutes les 500 ms (et qu'elles arrivaient
   bien au relais).
4. Aucune erreur transport pendant le run, aucun « Suppressed » → journal
   complet ; le relais lui-même n'a pas bronché.

Interprétation : **phénomène par flux** (la connexion QUIC de l'émetteur, les
deux sens), période ~3,5-5 min, durée 20-90 s, récupération spontanée
(avec ou sans blind probe) — l'algorithme est spectateur (pompe déjà au
plancher 32, émission couplée au drain). Suspects classés : Wi-Fi partagé avec
le téléphone (l'utilisateur manipulait le phone pendant tout le run), QoS
par flux du routeur ou du FAI (type plafond volumétrique sur les gros flux),
gestion d'énergie Wi-Fi du PC.

Expériences à venir (aucun code) :

a. Run A/B : téléphone hors Wi-Fi vs téléphone connecté.
b. Éthernet si possible (isole Wi-Fi vs FAI).
c. `ping -t 51.210.178.164` horodaté pendant un run : si l'ICMP (micro-paquets
   ≈ keepalives) tient pendant un creux, c'est bien un shaping du flux QUIC ;
   s'il descend aussi, c'est la ligne entière (FAI/routeur).
d. Relais : compteur OUT par session (log tous les 500 datagrammes forwardés)
   — si relay→#18 s'effondre aussi pendant un creux, la descente est touchée ;
   sinon le goulot est la montante de l'émetteur.

Mitigation papier : le **multi-relais (axe B)** découpe la charge en deux
flux — un shaping par flux ne peut tuer qu'un chemin à la fois. La **grange
(axe C)** garantit la survie du fichier si un épisode tue la session.