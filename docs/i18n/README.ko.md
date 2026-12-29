# OpenCI

[English](../../README.md) · [简体中文](README.zh.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-br.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · **한국어**

이 문서는 번역본이며, 기준이 되는 문서는 [영어 README](../../README.md)입니다.

OpenCI는 GitHub Actions 작업을 일회용 러너에서 실행합니다. 워크플로에서 한 줄만 바꾸면 작업이 적힌 그대로 실행됩니다:

```diff
- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu
```

결과는 평소와 같은 GitHub Actions 체크로 나옵니다. 무료 한정 베타를 [openci.network](https://openci.network)에서 운영하고 있습니다.

프로젝트 리드: [@MovieHolic-Plex](https://github.com/MovieHolic-Plex)

## 호스팅 베타 사용하기

1. [openci.network/app](https://openci.network/app/)에서 GitHub로 로그인합니다.
2. 조직에 OpenCI Runners GitHub 앱을 설치하고 "Only select repositories"를 고릅니다. 개인 계정의 저장소라면 콘솔에서 안내하는 별도 앱을 설치하며, 이때는 그 저장소의 admin이어야 합니다.
3. `runs-on`을 `openci-2vcpu`(메모리 약 4 GB) 또는 `openci-4vcpu`(약 8 GB)로 바꾸고 푸시합니다.

x64 Linux 작업만 지원합니다. 작업 하나는 최대 180분까지 실행할 수 있습니다. 비어 있는 기기가 없으면 작업은 대기열에서 기다리며, 저장소마다 한 번에 기기 한 대만 씁니다.

**비공개 저장소와 비밀값.** 작업은 제3자가 운영할 수 있는 기기에서 실행됩니다. 기기 운영자는 작업의 소스 코드, 비밀값, `GITHUB_TOKEN`을 볼 수 있습니다. 새로 설치한 경우, 비공개 저장소의 작업은 그 저장소의 현재 admin이 콘솔에서 허용한 뒤에만 받습니다. 릴리스와 배포 작업은 신뢰하는 기기에서 실행하십시오.

## 컴퓨팅 후원자를 찾습니다

호스팅 베타는 무료이며, 처리할 수 있는 작업의 수는 기기 수에 달려 있습니다. 오픈소스 CI에 컴퓨팅 자원을 빌려줄 수 있는 개인과 회사를 찾고 있습니다.

- **필요한 것:** CPU 또는 GPU 기기, 혹은 클라우드 크레딧.
- **드리는 것:** 이 README와 [openci.network](https://openci.network)에 후원자 로고를 싣습니다.
- **연락 방법:** 제공할 수 있는 내용을 적어 [이슈를 열어 주십시오](https://github.com/openci-network/openci/issues/new?title=Compute%20sponsorship). 이슈는 공개되므로 개인 연락처나 결제 정보는 적지 마십시오.

## 작동 방식

1. `openci-*` 라벨이 붙은 작업이 대기열에 들어가면 GitHub가 제어 서버로 `workflow_job` 웹훅을 보냅니다.
2. 서버는 기기 한 대를 주문하고, 작업 하나만 받는 just-in-time 러너를 등록합니다.
3. 작업은 GitHub의 러너 소프트웨어가 실행합니다. 작업이 끝나면 기기도 멈춥니다.

제어 서버는 고객 코드를 절대 실행하지 않습니다.

| 경로 | 설명 |
| --- | --- |
| `server/` | 제어 서버: 로그인, 웹훅, 대기열, 기기 주문, 크레딧 장부. SQLite를 쓰는 Bun 프로세스 하나로 동작합니다 |
| `site/`, `dist/` | 9개 언어로 된 페이지 템플릿과 문구, 그리고 이로부터 생성된 정적 사이트 |
| `runner/`, `dispatch/` | 이전 방식의 샌드박스 러너입니다. 이 방식에서는 OpenCI가 테스트를 직접 골라 실행했으며, 고객 대상으로는 이미 종료되었습니다 |
| `proxy/` | 패키지 레지스트리만 허용하는 선택형 이그레스 프록시. 호스팅 베타에서는 쓰지 않습니다 |
| `vps/` | 직접 운영하는 KVM 호스트의 일회용 VM에서 작업을 실행하기 위한 에이전트, 게스트, 이미지 스크립트 |
| `specs/` | 동시 실행 규칙의 모델 |
| `deploy/` | systemd 유닛과 nginx 설정 예시 |

코드 주석은 상당수가 한국어로 되어 있습니다.

## 직접 운영하기

제어 서버와 콘솔은 직접 운영할 수 있습니다. **다만 작업을 실행하려면 기기도 있어야 합니다.** 방법은 두 가지입니다:

- **직접 운영하는 KVM 호스트.** `vps/`에는 작업마다 일회용 VM을 하나씩 띄우는 에이전트가 있습니다. [`vps/README.md`](../../vps/README.md)를 참고하십시오. 서버는 요금제가 `paid`인 계정에만 이 호스트를 쓰며, 작업을 받으려면 이 경우에도 3단계의 설정이 필요합니다.
- **기기를 빌려주는 서비스.** 서버는 `server/sponsor.ts`에 있는 HTTP API 하나로 통신합니다. 이 API를 제공하는 서비스를 연결하거나, 그 파일을 직접 만든 것으로 바꾸십시오.

기기가 없어도 서버는 시작되고 로그인도 할 수 있지만, 어떤 작업에도 기기가 배정되지 않습니다.

### 1. 제어 서버 시작하기

[Bun](https://bun.sh) 1.4 이상과, GitHub에서 접근할 수 있는 https 호스트 이름이 필요합니다.

로그인용 GitHub 앱을 만듭니다:

- Callback URL: `https://ci.example.com/auth/callback`
- Webhook URL: `https://ci.example.com/webhooks/github`, 비밀값 설정
- 저장소 권한: Checks (쓰기), Contents (읽기), Pull requests (읽기), Metadata (읽기)
- 계정 권한: Email addresses (읽기)
- 이벤트: Pull request

설정은 `/etc/openci/openci.env`에 넣습니다. 모든 비밀값은 이름에 `_FILE` 접미사를 붙여 파일로 넘길 수 있습니다:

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

이 변수들을 넣고 `bun server/main.ts`를 실행합니다. 서버는 `127.0.0.1:8787`에서 요청을 받으며, 빠진 설정이 있으면 그 이름을 출력합니다. `curl http://127.0.0.1:8787/healthz`를 보내면 `{"ok":true}`로 응답합니다.

`deploy/openci.service`와 `deploy/nginx.conf`는 Linux 서버용 예시입니다. nginx는 `dist/`를 제공하고 `/auth/`, `/api/`, `/webhooks/`, `/healthz`를 서버로 넘깁니다. `dist/`의 페이지에는 openci.network가 적혀 있으므로, 자신의 호스트에서 쓰려면 `site/`를 고친 뒤 다시 빌드하십시오.

### 2. `runs-on` 작업 받기

조직용 GitHub 앱을 하나 더 만듭니다:

- Webhook URL: `https://ci.example.com/webhooks/runners`, 앞과 다른 비밀값 설정
- 조직 권한: Self-hosted runners (쓰기)
- 저장소 권한: Actions (읽기), Metadata (읽기)
- 이벤트: Workflow job

```sh
OPENCI_SPONSOR_ONLY=1
OPENCI_RUNNERS_APP_ID=
OPENCI_RUNNERS_SLUG=
OPENCI_RUNNERS_PRIVATE_KEY_FILE=/etc/openci/runners-app.pem
OPENCI_RUNNERS_WEBHOOK_SECRET_FILE=/etc/openci/runners-webhook-secret
```

개인 계정에는 저장소 권한 Administration (쓰기), Actions (읽기), Metadata (읽기)를 가진 세 번째 앱이 필요하며, `OPENCI_PERSONAL_RUNNERS_*`로 설정합니다. GitHub는 개인 저장소에 러너를 등록할 때 Administration 권한을 요구하므로, 이 앱의 키는 특히 안전하게 보관하십시오.

### 3. 기기 주문하기

```sh
OPENCI_BUY=1
OPENCI_SPONSOR_BASE=https://machines.example.com   # 기기 서비스의 origin
OPENCI_BUYER_KEY_FILE=/etc/openci/buyer-key
OPENCI_DAILY_UUSD=5000000     # 하루 지출 한도(미국 달러의 100만분의 1 단위)
OPENCI_DISPATCH_REPO=openci-runs-example
OPENCI_DISPATCH_APP_ID=
OPENCI_DISPATCH_INSTALLATION_ID=
OPENCI_DISPATCH_KEY_FILE=
```

`OPENCI_BUY=1`이면 서버는 `runs-on` 작업이 쓰지 않는데도 이전 방식의 `OPENCI_DISPATCH_*` 설정을 여전히 요구합니다. `OPENCI_STOP_FILE` 경로에 파일을 만들면 새 주문이 멈추고 실행 중인 작업이 취소됩니다.

이 전체 경로는 openci.network에서만 써 보았습니다. 다른 곳에 구성할 때는 코드를 읽어야 할 일이 생긴다고 생각하십시오.

## 개발

```sh
cd runner && bun install && cd ..   # 타입 정의용이며, 런타임 의존성은 없습니다
cd proxy && bun install && cd ..
(cd server && bun test && bun check --no-script)
(cd runner && bun test && bun check --no-script)   # 일부 테스트는 bubblewrap이 있는 Linux가 필요합니다
(cd site && bun test)
bun site/build.ts      # site/ 또는 dist/의 스크립트·스타일을 바꾼 뒤 dist/를 다시 빌드합니다
bun dispatch/build.ts  # runner/를 바꾼 뒤 dispatch/public/openci/batch.js를 다시 빌드합니다
```

`dist/`의 글꼴에는 각각 별도의 라이선스가 있으며, `dist/*-license.txt`에 들어 있습니다.

## 라이선스

[MIT](../../LICENSE). 글꼴은 위에서 말한 대로 각자의 라이선스를 따릅니다.
