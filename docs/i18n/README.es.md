# OpenCI

[English](../../README.md) · [简体中文](README.zh.md) · [日本語](README.ja.md) · **Español** · [Português (Brasil)](README.pt-br.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [한국어](README.ko.md)

Este documento es una traducción; la versión de referencia es el [README en inglés](../../README.md).

OpenCI ejecuta jobs de GitHub Actions en runners de un solo uso. Cambias una línea en un workflow y el job se ejecuta exactamente tal como está escrito:

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

El resultado es el check normal de GitHub Actions. En [openci.network](https://openci.network) funciona una beta gratuita y limitada.

Responsable del proyecto: [@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## Usar la beta alojada

1. Inicia sesión con GitHub en [openci.network/app](https://openci.network/app/).
2. Instala la GitHub App OpenCI Runners en tu organización y elige "Only select repositories". Para los repositorios de una cuenta personal, instala la app aparte que te ofrece la consola; tienes que ser admin del repositorio.
3. Cambia `runs-on` a `openci-2vcpu` (unos 4 GB de memoria) o a `openci-4vcpu` (unos 8 GB) y haz push.

Solo se admiten jobs de Linux x64. Un job puede durar hasta 180 minutos. Mientras no haya ninguna máquina libre, espera en cola, y cada repositorio usa una sola máquina a la vez.

**Repositorios privados y secretos.** Los jobs se ejecutan en máquinas que pueden operar terceros. Quien opera una máquina puede ver el código fuente del job, sus secretos y el `GITHUB_TOKEN`. Una instalación nueva solo acepta jobs de un repositorio privado después de que un admin actual de ese repositorio lo permita en la consola. Deja los jobs de release y de despliegue en máquinas de tu confianza.

## Buscamos patrocinadores de cómputo

La beta alojada es gratuita, y el número de máquinas determina cuántos jobs puede ejecutar. Buscamos personas y empresas que puedan prestar cómputo para la CI de proyectos de código abierto.

- **Qué necesitamos:** máquinas con CPU o GPU, o créditos en la nube.
- **Qué recibes:** tu logotipo en este README y en [openci.network](https://openci.network).
- **Cómo contactarnos:** [abre un issue](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship) contando lo que puedes ofrecer. Los issues son públicos, así que no incluyas datos de contacto privados ni de facturación.

## Cómo funciona

1. Cuando se pone en cola un job con una etiqueta `openci-*`, GitHub envía un webhook `workflow_job` al servidor de control.
2. El servidor pide una máquina y registra un runner just-in-time que acepta un único job.
3. El propio software de runner de GitHub ejecuta el job. La máquina se detiene cuando el job termina.

El servidor de control nunca ejecuta código de los clientes.

| Ruta | Qué es |
| --- | --- |
| `server/` | Servidor de control: inicio de sesión, webhooks, cola, pedidos de máquinas, registro de créditos. Un solo proceso de Bun con SQLite |
| `site/`, `dist/` | Plantillas de página y textos en 9 idiomas, y el sitio estático generado |
| `runner/`, `dispatch/` | Runner aislado del modo anterior, en el que OpenCI elegía y ejecutaba los tests por su cuenta. Ese modo ya terminó para los clientes |
| `proxy/` | Proxy de salida opcional que solo permite registros de paquetes. La beta alojada no lo usa |
| `vps/` | Scripts de agente, invitado e imagen para ejecutar jobs en VM desechables en tus propios hosts KVM |
| `specs/` | Modelos de las reglas de concurrencia |
| `deploy/` | Ejemplo de unidad de systemd y de configuración de nginx |

Muchos comentarios del código están en coreano.

## Alojamiento propio

Puedes ejecutar tú mismo el servidor de control y la consola. **Para ejecutar jobs también necesitas máquinas.** Hay dos formas:

- **Tus propios hosts KVM.** `vps/` incluye un agente que inicia una VM desechable por job. Consulta [`vps/README.md`](../../vps/README.md). El servidor usa estos hosts solo para las cuentas cuyo plan es `paid`, y aun así necesita la configuración del paso 3 para aceptar jobs.
- **Un servicio que alquile máquinas.** El servidor se comunica con una sola API HTTP, en `server/sponsor.ts`. Conecta un servicio que ofrezca esa API o sustituye ese archivo por el tuyo.

Sin máquinas, el servidor arranca y la gente puede iniciar sesión, pero ningún job obtiene máquina.

### 1. Iniciar el servidor de control

Necesitas [Bun](https://bun.sh) 1.4 o posterior y un nombre de host https al que GitHub pueda llegar.

Crea una GitHub App para el inicio de sesión:

- Callback URL: `https://ci.example.com/auth/callback`
- Webhook URL: `https://ci.example.com/webhooks/github`, con un secreto
- Permisos de repositorio: Checks (write), Contents (read), Pull requests (read), Metadata (read)
- Permisos de cuenta: Email addresses (read)
- Evento: Pull request

Pon la configuración en `/etc/openci/openci.env`. Cualquier secreto se puede pasar como archivo con el sufijo `_FILE`:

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

Ejecuta `bun server/main.ts` con estas variables. Escucha en `127.0.0.1:8787` y muestra los nombres de la configuración que falte. `curl http://127.0.0.1:8787/healthz` responde `{"ok":true}`.

`deploy/openci.service` y `deploy/nginx.conf` son ejemplos para un servidor Linux. nginx sirve `dist/` y reenvía `/auth/`, `/api/`, `/webhooks/` y `/healthz` al servidor. Las páginas de `dist/` mencionan openci.network; modifica `site/` y vuelve a generarlas para tu propio host.

### 2. Aceptar jobs con `runs-on`

Crea una segunda GitHub App para organizaciones:

- Webhook URL: `https://ci.example.com/webhooks/runners`, con un secreto distinto
- Permiso de organización: Self-hosted runners (write)
- Permisos de repositorio: Actions (read), Metadata (read)
- Evento: Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

Las cuentas personales necesitan una tercera app con Repository Administration (write), Actions (read) y Metadata (read), que se configura con `OPENCI_PERSONAL_RUNNERS_*`. GitHub exige Administration para registrar un runner en un repositorio personal, así que guarda esa clave con especial cuidado.

### 3. Pedir máquinas

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # origen del servicio de máquinas
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # límite de gasto diario en millonésimas de dólar estadounidense
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

Con `OPENCI_BUY=1`, el servidor sigue exigiendo la configuración `OPENCI_DISPATCH_*` del modo anterior, aunque los jobs con `runs-on` no la usan. Crear el archivo indicado en `OPENCI_STOP_FILE` detiene los pedidos nuevos y cancela los jobs en ejecución.

Este recorrido completo solo se ha usado en openci.network. Cuenta con tener que leer el código si lo configuras en otro sitio.

## Desarrollo

```sh
cd runner && bun install && cd ..   # definiciones de tipos; no hay dependencias en tiempo de ejecución
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # algunos tests necesitan Linux con bubblewrap
(cd site && bun test)
bun site/build.ts      # vuelve a generar dist/ tras un cambio en site/ o en un script o estilo de dist/
bun dispatch/build.ts  # vuelve a generar dispatch/public/openci/batch.js tras un cambio en runner/
```

Las fuentes tipográficas de `dist/` tienen sus propias licencias, en `dist/*-license.txt`.

## Licencia

[MIT](../../LICENSE). Las fuentes tipográficas conservan sus propias licencias, como se indicó arriba.
