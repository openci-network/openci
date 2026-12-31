# OpenCI

**English** · [简体中文](docs/i18n/README.zh.md) · [日本語](docs/i18n/README.ja.md) · [Español](docs/i18n/README.es.md) · [Português (Brasil)](docs/i18n/README.pt-br.md) · [Français](docs/i18n/README.fr.md) · [Deutsch](docs/i18n/README.de.md) · [Русский](docs/i18n/README.ru.md) · [한국어](docs/i18n/README.ko.md)

OpenCI runs GitHub Actions jobs on one-time runners. You change one line in a workflow, and the job runs exactly as it is written:

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

The result is the normal GitHub Actions check. A free, limited beta runs at [openci.network](https://openci.network).

Project lead: [@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## Use the hosted beta

1. Sign in at [openci.network/app](https://openci.network/app/) with GitHub.
2. Install the OpenCI Runners GitHub App on your organization and choose "Only select repositories". For repositories of a personal account, install the separate app that the console offers; you must be an admin of the repository.
3. Change `runs-on` to one of these labels and push:

| Label | At least |
| --- | --- |
| `openci-2vcpu` | 2 vCPU, 4 GB of memory |
| `openci-4vcpu` | 4 vCPU, 8 GB |
| `openci-8vcpu` | 8 vCPU, 16 GB (few machines) |
| `openci-16vcpu` | 16 vCPU, 32 GB (few machines) |

What to expect from the beta:

- **x64 Linux only**, up to 180 minutes per job.
- **Expect one job at a time per repository.** An account runs at most two at once. The others wait in line.
- **There is a daily budget for machines.** When it is used up, new jobs wait until the next day (UTC). Start times are not guaranteed.
- **Machines differ.** Most are virtual machines and some are containers. In a container, `sudo`, Docker or access to some hosts may be missing. Machines also have fewer tools preinstalled than `ubuntu-latest`, so install what you need with `setup-*` actions.

**Private repositories and secrets.** Jobs run on machines that third parties may operate. The operator of a machine can see the job's source code, secrets and `GITHUB_TOKEN`. This applies to public and private repositories alike. Connect only repositories for which you accept it, and keep release and deploy jobs on machines you trust.

## Looking for compute sponsors

The hosted beta is free, and the number of machines sets how many jobs it can run. We are looking for people and companies who can lend compute to open-source CI.

- **What we need:** CPU or GPU machines, or cloud credits.
- **What you get:** your logo in this README and on [openci.network](https://openci.network).
- **How to reach us:** [open an issue](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship) with what you can offer. Issues are public, so please leave out private contact or billing details.

## How it works

1. GitHub sends a `workflow_job` webhook to the control server when a job with an `openci-*` label is queued.
2. The server orders one machine and registers a just-in-time runner that takes a single job.
3. GitHub's own runner software executes the job. The machine stops when the job ends.

The control server never runs customer code.

| Path | What it is |
| --- | --- |
| `server/` | Control server: sign-in, webhooks, queue, machine orders, credit ledger. One Bun process with SQLite |
| `site/`, `dist/` | Page templates and texts in 9 languages, and the generated static site |
| `runner/`, `dispatch/` | Sandboxed runner of the earlier mode, in which OpenCI picked and ran tests itself. That mode has ended for customers |
| `proxy/` | Optional egress proxy that allows package registries only. The hosted beta does not use it |
| `vps/` | Agent, guest and image scripts for running jobs in disposable VMs on your own KVM hosts |
| `specs/` | Models of concurrency rules |
| `deploy/` | Example systemd unit and nginx configuration |

Many code comments are in Korean.

## Self-hosting

You can run the control server and the console yourself. **To run jobs you also need machines.** There are two ways:

- **Your own KVM hosts.** `vps/` has an agent that starts one disposable VM per job. See [`vps/README.md`](vps/README.md). The server uses these hosts only for accounts whose plan is `paid`, and it still needs the settings of step 3 to take jobs.
- **A service that rents out machines.** The server talks to one HTTP API, in `server/sponsor.ts`. Connect a service that offers this API, or replace that file with your own.

Without machines, the server starts and people can sign in, but no job gets a machine.

### 1. Start the control server

You need [Bun](https://bun.sh) 1.4 or later and an https host name that GitHub can reach.

Create a GitHub App for sign-in:

- Callback URL: `https://ci.example.com/auth/callback`
- Webhook URL: `https://ci.example.com/webhooks/github`, with a secret
- Repository permissions: Checks (write), Contents (read), Pull requests (read), Metadata (read)
- Account permissions: Email addresses (read)
- Event: Pull request

Put the settings in `/etc/openci/openci.env`. Every secret can be given as a file with the `_FILE` suffix:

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

Run `bun server/main.ts` with these variables. It listens on `127.0.0.1:8787` and prints the names of missing settings. `curl http://127.0.0.1:8787/healthz` answers `{"ok":true}`.

`deploy/openci.service` and `deploy/nginx.conf` are examples for a Linux server. nginx serves `dist/` and passes `/auth/`, `/api/`, `/webhooks/` and `/healthz` to the server. The pages in `dist/` name openci.network; change `site/` and rebuild them for your own host.

### 2. Accept `runs-on` jobs

Create a second GitHub App for organizations:

- Webhook URL: `https://ci.example.com/webhooks/runners`, with a different secret
- Organization permission: Self-hosted runners (write)
- Repository permissions: Actions (read), Metadata (read)
- Event: Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

Personal accounts need a third app with Repository Administration (write), Actions (read) and Metadata (read), set through `OPENCI_PERSONAL_RUNNERS_*`. GitHub requires Administration to register a runner on a personal repository, so keep that key especially safe.

### 3. Order machines

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # origin of the machine service
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # daily spending limit in millionths of a US dollar
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

With `OPENCI_BUY=1` the server still requires the `OPENCI_DISPATCH_*` settings of the earlier mode, although `runs-on` jobs do not use them. Creating the file at `OPENCI_STOP_FILE` stops new orders and cancels running jobs.

This full path has been used only on openci.network. Expect to read the code when you set it up elsewhere.

## Development

```sh
cd runner && bun install && cd ..   # type definitions; there are no runtime dependencies
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # some tests need Linux with bubblewrap
(cd site && bun test)
bun site/build.ts      # rebuilds dist/ after a change to site/ or to a script or style in dist/
bun dispatch/build.ts  # rebuilds dispatch/public/openci/batch.js after a change to runner/
```

The fonts in `dist/` have their own licenses, in `dist/*-license.txt`.

## License

[MIT](LICENSE). The fonts keep their own licenses, as noted above.
