# OpenCI

[English](../../README.md) · **简体中文** · [日本語](README.ja.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-br.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [한국어](README.ko.md)

本文是译文，内容以[英文 README](../../README.md) 为准。

OpenCI 在一次性运行器上执行 GitHub Actions 作业。你只需改动工作流中的一行，作业就会完全按照原样运行：

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

结果照常显示为 GitHub Actions 检查。免费的限量测试版运行在 [openci.network](https://openci.network)。

项目负责人：[@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## 使用托管测试版

1. 在 [openci.network/app](https://openci.network/app/) 用 GitHub 登录。
2. 在你的组织中安装 OpenCI Runners GitHub 应用，并选择“Only select repositories”。如果是个人账户的仓库，请安装控制台提供的单独应用；你必须是该仓库的 admin。
3. 把 `runs-on` 改为 `openci-2vcpu`（内存约 4 GB）或 `openci-4vcpu`（约 8 GB），然后推送。

只支持 x64 Linux 作业。每个作业最长可运行 180 分钟。没有空闲机器时作业会排队等待，每个仓库一次只使用一台机器。

**私有仓库与机密。** 作业运行在可能由第三方运营的机器上。机器运营者可以看到作业的源代码、机密和 `GITHUB_TOKEN`。新安装的应用只有在私有仓库当前的 admin 于控制台中允许后，才会接收该仓库的作业。发布和部署作业请留在你信任的机器上运行。

## 招募算力赞助方

托管测试版是免费的，能运行多少作业取决于机器数量。我们正在寻找愿意为开源 CI 提供算力的个人和公司。

- **我们需要：** CPU 或 GPU 机器，或者云服务积分。
- **你将获得：** 你的标志会展示在本 README 和 [openci.network](https://openci.network) 上。
- **联系方式：** 请[提交 issue](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship)，写明你能提供的资源。issue 是公开的，请不要填写私人联系方式或账单信息。

## 工作原理

1. 当带有 `openci-*` 标签的作业进入队列时，GitHub 会向控制服务器发送 `workflow_job` webhook。
2. 服务器订购一台机器，并注册一个只接收单个作业的即时（just-in-time）运行器。
3. 作业由 GitHub 自己的运行器软件执行。作业结束后机器随即停止。

控制服务器从不运行用户的代码。

| 路径 | 内容 |
| --- | --- |
| `server/` | 控制服务器：登录、webhook、队列、机器订购、积分账本。一个使用 SQLite 的 Bun 进程 |
| `site/`, `dist/` | 9 种语言的页面模板和文本，以及生成的静态网站 |
| `runner/`, `dispatch/` | 旧模式的沙箱运行器。在旧模式中，由 OpenCI 自行挑选并运行测试。该模式已对用户停止 |
| `proxy/` | 可选的出站代理，只允许访问软件包仓库。托管测试版不使用它 |
| `vps/` | 代理程序、客户机和镜像脚本，用于在你自己的 KVM 主机上用一次性 VM 运行作业 |
| `specs/` | 并发规则的模型 |
| `deploy/` | systemd 单元和 nginx 配置示例 |

许多代码注释是韩语。

## 自行托管

你可以自己运行控制服务器和控制台。**要运行作业，你还需要机器。** 有两种方式：

- **自己的 KVM 主机。** `vps/` 中有一个代理程序，会为每个作业启动一台一次性 VM。参见 [`vps/README.md`](../../vps/README.md)。服务器只为套餐为 `paid` 的账户使用这些主机，而且仍然需要第 3 步的设置才能接收作业。
- **出租机器的服务。** 服务器只与一个 HTTP API 通信，代码在 `server/sponsor.ts` 中。你可以接入提供该 API 的服务，或者用自己的实现替换这个文件。

没有机器时，服务器可以启动，用户也能登录，但没有任何作业能分配到机器。

### 1. 启动控制服务器

你需要 [Bun](https://bun.sh) 1.4 或更高版本，以及一个 GitHub 能访问到的 https 主机名。

创建一个用于登录的 GitHub 应用：

- Callback URL：`https://ci.example.com/auth/callback`
- Webhook URL：`https://ci.example.com/webhooks/github`，并设置 secret
- Repository permissions：Checks (write)、Contents (read)、Pull requests (read)、Metadata (read)
- Account permissions：Email addresses (read)
- Event：Pull request

把设置写入 `/etc/openci/openci.env`。每个机密都可以通过带 `_FILE` 后缀的变量以文件形式提供：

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

带上这些变量运行 `bun server/main.ts`。它监听 `127.0.0.1:8787`，并打印缺少的设置名称。`curl http://127.0.0.1:8787/healthz` 会返回 `{"ok":true}`。

`deploy/openci.service` 和 `deploy/nginx.conf` 是用于 Linux 服务器的示例。nginx 提供 `dist/`，并把 `/auth/`、`/api/`、`/webhooks/` 和 `/healthz` 转发给服务器。`dist/` 中的页面写的是 openci.network；要用于你自己的主机，请修改 `site/` 并重新生成这些页面。

### 2. 接收 `runs-on` 作业

为组织创建第二个 GitHub 应用：

- Webhook URL：`https://ci.example.com/webhooks/runners`，并设置另一个 secret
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

个人账户需要第三个应用，权限为 Repository Administration (write)、Actions (read) 和 Metadata (read)，通过 `OPENCI_PERSONAL_RUNNERS_*` 设置。GitHub 要求具有 Administration 权限才能在个人仓库上注册运行器，因此请格外妥善地保管这个密钥。

### 3. 订购机器

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # 机器服务的 origin
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # 每日支出上限，单位为百万分之一美元
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

设置 `OPENCI_BUY=1` 时，服务器仍然要求提供旧模式的 `OPENCI_DISPATCH_*` 设置，尽管 `runs-on` 作业并不使用它们。在 `OPENCI_STOP_FILE` 指定的位置创建文件，即可停止新的订购并取消正在运行的作业。

这条完整路径只在 openci.network 上使用过。在其他地方部署时，请做好阅读代码的准备。

## 开发

```sh
cd runner && bun install && cd ..   # 类型定义；没有运行时依赖
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # 部分测试需要装有 bubblewrap 的 Linux
(cd site && bun test)
bun site/build.ts      # 修改 site/ 或 dist/ 中的脚本、样式后，重新生成 dist/
bun dispatch/build.ts  # 修改 runner/ 后，重新生成 dispatch/public/openci/batch.js
```

`dist/` 中的字体有各自的许可证，见 `dist/*-license.txt`。

## 许可证

[MIT](../../LICENSE)。如上所述，字体保留各自的许可证。
