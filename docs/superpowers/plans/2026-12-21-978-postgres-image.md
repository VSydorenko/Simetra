# План #978: образ Postgres профілю `postgres`

- **Статус:** чернетка на прийняття `chief-architect`. Рішення архітекторки 21.12: два PR (Р-978-1); стадії `profile`/`stack` в одному Dockerfile, файл піна, тег `<pg>-<n>` з Dockerfile, простий workflow публікації (Р-978-2…4); зведення кроків стека CI — `Refs #566`.
- **Issue:** #978 (віха М2), #566 частково. Гілка `issue-978-postgres-image`, worktree `.worktrees/978-postgres-image` від `main` 7030ea789.
- **Частини:** А (PR-A, `Refs #978`, `Refs #566`) — задачі 0–4; Б (PR-B, `Closes #978`) — задачі 5–6, лише після першої публікації образу власником.
- **Якорі після:** частина Б — після злиття PR-A і запуску `workflow_dispatch` власником (дайджест образу).
- **Лише CI:** повні рівні `unit`, `db`, job-и `packaging`, `host-template`. Локально — цільові `run-tests unit --filter <файл>`; DB-рівень — лише на власному стеку (див. «Спільні ресурси»).
- **Спільні ресурси:** стеки пулу postgres. Задача 1 змінює хеш файлів стека: запущені стеки інших сесій мають стару мітку, і сторож на гілці їх відкине. Перевірка на гілці — лише на власному додатковому стеку (`SIMETRA_STACK=N pnpm db:pg:start`, після — `SIMETRA_STACK=N pnpm db:pg:stop --volumes`); чужі стеки не зупиняти. Після злиття PR-A стеки машини потребують перезбирання — рядок архітекторці в звіті.
- **Зовнішні дії — власник:** кожна публікація (лише `workflow_dispatch`, Р-978-4), видимість пакета GHCR (public). Зміна workflow публікації — рядок власнику до злиття (правило релізу). CI не публікує з гілки PR.
- **Push:** `pr-gate open --draft` з `Refs #978` після задачі 1, далі після кожної задачі. Land — архітекторка.

## Мета / Архітектура / Спека

**Мета.** Один пін сервера Postgres і `plpgsql_check` на все: тестовий стек монорепо, опублікований образ `ghcr.io/vsydorenko/simetra-postgres` і стек розробника шаблону. Споживач бере образ за дайджестом: dev споживача = CI Simetra = prod.

**Архітектура.** `docker/postgres/Dockerfile` — дві стадії. `profile`: базовий образ за дайджестом + `plpgsql_check` з піном через `apt-archive` (прийом наявного `docker/postgres-stack/Dockerfile`); у ній же один рядок тегу образу `<pg>-<n>`. `stack`: `FROM profile` + `pgTAP` + мітка хешу файлів стека; лише монорепо, без реєстру. Публікується тільки `profile`. Пін опублікованого образу — `docker/postgres-image.txt`, той самий механізм, що `docker/centrifugo-image.txt`. Шаблон бере образ із піна за дайджестом. Гейт: `image:` кожного сервісу `compose.yaml` шаблону = свій файл піна в `docker/`; тег піна = тег Dockerfile; версія `<pg>` = версія `FROM`.

**Спека.** Окремої спеки немає: обсяг і «Готово, коли» — issue #978. Механізми: `docs/architecture/release.md` (політика тегів образу), `docs/architecture/repository.md` (тека `docker/`), `.agents/skills/writing-tests/references/stacks-and-ci.md`. Спека профілю `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §10 — звірка в задачі 0.

## Глобальні обмеження

- **Звичайна строгість** для workflow публікації (`AGENTS.md`, принцип 8): образ Postgres з одним розширенням без секретів. Дії за SHA, лише `workflow_dispatch`; без тестів інваріантів і мутацій для workflow.
- **Стандарт, а не варіант**: один Dockerfile, один механізм піна образів (`docker/*-image.txt`), одна дія збірки стека в CI. Нова копія механізму — розвилка архітекторці.
- Піни версій пакетів і дайджест базового образу не змінюються (той самий сервер `17.12`, ті самі пакети).
- `legacy/` не чіпати. Без `console.*`. Повідомлення для споживача — форма «Messages for agents».

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-978-1 | **Два PR** (рішення архітекторки). PR-A — Dockerfile, стек, CI, workflow, політика. Злиття → власник: `workflow_dispatch`, пакет public. PR-B — пін, шаблон за дайджестом, документи шаблону | немає |
| Р-978-2 | **Стадії `profile`/`stack`** у `docker/postgres/Dockerfile`; `docker/postgres-stack/Dockerfile` видалено. Compose стека: `context: ../postgres`, `target: stack`. `ARG`/`LABEL` хешу файлів стека — у стадії `stack` після її останнього `RUN` (мітка стека не потрапляє в опублікований образ, кеш шару pgTAP не скидається). Хеш файлів стека (`scripts/db-stack.mjs` `stackFilesHash`, тип у `scripts/db-stack.d.mts`) покриває рівно `docker/postgres/**` і `docker/postgres-stack/**`, шляхи з префіксом каталогу; тестовий параметр — корінь з обома копіями. Ширше (весь `docker/`) не можна: файли пінів міняли б мітку всіх стеків. Відмову за міткою дає `db:pg:start` (`assertSameStack`) | спека профілю `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §10.1, §10.2 — рядки; `.agents/skills/writing-tests/references/stacks-and-ci.md`, `docs/architecture/repository.md` — рядок |
| Р-978-3 | **Тег образу `<pg>-<n>`** — один рядок `LABEL org.opencontainers.image.version` у стадії `profile`; `n` росте з кожною зміною стадії `profile` при тому самому `<pg>`. Workflow читає тег звідти й ставить також плаваючий `<pg>`. Опублікований `<pg>-<n>` вручну не перезаписується: новий вміст стадії `profile` → новий `n` | `docs/architecture/release.md` — політика тегів |
| Р-978-4 | **Workflow `.github/workflows/postgres-image.yml`**: тригер лише `workflow_dispatch` (злиття PR-A не публікує); права `contents: read`, `packages: write`; `actions/checkout`, `docker/setup-qemu-action`, `docker/setup-buildx-action`, `docker/login-action` (GHCR, `GITHUB_TOKEN`), `docker/build-push-action` — за 40-символьним SHA з коментарем версії; `context: docker/postgres`, `target: profile`, `platforms: linux/amd64,linux/arm64` (arm64 — QEMU у buildx), `provenance: true`, `push: true`, без кешу GHA; теги `ghcr.io/vsydorenko/simetra-postgres:<pg>-<n>` і `:<pg>` з рядка тегу стадії `profile` | `docs/architecture/release.md` |
| Р-978-5 | **Одна дія збірки стека** `.github/actions/postgres-stack`: її беруть job-и `db` і `host-template` у `ci.yml` замість власних копій кроків (`Refs #566`; частина #566 про `redact` стенда сигналів лишається) | `.agents/skills/writing-tests/references/stacks-and-ci.md` — рядок |
| Р-978-6 | **Шаблон бере образ за дайджестом:** `image:` у `compose.yaml` шаблону = вміст `docker/postgres-image.txt` (`<image>:<pg>-<n>@sha256:…`), як Centrifugo | немає |
| Р-978-7 | **Шаблон без збірки образу:** `docker/postgres/` шаблону видалено, `db-dev.mjs` без `--build` (і його тест), документи шаблону називають образ рекомендованим шляхом; вимога «мажор = мажор продакшну» переходить у `packages/create-simetra-app/template/docs/cluster-requirements.md` | немає |

## Інтерфейси

- **Дає:** образ `ghcr.io/vsydorenko/simetra-postgres:<pg>-<n>` і `:<pg>` (стадія `profile`); файл піна `docker/postgres-image.txt`; стадія `stack` для стеку монорепо.
- **Бере:** механізм піна `docker/centrifugo-image.txt` (`packages/simetra/test/db/stack-files.test.ts` «pins every third-party image»), `stackFilesHash`, `imageTagVersion` (`scripts/db-stack.mjs`), дію `.github/actions/postgres-stack`.

## Механізми блоку

| Концепт | Наявний механізм | Запит orient | Новий → задача |
| --- | --- | --- | --- |
| пін образу третьої сторони | `docker/centrifugo-image.txt` + тести «pins every third-party image» у `stack-files.test.ts` | `orient centrifugoImage` | — (поширення на Postgres і на `compose.yaml` шаблону — задачі 1, 5) |
| мітка свіжості образу стека | `stackFilesHash` / `simetra.stack-files-hash` | `orient stackFilesHash` | — (розширення каталогів — задача 1) |
| збірка образу стека в CI | дія `.github/actions/postgres-stack` | `orient postgres-stack` | — (зведення копій — задача 2) |
| публікація образу | — (npm-пакети публікує `publish-packages.yml`, інший реєстр і артефакт) | `orient publish-packages` | новий workflow образу → задача 3 |

## Перегляд обсягу 21.12 (chief-architect)

Блок — звичайна строгість, не повна строгість ланцюга постачання: образ Postgres з одним розширенням без секретів (`AGENTS.md`, принципи 2 і 8). Workflow публікації — простий (Р-978-4): без власних запитів до API реєстру, без перевірок вільного тегу, монотонності й HEAD, без окремої атестації й `gh attestation verify`, без нативного ARM-раннера; без статичного тесту workflow і без ADR. Тест рядка тегу в `stack-files.test.ts` лишається: workflow читає тег з нього.

## Задачі

### Задача 0 — Якорі й звірка спеки профілю

- **Файли:** план; `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §10.1, §10.2
- **Готово, коли:** `orient --plan` і `doc anchors` чисті; §10.1 (де лежить Dockerfile образу) і §10.2 (що хешує мітка) кажуть те саме, що Р-978-2
- **Після:** —
- **Перевірка:** `doc anchors && doc lint`

### Задача 1 — Один Dockerfile зі стадіями `profile`/`stack` (Р-978-2, Р-978-3)

- **Файли:** `docker/postgres/Dockerfile` (новий), `docker/postgres-stack/Dockerfile` (видалити), `docker/postgres-stack/compose.yaml`, `scripts/db-stack.mjs` (`stackFilesHash`), `scripts/db-stack.d.mts`, `packages/simetra/test/db/stack-files.test.ts` (читає `docker/postgres/Dockerfile`), `docs/architecture/repository.md`, `.agents/skills/writing-tests/references/stacks-and-ci.md`
- **Готово, коли:** `docker build --target stack` і `--target profile` збираються; тести `stack-files` зелені й перевіряють: `FROM` стадії `profile` — за дайджестом, `FROM profile` у `stack` дозволено, тег `simetra-pg/postgres:` у compose = версія `FROM`, хеш файлів стека змінюється від правки `docker/postgres/Dockerfile` (мутація «хеш без `docker/postgres`» → червоний), рядок тегу `<pg>-<n>` є й має версію `FROM`; `ARG`/`LABEL` хешу — у стадії `stack` після її останнього `RUN` (тест шукає їх у межах стадії `stack`, мутація «ARG у `profile`» → червоний). Стек N, запущений сесією для перевірки, піднімається з новою міткою, одна DB-перевірка на ньому зелена, стек зупинено
- **Після:** 0
- **Перевірка:** `run-tests unit --filter stack-files`; на власному стеку `SIMETRA_STACK=N run-tests db --filter <один файл simetra>`

### Задача 2 — Одна дія збірки стека в CI (Р-978-5)

- **Файли:** `.github/actions/postgres-stack/action.yml`, `.github/workflows/ci.yml` (job-и `db`, `host-template`)
- **Готово, коли:** дія будує `context: docker/postgres`, `target: stack`, тег з compose; у `ci.yml` немає власних кроків збірки образу стека (`grep 'build-push-action' ci.yml` — порожньо); job-и `db`, `packaging`, `host-template` зелені на CI
- **Після:** 1
- **Перевірка:** CI PR-A

### Задача 3 — Workflow публікації образу (Р-978-4)

- **Файли:** `.github/workflows/postgres-image.yml` (новий)
- **Готово, коли:** workflow за Р-978-4; `actionlint` чистий; рядок власнику в тілі PR-A: що публікується, хто й як запускає (`gh workflow run postgres-image.yml --ref main`), права, пакет public після першої публікації
- **Після:** 1
- **Перевірка:** `actionlint .github/workflows/postgres-image.yml`

**Відоме обмеження:** `ca-certificates` ставиться без піна (пін живе лише в trixie-security і зникає; пакет підписаний Debian).

### Задача 4 — Політика образу (Р-978-3)

- **Файли:** `docs/architecture/release.md` (кілька рядків: що публікується — стадія `profile`, `ghcr.io/vsydorenko/simetra-postgres`, теги `<pg>-<n>` і `<pg>`; запуск `gh workflow run postgres-image.yml --ref main`; `<pg>-<n>` не перезаписується вручну — новий вміст стадії `profile` → новий `n`; пакет public після першої публікації)
- **Готово, коли:** `doc anchors && doc lint` чисті
- **Після:** 3
- **Перевірка:** `doc anchors && doc lint`

### Задача 5 — Шаблон на опублікованому образі (Р-978-7; частина Б)

- **Файли:** `docker/postgres-image.txt` (новий, дайджест опублікованого тегу `<pg>-<n>`), `packages/create-simetra-app/template/docker/compose.yaml`, `template/docker/postgres/` (видалити), `template/scripts/db-dev.mjs` і `template/test/db-dev.test.ts` (без `--build`), `packages/create-simetra-app/template/docs/dev-stack.md`, `packages/create-simetra-app/template/docs/cluster-requirements.md`
- **Готово, коли:** `compose.yaml` шаблону має `image:` з піна (за дайджестом); власний Dockerfile шаблону видалено; копія шаблону в тимчасовій теці: `pnpm db:dev up`, `pnpm db:setup` (зокрема `simetra roles`) проходять на опублікованому образі — вивід у звіт (стек шаблону — окремий проєкт compose, не пул; після — `pnpm db:dev down --volumes`)
- **Після:** злиття PR-A, дайджест від власника
- **Перевірка:** `run-tests unit --filter db-dev`; ручний прогін копії (звіт)

### Задача 6 — Фінал

- **Файли:** —
- **Готово, коли:** фінальне рев'ю (test-honesty, architecture); CI зелений; звіт архітекторці для кожного PR
- **Після:** 4 (для PR-A), 5 (для PR-B)
- **Перевірка:** CI

## Задачі власника

- Після злиття PR-A: `gh workflow run postgres-image.yml --ref main`; зробити пакет `simetra-postgres` у GHCR публічним; передати дайджест тегу `<pg>-<n>`. Без цього частина Б не стартує. Кожна наступна зміна стадії `profile` — та сама дія власника.

## Підсумок аудиту

Вимоги аудитів ланцюга постачання зняті переглядом обсягу (розділ вище); відкритих blocker і major немає.
