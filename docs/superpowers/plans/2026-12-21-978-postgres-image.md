# План #978: образ Postgres профілю `postgres`

- **Статус:** чернетка на прийняття `chief-architect`. Рішення архітекторки 21.12: два PR (Р-978-1); стадії `profile`/`stack` в одному Dockerfile, файл піна, відмова перезаписати тег, гейт трьох рівностей (Р-978-2…4); зведення кроків стека CI — `Refs #566`.
- **Issue:** #978 (віха М2), #566 частково. Гілка `issue-978-postgres-image`, worktree `.worktrees/978-postgres-image` від `main` 7030ea789.
- **Частини:** А (PR-A, `Refs #978`, `Refs #566`) — задачі 0–4; Б (PR-B, `Closes #978`) — задачі 5–7, лише після першої публікації образу власником.
- **Якорі після:** частина Б — після злиття PR-A і запуску `workflow_dispatch` власником (дайджест образу).
- **Лише CI:** повні рівні `unit`, `db`, job-и `packaging`, `host-template`. Локально — цільові `run-tests unit --filter <файл>`; DB-рівень — лише на власному стеку (див. «Спільні ресурси»).
- **Спільні ресурси:** стеки пулу postgres. Задача 1 змінює хеш файлів стека: запущені стеки інших сесій мають стару мітку, і сторож на гілці їх відкине. Перевірка на гілці — лише на власному додатковому стеку (`SIMETRA_STACK=N pnpm db:pg:start`, після — `SIMETRA_STACK=N pnpm db:pg:stop --volumes`); чужі стеки не зупиняти. Після злиття PR-A стеки машини потребують перезбирання — рядок архітекторці в звіті.
- **Зовнішні дії — власник:** перший запуск публікації, видимість пакета GHCR (public). Зміна workflow публікації — рядок власнику до злиття (правило релізу). CI не публікує з гілки PR.
- **Push:** `pr-gate open --draft` з `Refs #978` після задачі 1, далі після кожної задачі. Land — архітекторка.

## Мета / Архітектура / Спека

**Мета.** Один пін сервера Postgres і `plpgsql_check` на все: тестовий стек монорепо, опублікований образ `ghcr.io/vsydorenko/simetra-postgres` і стек розробника шаблону. Споживач бере образ за дайджестом: dev споживача = CI Simetra = prod.

**Архітектура.** `docker/postgres/Dockerfile` — дві стадії. `profile`: базовий образ за дайджестом + `plpgsql_check` з піном через `apt-archive` (прийом наявного `docker/postgres-stack/Dockerfile`); у ній же один рядок тегу образу `<pg>-<n>`. `stack`: `FROM profile` + `pgTAP` + мітка хешу файлів стека; лише монорепо, без реєстру. Публікується тільки `profile`. Пін опублікованого образу — `docker/postgres-image.txt`, той самий механізм, що `docker/centrifugo-image.txt`. Шаблон бере образ із піна за дайджестом. Гейт: `image:` кожного сервісу `compose.yaml` шаблону = свій файл піна в `docker/`; тег піна = тег Dockerfile; версія `<pg>` = версія `FROM`.

**Спека.** Окремої спеки немає: обсяг і «Готово, коли» — issue #978. Механізми: `docs/architecture/release.md` (політика тегів образу), `docs/architecture/repository.md` (тека `docker/`), `.agents/skills/writing-tests/references/stacks-and-ci.md`. Спека профілю `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §10 — звірка в задачі 0.

## Глобальні обмеження

- **Повна строгість** для ланцюга постачання (workflow публікації): дії за SHA, мінімальні права на job, без тригера з PR, атестація походження. Кожен інваріант безпеки — тест, який названа мутація робить червоним.
- **Стандарт, а не варіант**: один Dockerfile, один механізм піна образів (`docker/*-image.txt`), одна дія збірки стека в CI. Нова копія механізму — розвилка архітекторці.
- Піни версій пакетів і дайджест базового образу не змінюються (той самий сервер `17.12`, ті самі пакети).
- `legacy/` не чіпати. Без `console.*`. Повідомлення для споживача — форма «Messages for agents».

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-978-1 | **Два PR** (рішення архітекторки). PR-A — Dockerfile, стек, CI, workflow, політика. Злиття → власник: `workflow_dispatch`, пакет public. PR-B — пін, шаблон, гейт, документи шаблону | немає |
| Р-978-2 | **Стадії `profile`/`stack`** у `docker/postgres/Dockerfile`; `docker/postgres-stack/Dockerfile` видалено. Compose стека: `context: ../postgres`, `target: stack`. Хеш файлів стека (`scripts/db-stack.mjs` `stackFilesHash`) охоплює `docker/postgres/**` разом із `docker/postgres-stack/**` — інакше правка піну розширення не змінить мітку, і сторож не побачить застарілого стека | `.agents/skills/writing-tests/references/stacks-and-ci.md`, `docs/architecture/repository.md` — рядок |
| Р-978-3 | **Тег образу `<pg>-<n>`** — один рядок у стадії `profile` (наприклад `LABEL org.opencontainers.image.version`); `n` росте з кожною зміною стадії `profile` при тому самому `<pg>`. Workflow читає тег звідти й відмовляє, якщо тег уже є в реєстрі (теги незмінні). Також ставить плаваючий тег `<pg>` | `docs/architecture/release.md` — політика тегів |
| Р-978-4 | **Workflow `publish-postgres-image.yml`** — окремий файл (`release-workflow.test.ts` тримає `publish-packages.yml` вузьким). Тригери: `push` у `main` зі зміною `docker/postgres/Dockerfile` і `workflow_dispatch`; без `pull_request`. Платформи `linux/amd64`, `linux/arm64` (обидва піни є в PGDG-архіві, базовий образ — multi-arch index). `target: profile`. Права лише на job публікації: `contents: read`, `packages: write`, `id-token: write`, `attestations: write`. Атестація походження — `actions/attest-build-provenance` за SHA. Дайджест — у підсумку job | `docs/architecture/release.md` |
| Р-978-5 | **Одна дія збірки стека** `.github/actions/postgres-stack`: її беруть job-и `db` і `host-template` у `ci.yml` замість власних копій кроків (`Refs #566`; частина #566 про `redact` стенда сигналів лишається) | `.agents/skills/writing-tests/references/stacks-and-ci.md` — рядок |
| Р-978-6 | **Гейт піна образів шаблону** — один тест на всі сервіси `compose.yaml` шаблону: `image:` = вміст свого `docker/<name>-image.txt` (Centrifugo теж: зараз його рядок не звіряє жоден тест). Плюс тег піна Postgres = тег Dockerfile, версія `<pg>` = версія `FROM` стадії `profile` | немає |
| Р-978-7 | **Шаблон без збірки образу:** `docker/postgres/` шаблону видалено, `db-dev.mjs` без `--build` (і його тест), документи шаблону називають образ рекомендованим шляхом; вимога «мажор = мажор продакшну» переходить у `packages/create-simetra-app/template/docs/cluster-requirements.md` | немає |
| Р-978-8 | **ADR** «Simetra публікує образ Postgres профілю» (рішення власника 21.12, причини з issue) — на затвердження архітекторці | новий ADR |

## Інтерфейси

- **Дає:** образ `ghcr.io/vsydorenko/simetra-postgres:<pg>-<n>` і `:<pg>` (стадія `profile`); файл піна `docker/postgres-image.txt`; стадія `stack` для стеку монорепо.
- **Бере:** механізм піна `docker/centrifugo-image.txt` (`packages/simetra/test/db/stack-files.test.ts` «pins every third-party image»), `stackFilesHash`, `imageTagVersion` (`scripts/db-stack.mjs`), дію `.github/actions/postgres-stack`.

## Механізми блоку

| Концепт | Наявний механізм | Запит orient | Новий → задача |
| --- | --- | --- | --- |
| пін образу третьої сторони | `docker/centrifugo-image.txt` + тести «pins every third-party image» у `stack-files.test.ts` | `orient centrifugoImage` | — (поширення на Postgres і на `compose.yaml` шаблону — задачі 1, 6) |
| мітка свіжості образу стека | `stackFilesHash` / `simetra.stack-files-hash` | `orient stackFilesHash` | — (розширення каталогів — задача 1) |
| збірка образу стека в CI | дія `.github/actions/postgres-stack` | `orient postgres-stack` | — (зведення копій — задача 2) |
| публікація артефакту з атестацією | npm Trusted Publishing у `publish-packages.yml` | `orient publish-packages` | новий workflow образу → задача 3 |

## Інваріанти безпеки

1. **Публікація лише з `main`.** Статичний тест workflow: тригери — лише `push` (гілка `main`, шлях Dockerfile) і `workflow_dispatch`, а job публікації має умову `github.ref == 'refs/heads/main'`. Мутація «додати `pull_request`» чи «прибрати умову ref» → червоний.
2. **Мінімальні права.** Верхній рівень — `contents: read`; права на запис лише в job публікації. Мутація «`packages: write` на верхньому рівні» → червоний.
3. **Дії за SHA.** Кожен `uses:` стороннього репо — 40-символьний SHA. Мутація «тег замість SHA» → червоний.
4. **Теги незмінні.** Крок перевірки наявного тегу стоїть до пушу й зупиняє job. Мутація «крок прибрано» → червоний.
5. **Походження.** Крок атестації з дайджестом пушу присутній. Мутація «крок прибрано» → червоний.

## Задачі

### Задача 0 — Якорі й звірка спеки профілю

- **Файли:** план; `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` (лише якщо §10 називає `docker/postgres-stack/Dockerfile`)
- **Готово, коли:** `orient --plan` і `doc anchors` чисті; спека профілю не суперечить Р-978-2 (поправка — рядок, якщо треба)
- **Після:** —
- **Перевірка:** `doc anchors && doc lint`

### Задача 1 — Один Dockerfile зі стадіями `profile`/`stack` (Р-978-2, Р-978-3)

- **Файли:** `docker/postgres/Dockerfile` (новий), `docker/postgres-stack/Dockerfile` (видалити), `docker/postgres-stack/compose.yaml`, `scripts/db-stack.mjs` (`stackFilesHash`, джерело `FROM` для `imageTagVersion`), `packages/simetra/test/db/stack-files.test.ts`, `docs/architecture/repository.md`, `.agents/skills/writing-tests/references/stacks-and-ci.md`
- **Готово, коли:** `docker build --target stack` і `--target profile` збираються; тести `stack-files` зелені й перевіряють: `FROM` стадії `profile` — за дайджестом, `FROM profile` у `stack` дозволено, тег `simetra-pg/postgres:` у compose = версія `FROM`, хеш файлів стека змінюється від правки `docker/postgres/Dockerfile` (мутація «хеш без `docker/postgres`» → червоний), рядок тегу `<pg>-<n>` є й має версію `FROM`. Стек N, запущений сесією для перевірки, піднімається з новою міткою, одна DB-перевірка на ньому зелена, стек зупинено
- **Після:** 0
- **Перевірка:** `run-tests unit --filter stack-files`; на власному стеку `SIMETRA_STACK=N run-tests db --filter <один файл simetra>`

### Задача 2 — Одна дія збірки стека в CI (Р-978-5)

- **Файли:** `.github/actions/postgres-stack/action.yml`, `.github/workflows/ci.yml` (job-и `db`, `host-template`)
- **Готово, коли:** дія будує `context: docker/postgres`, `target: stack`, тег з compose; у `ci.yml` немає власних кроків збірки образу стека (`grep 'build-push-action' ci.yml` — порожньо); job-и `db`, `packaging`, `host-template` зелені на CI
- **Після:** 1
- **Перевірка:** CI PR-A

### Задача 3 — Workflow публікації образу (Р-978-4, інваріанти 1–5)

- **Файли:** `.github/workflows/publish-postgres-image.yml` (новий), статичний тест workflow поруч із `packages/designer/test/release-workflow.test.ts`
- **Готово, коли:** інваріанти 1–5 мають тести, кожна названа мутація червона (`run-tests unit --mutate`); `actionlint` (якщо є на машині) чистий; рядок власнику в тілі PR-A: що публікується, коли, які права й де дайджест
- **Після:** 1
- **Перевірка:** `run-tests unit --filter <тест workflow>`

### Задача 4 — Політика й ADR (Р-978-3, Р-978-8)

- **Файли:** `docs/architecture/release.md` (розділ образу: теги, коли росте `n`, кроки оновлення: піни → тег → злиття → workflow → PR піна), новий ADR у `docs/adr/`
- **Готово, коли:** `doc anchors && doc lint` чисті; ADR — статус «proposed» до затвердження архітекторкою
- **Після:** 3
- **Перевірка:** `doc anchors && doc lint`

### Задача 5 — Шаблон на опублікованому образі (Р-978-7; частина Б)

- **Файли:** `docker/postgres-image.txt` (новий, дайджест з підсумку workflow), `packages/create-simetra-app/template/docker/compose.yaml`, `template/docker/postgres/` (видалити), `template/scripts/db-dev.mjs` і `template/test/db-dev.test.ts` (без `--build`), `packages/create-simetra-app/template/docs/dev-stack.md`, `packages/create-simetra-app/template/docs/cluster-requirements.md`
- **Готово, коли:** `compose.yaml` шаблону має `image:` з піна; копія шаблону в тимчасовій теці: `pnpm db:dev up`, `pnpm db:setup` (зокрема `simetra roles`) проходять на опублікованому образі — вивід у звіт (стек шаблону — окремий проєкт compose, не пул; після — `pnpm db:dev down --volumes`)
- **Після:** злиття PR-A, дайджест від власника
- **Перевірка:** `run-tests unit --filter db-dev`; ручний прогін копії (звіт)

### Задача 6 — Гейт піна образів шаблону (Р-978-6; частина Б)

- **Файли:** тест у `packages/simetra/test/db/stack-files.test.ts` (або поруч із ним, де вже тести піна)
- **Готово, коли:** тест читає всі `image:` `compose.yaml` шаблону й звіряє кожен із файлом піна в `docker/`; тег піна Postgres = тег Dockerfile; `<pg>` = версія `FROM`. Мутації «дайджест у шаблоні змінено», «тег Dockerfile піднято без піна», «рядок Centrifugo змінено» → червоні. Позитивний контроль: сервісів з `image:` > 0
- **Після:** 5
- **Перевірка:** `run-tests unit --filter stack-files`

### Задача 7 — Фінал

- **Файли:** —
- **Готово, коли:** фінальне рев'ю (Opus: безпека ланцюга постачання для PR-A; test-honesty, architecture); CI зелений; звіт архітекторці для кожного PR
- **Після:** 4 (для PR-A), 6 (для PR-B)
- **Перевірка:** CI

## Задачі власника

- Після злиття PR-A: запустити `workflow_dispatch` воркфлоу `publish-postgres-image.yml` з `main`; зробити пакет `simetra-postgres` у GHCR публічним; передати дайджест (він у підсумку job). Без цього частина Б не стартує.

## Підсумок аудиту

(після аудиту)
