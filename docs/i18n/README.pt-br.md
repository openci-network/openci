# OpenCI

[English](../../README.md) · [简体中文](README.zh.md) · [日本語](README.ja.md) · [Español](README.es.md) · **Português (Brasil)** · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [한국어](README.ko.md)

Este documento é uma tradução; a versão de referência é o [README em inglês](../../README.md).

O OpenCI roda jobs do GitHub Actions em runners de uso único. Você muda uma linha em um workflow, e o job roda exatamente como foi escrito:

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

O resultado é o check normal do GitHub Actions. Um beta gratuito e limitado está no ar em [openci.network](https://openci.network).

Responsável pelo projeto: [@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## Use o beta hospedado

1. Entre com o GitHub em [openci.network/app](https://openci.network/app/).
2. Instale o GitHub App OpenCI Runners na sua organização e escolha "Only select repositories". Para repositórios de uma conta pessoal, instale o app separado que o console oferece; você precisa ser admin do repositório.
3. Troque `runs-on` por `openci-2vcpu` (cerca de 4 GB de memória) ou `openci-4vcpu` (cerca de 8 GB) e faça push.

Só há suporte a jobs Linux x64. Um job pode rodar por até 180 minutos. Enquanto nenhuma máquina estiver livre, ele espera na fila, e cada repositório usa uma máquina por vez.

**Repositórios privados e secrets.** Os jobs rodam em máquinas que podem ser operadas por terceiros. O operador de uma máquina pode ver o código-fonte do job, os secrets e o `GITHUB_TOKEN`. Uma instalação nova só aceita jobs de um repositório privado depois que um admin atual dele permitir isso no console. Mantenha os jobs de release e de deploy em máquinas em que você confia.

## Procuramos patrocinadores de computação

O beta hospedado é gratuito, e o número de máquinas define quantos jobs ele consegue rodar. Procuramos pessoas e empresas que possam emprestar computação para a CI de projetos de código aberto.

- **Do que precisamos:** máquinas com CPU ou GPU, ou créditos de nuvem.
- **O que você ganha:** seu logotipo neste README e em [openci.network](https://openci.network).
- **Como falar com a gente:** [abra uma issue](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship) dizendo o que você pode oferecer. As issues são públicas, então não inclua dados de contato privados nem de cobrança.

## Como funciona

1. Quando um job com um rótulo `openci-*` entra na fila, o GitHub envia um webhook `workflow_job` ao servidor de controle.
2. O servidor pede uma máquina e registra um runner just-in-time que aceita um único job.
3. O próprio software de runner do GitHub executa o job. A máquina é desligada quando o job termina.

O servidor de controle nunca roda código de clientes.

| Caminho | O que é |
| --- | --- |
| `server/` | Servidor de controle: login, webhooks, fila, pedidos de máquinas, registro de créditos. Um único processo Bun com SQLite |
| `site/`, `dist/` | Modelos de página e textos em 9 idiomas, e o site estático gerado |
| `runner/`, `dispatch/` | Runner isolado do modo anterior, em que o próprio OpenCI escolhia e rodava os testes. Esse modo foi encerrado para os clientes |
| `proxy/` | Proxy de saída opcional que só permite registros de pacotes. O beta hospedado não o usa |
| `vps/` | Scripts de agente, convidado e imagem para rodar jobs em VMs descartáveis nos seus próprios hosts KVM |
| `specs/` | Modelos das regras de concorrência |
| `deploy/` | Exemplo de unidade do systemd e de configuração do nginx |

Muitos comentários do código estão em coreano.

## Hospedagem própria

Você pode rodar o servidor de controle e o console por conta própria. **Para rodar jobs, você também precisa de máquinas.** Há dois caminhos:

- **Seus próprios hosts KVM.** `vps/` tem um agente que inicia uma VM descartável por job. Veja [`vps/README.md`](../../vps/README.md). O servidor só usa esses hosts para contas cujo plano é `paid`, e mesmo assim precisa da configuração da etapa 3 para aceitar jobs.
- **Um serviço que aluga máquinas.** O servidor conversa com uma única API HTTP, em `server/sponsor.ts`. Conecte um serviço que ofereça essa API ou substitua esse arquivo pelo seu.

Sem máquinas, o servidor inicia e as pessoas conseguem entrar, mas nenhum job recebe uma máquina.

### 1. Inicie o servidor de controle

Você precisa do [Bun](https://bun.sh) 1.4 ou mais recente e de um nome de host https que o GitHub consiga acessar.

Crie um GitHub App para o login:

- Callback URL: `https://ci.example.com/auth/callback`
- Webhook URL: `https://ci.example.com/webhooks/github`, com um secret
- Permissões de repositório: Checks (write), Contents (read), Pull requests (read), Metadata (read)
- Permissões de conta: Email addresses (read)
- Evento: Pull request

Coloque a configuração em `/etc/openci/openci.env`. Qualquer secret pode ser passado como arquivo com o sufixo `_FILE`:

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

Rode `bun server/main.ts` com essas variáveis. Ele escuta em `127.0.0.1:8787` e mostra os nomes das configurações que faltam. `curl http://127.0.0.1:8787/healthz` responde `{"ok":true}`.

`deploy/openci.service` e `deploy/nginx.conf` são exemplos para um servidor Linux. O nginx serve `dist/` e encaminha `/auth/`, `/api/`, `/webhooks/` e `/healthz` para o servidor. As páginas em `dist/` citam openci.network; altere `site/` e gere as páginas de novo para o seu próprio host.

### 2. Aceite jobs com `runs-on`

Crie um segundo GitHub App para organizações:

- Webhook URL: `https://ci.example.com/webhooks/runners`, com outro secret
- Permissão de organização: Self-hosted runners (write)
- Permissões de repositório: Actions (read), Metadata (read)
- Evento: Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

Contas pessoais precisam de um terceiro app com Repository Administration (write), Actions (read) e Metadata (read), configurado por `OPENCI_PERSONAL_RUNNERS_*`. O GitHub exige Administration para registrar um runner em um repositório pessoal, então guarde essa chave com cuidado redobrado.

### 3. Peça máquinas

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # origem do serviço de máquinas
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # limite de gasto diário em milionésimos de dólar americano
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

Com `OPENCI_BUY=1`, o servidor ainda exige as configurações `OPENCI_DISPATCH_*` do modo anterior, embora os jobs com `runs-on` não as usem. Criar o arquivo indicado em `OPENCI_STOP_FILE` interrompe novos pedidos e cancela os jobs em execução.

Esse caminho completo só foi usado em openci.network. Conte com a necessidade de ler o código ao configurá-lo em outro lugar.

## Desenvolvimento

```sh
cd runner && bun install && cd ..   # definições de tipos; não há dependências de runtime
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # alguns testes precisam de Linux com bubblewrap
(cd site && bun test)
bun site/build.ts      # gera dist/ de novo após uma mudança em site/ ou em um script ou estilo de dist/
bun dispatch/build.ts  # gera dispatch/public/openci/batch.js de novo após uma mudança em runner/
```

As fontes em `dist/` têm licenças próprias, em `dist/*-license.txt`.

## Licença

[MIT](../../LICENSE). As fontes mantêm suas próprias licenças, como indicado acima.
