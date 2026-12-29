# OpenCI

[English](../../README.md) · [简体中文](README.zh.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-br.md) · **Français** · [Deutsch](README.de.md) · [Русский](README.ru.md) · [한국어](README.ko.md)

Ce document est une traduction ; la version de référence est le [README anglais](../../README.md).

OpenCI exécute les jobs GitHub Actions sur des runners à usage unique. Vous changez une ligne dans un workflow, et le job s’exécute exactement tel qu’il est écrit :

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

Le résultat s’affiche comme un check GitHub Actions normal. Une bêta gratuite et limitée tourne sur [openci.network](https://openci.network).

Responsable du projet : [@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## Utiliser la bêta hébergée

1. Connectez-vous sur [openci.network/app](https://openci.network/app/) avec GitHub.
2. Installez l’application GitHub OpenCI Runners dans votre organisation et choisissez "Only select repositories". Pour les dépôts d’un compte personnel, installez l’application distincte que propose la console ; vous devez être admin du dépôt.
3. Remplacez `runs-on` par `openci-2vcpu` (environ 4 Go de mémoire) ou `openci-4vcpu` (environ 8 Go), puis poussez.

Seuls les jobs Linux x64 sont pris en charge. Un job peut durer 180 minutes au maximum. Il attend dans la file tant qu’aucune machine n’est libre, et chaque dépôt utilise une seule machine à la fois.

**Dépôts privés et secrets.** Les jobs s’exécutent sur des machines qui peuvent être gérées par des tiers. L’opérateur d’une machine peut voir le code source du job, ses secrets et son `GITHUB_TOKEN`. Une nouvelle installation n’accepte les jobs d’un dépôt privé qu’après qu’un admin actuel de ce dépôt l’a autorisé dans la console. Gardez les jobs de release et de déploiement sur des machines de confiance.

## Nous cherchons des sponsors de calcul

La bêta hébergée est gratuite, et c’est le nombre de machines qui détermine combien de jobs elle peut exécuter. Nous cherchons des personnes et des entreprises qui peuvent prêter du calcul à la CI open source.

- **Ce dont nous avons besoin :** des machines CPU ou GPU, ou des crédits cloud.
- **Ce que vous y gagnez :** votre logo dans ce README et sur [openci.network](https://openci.network).
- **Comment nous joindre :** [ouvrez une issue](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship) en indiquant ce que vous pouvez proposer. Les issues sont publiques : n’y mettez donc ni coordonnées privées ni informations de facturation.

## Fonctionnement

1. Quand un job portant une étiquette `openci-*` est mis en file d’attente, GitHub envoie un webhook `workflow_job` au serveur de contrôle.
2. Le serveur commande une machine et enregistre un runner just-in-time qui ne prend qu’un seul job.
3. Le logiciel de runner de GitHub lui-même exécute le job. La machine s’arrête à la fin du job.

Le serveur de contrôle n’exécute jamais le code des clients.

| Chemin | Description |
| --- | --- |
| `server/` | Serveur de contrôle : connexion, webhooks, file d’attente, commandes de machines, registre des crédits. Un seul processus Bun avec SQLite |
| `site/`, `dist/` | Modèles de pages et textes en 9 langues, et le site statique généré |
| `runner/`, `dispatch/` | Runner isolé de l’ancien mode, dans lequel OpenCI choisissait et exécutait lui-même les tests. Ce mode a pris fin pour les clients |
| `proxy/` | Proxy de sortie facultatif qui n’autorise que les registres de paquets. La bêta hébergée ne l’utilise pas |
| `vps/` | Scripts d’agent, d’invité et d’image pour exécuter les jobs dans des VM jetables sur vos propres hôtes KVM |
| `specs/` | Modèles des règles de concurrence |
| `deploy/` | Exemple d’unité systemd et de configuration nginx |

Beaucoup de commentaires du code sont en coréen.

## Auto-hébergement

Vous pouvez faire tourner vous-même le serveur de contrôle et la console. **Pour exécuter des jobs, il vous faut aussi des machines.** Il y a deux façons de faire :

- **Vos propres hôtes KVM.** `vps/` contient un agent qui démarre une VM jetable par job. Voir [`vps/README.md`](../../vps/README.md). Le serveur n’utilise ces hôtes que pour les comptes dont le plan est `paid`, et il a quand même besoin des réglages de l’étape 3 pour accepter des jobs.
- **Un service qui loue des machines.** Le serveur dialogue avec une API HTTP, définie dans `server/sponsor.ts`. Connectez un service qui propose cette API, ou remplacez ce fichier par le vôtre.

Sans machines, le serveur démarre et les gens peuvent se connecter, mais aucun job n’obtient de machine.

### 1. Démarrer le serveur de contrôle

Il vous faut [Bun](https://bun.sh) 1.4 ou plus récent et un nom d’hôte https que GitHub peut joindre.

Créez une application GitHub pour la connexion :

- Callback URL : `https://ci.example.com/auth/callback`
- Webhook URL : `https://ci.example.com/webhooks/github`, avec un secret
- Autorisations de dépôt : Checks (écriture), Contents (lecture), Pull requests (lecture), Metadata (lecture)
- Autorisations de compte : Email addresses (lecture)
- Événement : Pull request

Placez les réglages dans `/etc/openci/openci.env`. Chaque secret peut être fourni sous forme de fichier avec le suffixe `_FILE` :

```sh
OPENCI_ORIGIN=https://ci.example.com
OPENCI_PUBLIC_REPOS=1
OPENCI_DB=/var/lib/openci/state.sqlite
OPENCI_STOP_FILE=/var/lib/openci/STOP
OPENCI_WORKER_TOKEN_FILE=/etc/openci/worker-token       # openssl rand -hex 32
GITHUB_APP_ID=
GITHUB_APP_SLUG=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET_FILE=/etc/openci/client-secret
GITHUB_PRIVATE_KEY_FILE=/etc/openci/github-app.pem
GITHUB_WEBHOOK_SECRET_FILE=/etc/openci/webhook-secret
```

Lancez `bun server/main.ts` avec ces variables. Il écoute sur `127.0.0.1:8787` et affiche le nom des réglages manquants. `curl http://127.0.0.1:8787/healthz` répond `{"ok":true}`.

`deploy/openci.service` et `deploy/nginx.conf` sont des exemples pour un serveur Linux. nginx sert `dist/` et transmet `/auth/`, `/api/`, `/webhooks/` et `/healthz` au serveur. Les pages de `dist/` mentionnent openci.network ; modifiez `site/` et régénérez-les pour votre propre hôte.

### 2. Accepter les jobs `runs-on`

Créez une deuxième application GitHub pour les organisations :

- Webhook URL : `https://ci.example.com/webhooks/runners`, avec un autre secret
- Autorisation d’organisation : Self-hosted runners (écriture)
- Autorisations de dépôt : Actions (lecture), Metadata (lecture)
- Événement : Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

Les comptes personnels ont besoin d’une troisième application avec Repository Administration (écriture), Actions (lecture) et Metadata (lecture), configurée via `OPENCI_PERSONAL_RUNNERS_*`. GitHub exige Administration pour enregistrer un runner sur un dépôt personnel : protégez donc cette clé avec un soin particulier.

### 3. Commander des machines

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # origine du service de machines
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # plafond de dépenses quotidien, en millionièmes de dollar américain
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

Avec `OPENCI_BUY=1`, le serveur exige toujours les réglages `OPENCI_DISPATCH_*` de l’ancien mode, même si les jobs `runs-on` ne les utilisent pas. Créer le fichier indiqué par `OPENCI_STOP_FILE` arrête les nouvelles commandes et annule les jobs en cours.

Ce parcours complet n’a été utilisé que sur openci.network. Attendez-vous à devoir lire le code pour le mettre en place ailleurs.

## Développement

```sh
cd runner && bun install && cd ..   # définitions de types ; il n’y a aucune dépendance d’exécution
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # certains tests nécessitent Linux avec bubblewrap
(cd site && bun test)
bun site/build.ts      # régénère dist/ après une modification de site/ ou d’un script ou d’un style dans dist/
bun dispatch/build.ts  # régénère dispatch/public/openci/batch.js après une modification de runner/
```

Les polices de `dist/` ont leurs propres licences, dans `dist/*-license.txt`.

## Licence

[MIT](../../LICENSE). Les polices gardent leurs propres licences, comme indiqué plus haut.
