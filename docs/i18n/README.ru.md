# OpenCI

[English](../../README.md) · [简体中文](README.zh.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-br.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · **Русский** · [한국어](README.ko.md)

Это перевод; эталоном считается [README на английском](../../README.md).

OpenCI выполняет задания GitHub Actions на одноразовых раннерах. Вы меняете одну строку в workflow, и задание выполняется ровно так, как написано:

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

Результат появляется как обычная проверка GitHub Actions. Бесплатная ограниченная бета работает на [openci.network](https://openci.network).

Руководитель проекта: [@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## Как пользоваться бетой на openci.network

1. Войдите на [openci.network/app](https://openci.network/app/) через GitHub.
2. Установите GitHub-приложение OpenCI Runners в свою организацию и выберите "Only select repositories". Для репозиториев личного аккаунта установите отдельное приложение, которое предложит консоль; для этого нужно быть администратором репозитория.
3. Замените `runs-on` на `openci-2vcpu` (около 4 ГБ памяти) или `openci-4vcpu` (около 8 ГБ) и отправьте push.

Поддерживаются только задания для Linux x64. Одно задание может выполняться до 180 минут. Пока нет свободной машины, задание ждёт в очереди, а каждый репозиторий одновременно использует только одну машину.

**Приватные репозитории и секреты.** Задания выполняются на машинах, которыми могут управлять третьи лица. Оператор машины может видеть исходный код задания, его секреты и `GITHUB_TOKEN`. После новой установки задания приватного репозитория принимаются только тогда, когда это разрешит в консоли текущий администратор этого репозитория. Задания выпуска релизов и развёртывания оставьте на машинах, которым вы доверяете.

## Ищем спонсоров вычислительных мощностей

Бета на openci.network бесплатна, и от числа машин зависит, сколько заданий она может выполнить. Мы ищем людей и компании, которые могут предоставить вычислительные мощности для CI проектов с открытым исходным кодом.

- **Что нам нужно:** машины с CPU или GPU либо облачные кредиты.
- **Что вы получите:** ваш логотип в этом README и на [openci.network](https://openci.network).
- **Как с нами связаться:** [откройте issue](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship) и опишите, что можете предложить. Issues публичны, поэтому не указывайте в них личные контакты и платёжные данные.

## Как это работает

1. Когда задание с меткой `openci-*` встаёт в очередь, GitHub отправляет управляющему серверу вебхук `workflow_job`.
2. Сервер заказывает одну машину и регистрирует just-in-time раннер, который берёт ровно одно задание.
3. Задание выполняет штатное ПО раннера от GitHub. Когда задание заканчивается, машина останавливается.

Управляющий сервер никогда не выполняет код клиентов.

| Путь | Что это |
| --- | --- |
| `server/` | Управляющий сервер: вход, вебхуки, очередь, заказ машин, реестр кредитов. Один процесс Bun с SQLite |
| `site/`, `dist/` | Шаблоны страниц и тексты на 9 языках, а также сгенерированный статический сайт |
| `runner/`, `dispatch/` | Раннер с песочницей из прежнего режима, в котором OpenCI сам выбирал и запускал тесты. Для клиентов этот режим завершён |
| `proxy/` | Необязательный исходящий прокси, который пропускает только реестры пакетов. Бета на openci.network его не использует |
| `vps/` | Скрипты агента, гостевой системы и образа для выполнения заданий в одноразовых VM на ваших собственных KVM-хостах |
| `specs/` | Модели правил параллельного выполнения |
| `deploy/` | Пример юнита systemd и конфигурации nginx |

Многие комментарии в коде написаны на корейском.

## Самостоятельное развёртывание

Управляющий сервер и консоль можно запустить у себя. **Чтобы выполнять задания, нужны ещё и машины.** Есть два способа:

- **Собственные KVM-хосты.** В `vps/` есть агент, который запускает по одной одноразовой VM на каждое задание. См. [`vps/README.md`](../../vps/README.md). Сервер использует эти хосты только для аккаунтов с тарифом `paid`, и, чтобы принимать задания, ему всё равно нужны настройки из шага 3.
- **Сервис, который сдаёт машины в аренду.** Сервер работает с одним HTTP API, описанным в `server/sponsor.ts`. Подключите сервис, который предоставляет этот API, или замените этот файл своим.

Без машин сервер запускается и пользователи могут войти, но ни одно задание не получит машину.

### 1. Запустите управляющий сервер

Нужен [Bun](https://bun.sh) версии 1.4 или новее и имя хоста с https, до которого может достучаться GitHub.

Создайте GitHub-приложение для входа:

- Callback URL: `https://ci.example.com/auth/callback`
- Webhook URL: `https://ci.example.com/webhooks/github`, с секретом
- Разрешения репозитория: Checks (запись), Contents (чтение), Pull requests (чтение), Metadata (чтение)
- Разрешения аккаунта: Email addresses (чтение)
- Событие: Pull request

Запишите настройки в `/etc/openci/openci.env`. Любой секрет можно передать файлом через переменную с суффиксом `_FILE`:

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

Запустите `bun server/main.ts` с этими переменными. Сервер слушает `127.0.0.1:8787` и выводит имена недостающих настроек. `curl http://127.0.0.1:8787/healthz` возвращает `{"ok":true}`.

`deploy/openci.service` и `deploy/nginx.conf` — примеры для Linux-сервера. nginx отдаёт `dist/` и передаёт серверу `/auth/`, `/api/`, `/webhooks/` и `/healthz`. На страницах в `dist/` указан openci.network; для своего хоста измените `site/` и пересоберите их.

### 2. Принимайте задания `runs-on`

Создайте второе GitHub-приложение для организаций:

- Webhook URL: `https://ci.example.com/webhooks/runners`, с другим секретом
- Разрешение организации: Self-hosted runners (запись)
- Разрешения репозитория: Actions (чтение), Metadata (чтение)
- Событие: Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

Для личных аккаунтов нужно третье приложение с разрешениями репозитория Administration (запись), Actions (чтение) и Metadata (чтение); оно настраивается через `OPENCI_PERSONAL_RUNNERS_*`. GitHub требует Administration, чтобы зарегистрировать раннер в личном репозитории, поэтому храните этот ключ особенно надёжно.

### 3. Заказывайте машины

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # origin сервиса машин
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # дневной лимит расходов в миллионных долях доллара США
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

При `OPENCI_BUY=1` сервер по-прежнему требует настройки `OPENCI_DISPATCH_*` из прежнего режима, хотя задания `runs-on` их не используют. Если создать файл по пути из `OPENCI_STOP_FILE`, новые заказы прекратятся, а выполняющиеся задания будут отменены.

Целиком этот путь использовался только на openci.network. Если будете настраивать его в другом месте, будьте готовы читать код.

## Разработка

```sh
cd runner && bun install && cd ..   # определения типов; зависимостей времени выполнения нет
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # некоторым тестам нужен Linux с bubblewrap
(cd site && bun test)
bun site/build.ts      # пересобирает dist/ после изменений в site/ или в скрипте либо стиле в dist/
bun dispatch/build.ts  # пересобирает dispatch/public/openci/batch.js после изменений в runner/
```

У шрифтов в `dist/` собственные лицензии — они лежат в `dist/*-license.txt`.

## Лицензия

[MIT](../../LICENSE). Шрифты, как сказано выше, распространяются по своим лицензиям.
