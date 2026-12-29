# OpenCI

[English](../../README.md) · [简体中文](README.zh.md) · **日本語** · [Español](README.es.md) · [Português (Brasil)](README.pt-br.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [한국어](README.ko.md)

この文書は翻訳です。正式な内容は[英語の README](../../README.md) を基準とします。

OpenCI は GitHub Actions のジョブを使い捨てのランナーで実行します。ワークフローの 1 行を変えるだけで、ジョブは書かれたとおりそのまま動きます。

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

結果は通常の GitHub Actions のチェックとして表示されます。無料の限定ベータ版を [openci.network](https://openci.network) で運営しています。

プロジェクトリーダー：[@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## ホスト型ベータ版を使う

1. [openci.network/app](https://openci.network/app/) に GitHub でログインします。
2. Organization に OpenCI Runners GitHub アプリをインストールし、“Only select repositories” を選びます。個人アカウントのリポジトリの場合は、コンソールに表示される別のアプリをインストールします。リポジトリの admin である必要があります。
3. `runs-on` を `openci-2vcpu`（メモリ約 4 GB）または `openci-4vcpu`（約 8 GB）に変えてプッシュします。

対応しているのは x64 Linux のジョブだけです。1 ジョブは最長 180 分実行できます。空いているマシンがない間は順番待ちになり、各リポジトリが同時に使えるマシンは 1 台です。

**非公開リポジトリとシークレット。** ジョブは、第三者が運用している可能性のあるマシンで実行されます。マシンの運用者は、ジョブのソースコード、シークレット、`GITHUB_TOKEN` を見ることができます。新しくインストールした場合、非公開リポジトリのジョブを受け付けるのは、そのリポジトリの現在の admin がコンソールで許可した後だけです。リリースやデプロイのジョブは、信頼できるマシンで実行してください。

## 計算資源のスポンサーを募集しています

ホスト型ベータ版は無料で、実行できるジョブの数はマシンの台数で決まります。オープンソースの CI に計算資源を貸してくださる個人や企業を探しています。

- **必要なもの：** CPU または GPU のマシン、あるいはクラウドのクレジット。
- **提供できるもの：** この README と [openci.network](https://openci.network) へのロゴ掲載。
- **連絡方法：** 提供できる内容を書いて [issue を作成](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship)してください。issue は公開されるため、個人の連絡先や請求に関する情報は書かないでください。

## 仕組み

1. `openci-*` ラベルの付いたジョブがキューに入ると、GitHub が制御サーバーに `workflow_job` webhook を送ります。
2. サーバーはマシンを 1 台発注し、ジョブを 1 件だけ受け取るジャストインタイム（just-in-time）ランナーを登録します。
3. ジョブは GitHub 自身のランナーソフトウェアが実行します。ジョブが終わるとマシンは停止します。

制御サーバーが利用者のコードを実行することはありません。

| パス | 内容 |
| --- | --- |
| `server/` | 制御サーバー：ログイン、webhook、キュー、マシンの発注、クレジット台帳。SQLite を使う Bun のプロセス 1 つで動きます |
| `site/`, `dist/` | 9 言語のページテンプレートとテキスト、および生成された静的サイト |
| `runner/`, `dispatch/` | 以前の方式で使っていたサンドボックス型ランナー。以前の方式では OpenCI がテストを選んで自ら実行していました。この方式は利用者向けには終了しています |
| `proxy/` | パッケージレジストリへの通信だけを許可する、任意の送信プロキシ。ホスト型ベータ版では使っていません |
| `vps/` | 自前の KVM ホスト上で、使い捨ての VM でジョブを実行するためのエージェント、ゲスト、イメージのスクリプト |
| `specs/` | 並行実行ルールのモデル |
| `deploy/` | systemd ユニットと nginx 設定の例 |

コードのコメントの多くは韓国語です。

## セルフホスト

制御サーバーとコンソールは自分で運用できます。**ジョブを実行するには、マシンも必要です。** 方法は 2 つあります。

- **自前の KVM ホスト。** `vps/` には、ジョブごとに使い捨ての VM を 1 台起動するエージェントがあります。[`vps/README.md`](../../vps/README.md) を参照してください。サーバーがこれらのホストを使うのはプランが `paid` のアカウントだけで、ジョブを受け付けるにはやはり手順 3 の設定が必要です。
- **マシンを貸し出すサービス。** サーバーは 1 つの HTTP API とやり取りします。その実装は `server/sponsor.ts` にあります。この API を提供するサービスを接続するか、このファイルを独自の実装に置き換えてください。

マシンがなくてもサーバーは起動し、ログインもできますが、どのジョブにもマシンが割り当てられません。

### 1. 制御サーバーを起動する

[Bun](https://bun.sh) 1.4 以降と、GitHub から到達できる https のホスト名が必要です。

ログイン用の GitHub アプリを作成します。

- Callback URL：`https://ci.example.com/auth/callback`
- Webhook URL：`https://ci.example.com/webhooks/github`（secret を設定）
- Repository permissions：Checks (write)、Contents (read)、Pull requests (read)、Metadata (read)
- Account permissions：Email addresses (read)
- Event：Pull request

設定は `/etc/openci/openci.env` に書きます。シークレットはどれも、`_FILE` を末尾に付けた変数でファイルとして渡せます。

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

これらの変数を設定して `bun server/main.ts` を実行します。サーバーは `127.0.0.1:8787` で待ち受け、足りない設定があればその名前を表示します。`curl http://127.0.0.1:8787/healthz` を実行すると `{"ok":true}` が返ります。

`deploy/openci.service` と `deploy/nginx.conf` は Linux サーバー向けの例です。nginx は `dist/` を配信し、`/auth/`、`/api/`、`/webhooks/`、`/healthz` をサーバーに転送します。`dist/` のページには openci.network と書かれているので、自分のホストで使う場合は `site/` を変更してページを再生成してください。

### 2. `runs-on` のジョブを受け付ける

Organization 用に 2 つ目の GitHub アプリを作成します。

- Webhook URL：`https://ci.example.com/webhooks/runners`（別の secret を設定）
- Organization permission：Self-hosted runners (write)
- Repository permissions：Actions (read)、Metadata (read)
- Event：Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

個人アカウントには、Repository Administration (write)、Actions (read)、Metadata (read) の権限を持つ 3 つ目のアプリが必要で、`OPENCI_PERSONAL_RUNNERS_*` で設定します。個人リポジトリにランナーを登録するには GitHub が Administration 権限を求めるため、この鍵は特に厳重に管理してください。

### 3. マシンを発注する

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # マシンサービスの origin
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # 1 日の支出上限（単位は 100 万分の 1 米ドル）
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

`OPENCI_BUY=1` の場合、`runs-on` のジョブでは使わないにもかかわらず、サーバーは以前の方式の `OPENCI_DISPATCH_*` 設定を必要とします。`OPENCI_STOP_FILE` の場所にファイルを作ると、新しい発注が止まり、実行中のジョブはキャンセルされます。

この一連の構成が使われたのは openci.network だけです。ほかの環境で構築する場合は、コードを読む必要があると考えてください。

## 開発

```sh
cd runner && bun install && cd ..   # 型定義のため。ランタイムの依存関係はありません
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # 一部のテストには bubblewrap の入った Linux が必要です
(cd site && bun test)
bun site/build.ts      # site/ や dist/ 内のスクリプト・スタイルを変更した後に dist/ を再生成します
bun dispatch/build.ts  # runner/ を変更した後に dispatch/public/openci/batch.js を再生成します
```

`dist/` のフォントにはそれぞれ独自のライセンスがあり、`dist/*-license.txt` にあります。

## ライセンス

[MIT](../../LICENSE)。前述のとおり、フォントはそれぞれ独自のライセンスに従います。
