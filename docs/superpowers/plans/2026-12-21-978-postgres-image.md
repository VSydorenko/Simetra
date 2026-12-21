# План #978: образ Postgres профілю `postgres`

- **Статус:** чернетка на прийняття `chief-architect`. Рішення архітекторки 21.12: два PR (Р-978-1); стадії `profile`/`stack` в одному Dockerfile, файл піна, відмова перезаписати тег, гейт трьох рівностей (Р-978-2…4); зведення кроків стека CI — `Refs #566`.
- **Issue:** #978 (віха М2), #566 частково. Гілка `issue-978-postgres-image`, worktree `.worktrees/978-postgres-image` від `main` 7030ea789.
- **Частини:** А (PR-A, `Refs #978`, `Refs #566`) — задачі 0–4; Б (PR-B, `Closes #978`) — задачі 5–7, лише після першої публікації образу власником.
- **Якорі після:** частина Б — після злиття PR-A і запуску `workflow_dispatch` власником (дайджест образу).
- **Лише CI:** повні рівні `unit`, `db`, job-и `packaging`, `host-template`. Локально — цільові `run-tests unit --filter <файл>`; DB-рівень — лише на власному стеку (див. «Спільні ресурси»).
- **Спільні ресурси:** стеки пулу postgres. Задача 1 змінює хеш файлів стека: запущені стеки інших сесій мають стару мітку, і сторож на гілці їх відкине. Перевірка на гілці — лише на власному додатковому стеку (`SIMETRA_STACK=N pnpm db:pg:start`, після — `SIMETRA_STACK=N pnpm db:pg:stop --volumes`); чужі стеки не зупиняти. Після злиття PR-A стеки машини потребують перезбирання — рядок архітекторці в звіті.
- **Зовнішні дії — власник:** кожна публікація (лише `workflow_dispatch`, Р-978-4), видимість пакета GHCR (public), перевірка атестації перед записом піна. Зміна workflow публікації — рядок власнику до злиття (правило релізу). CI не публікує з гілки PR.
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
| Р-978-2 | **Стадії `profile`/`stack`** у `docker/postgres/Dockerfile`; `docker/postgres-stack/Dockerfile` видалено. Compose стека: `context: ../postgres`, `target: stack`. `ARG`/`LABEL` хешу файлів стека — у стадії `stack` після її останнього `RUN` (мітка стека не потрапляє в опублікований образ, кеш шару pgTAP не скидається). Хеш файлів стека (`scripts/db-stack.mjs` `stackFilesHash`, тип у `scripts/db-stack.d.mts`) покриває рівно `docker/postgres/**` і `docker/postgres-stack/**`, шляхи з префіксом каталогу; тестовий параметр — корінь з обома копіями. Ширше (весь `docker/`) не можна: файли пінів міняли б мітку всіх стеків. Відмову за міткою дає `db:pg:start` (`assertSameStack`) | спека профілю `docs/superpowers/specs/2026-11-08-postgres-profile-design.md` §10.1, §10.2 — рядки; `.agents/skills/writing-tests/references/stacks-and-ci.md`, `docs/architecture/repository.md` — рядок |
| Р-978-3 | **Тег образу `<pg>-<n>`** — один рядок у стадії `profile` (наприклад `LABEL org.opencontainers.image.version`); `n` росте з кожною зміною стадії `profile` при тому самому `<pg>`. Workflow читає тег звідти й відмовляє, якщо тег уже є в реєстрі (теги незмінні): перевірка після логіну через registry API (`GET /v2/<name>/manifests/<tag>`): вільно лише при HTTP 404 з кодом `MANIFEST_UNKNOWN` (`imagetools inspect` і `docker manifest inspect` цього коду не передають), будь-яка інша відповідь — стоп. Після тегування дайджест кожного тегу звіряється з атестованим дайджестом index. Також ставить плаваючий тег `<pg>` | `docs/architecture/release.md` — політика тегів |
| Р-978-4 | **Workflow `publish-postgres-image.yml`** — окремий файл (`release-workflow.test.ts` тримає `publish-packages.yml` вузьким). Тригер — лише `workflow_dispatch` власника, job-и з умовою `github.ref == 'refs/heads/main'`; без `push` і `pull_request` (злиття PR-A не публікує; рішення архітекторки 21.12, відхилення від issue п. 2 — рядок у тілі PR-A і поправка тексту issue в задачі 4). `concurrency` з фіксованою групою, `cancel-in-progress: false`. Збірка `target: profile` без кешу GHA (`no-cache`, без `cache-from`/`cache-to`): кеш пишуть job-и CI після `pnpm install`. Платформи: `linux/amd64` на `ubuntu-latest`, `linux/arm64` на нативному `ubuntu-24.04-arm` — без QEMU; BuildKit buildx за дайджестом (`driver-opts: image=moby/buildkit:<v>@sha256:…`). Кожна платформа пушиться за дайджестом без тегу; job злиття збирає index за W7, атестує дайджест index (`actions/attest-build-provenance` за SHA, `push-to-registry: true`, `create-storage-record: false`) і лише потім ставить теги `<pg>-<n>` і `<pg>`. Права лише на job-и, що пишуть: `contents: read`, `packages: write`, `id-token: write`, `attestations: write`; верхній рівень — `contents: read`. Мітка `org.opencontainers.image.source` прив'язує пакет до репо. Дайджест і команда перевірки атестації — у підсумку job | `docs/architecture/release.md` |
| Р-978-5 | **Одна дія збірки стека** `.github/actions/postgres-stack`: її беруть job-и `db` і `host-template` у `ci.yml` замість власних копій кроків (`Refs #566`; частина #566 про `redact` стенда сигналів лишається) | `.agents/skills/writing-tests/references/stacks-and-ci.md` — рядок |
| Р-978-6 | **Гейт піна образів шаблону** — один тест на всі сервіси `compose.yaml` шаблону: `image:` = вміст свого `docker/<name>-image.txt` (Centrifugo теж: зараз його рядок не звіряє жоден тест). Тег Dockerfile і тег піна Postgres — у двох станах: «опубліковано» (рівні) або «очікує публікації» (тег Dockerfile новіший: той самий `<pg>` і більший `n`, або новіший `<pg>` з `n = 1`); пін новіший за Dockerfile — червоний. Версія `<pg>` тегу Dockerfile = версія `FROM` стадії `profile` (рішення архітекторки 21.12; шаблон завжди на опублікованому піні) | немає |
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

1. **Публікація лише з `main` і лише власником.** Статичний тест workflow: тригер — лише `workflow_dispatch`, кожен job має умову `github.ref == 'refs/heads/main'`. Мутація «додати `push`/`pull_request`» чи «прибрати умову ref» → червоний.
2. **Мінімальні права.** Верхній рівень — `contents: read`; права на запис лише в job публікації. Мутація «`packages: write` на верхньому рівні» → червоний.
3. **Дії й образи за незмінним посиланням.** Кожен `uses:` стороннього репо — 40-символьний SHA; образ BuildKit — за дайджестом; QEMU немає. Мутація «тег замість SHA», «BuildKit без дайджесту», «додано `setup-qemu-action`» → червоний.
4. **Теги незмінні.** Крок перевірки наявного тегу стоїть після логіну й до пушу index і тегів, вільний лише на явне «manifest unknown»; `concurrency` з фіксованою групою. Мутації «крок прибрано», «будь-який ненульовий код = тегу немає», «concurrency прибрано» → червоні.
6. **Без кешу в публікації.** Збірка публікації не читає й не пише кеш GHA. Мутація «додано `type=gha`» → червоний.
5. **Тег лише в атестованого образу.** Порядок: пуш за дайджестом → атестація дайджесту index → теги. Мутація «теги до атестації» чи «крок атестації прибрано» → червоний.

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

### Задача 3 — Workflow публікації образу (Р-978-4, інваріанти 1–5)

- **Файли:** `.github/workflows/publish-postgres-image.yml` (новий), статичний тест workflow поруч із `packages/designer/test/release-workflow.test.ts`
- **Готово, коли:** інваріанти 1–6 і вимоги W1–W8 мають тести, кожна названа мутація червона (`run-tests unit --mutate`); `actionlint` (якщо є на машині) чистий; рядок власнику в тілі PR-A: що публікується, хто й коли запускає, які права, де дайджест і команда перевірки атестації
- **Після:** 1
- **Перевірка:** `run-tests unit --filter <тест workflow>`

**Вимоги до workflow (задача 3; після аудиту Codex).** Кожна — зі статичним тестом і названою мутацією (`run-tests unit --mutate`).

- W1. Ініціатор: job-и запускаються лише за умови `github.ref == 'refs/heads/main'` і `github.triggering_actor == github.repository_owner` (повтори теж). Мутація «умову ініціатора прибрано» → червоний.
- W2. Права окремо на job: платформні збірки — `contents: read`, `packages: write`; job злиття — ще `id-token: write`, `attestations: write`. Тест звіряє точний набір прав кожного job. Мутація «OIDC у платформному job» → червоний.
- W3. Джерело збірки: checkout `github.sha`; `context: docker/postgres`, `file: docker/postgres/Dockerfile`, `target: profile` — сталі; тег читається з того самого коміту. Мутації «`target: stack`», «інший `file`», «checkout іншого ref» → червоні.
- W4. Клієнт buildx — закріплена версія (`version:` дії setup-buildx), образ BuildKit — за дайджестом. Межа довіри — hosted runner GitHub (рядок у `docs/architecture/release.md`).
- W5. Свіжість і монотонність: перед публікацією `github.sha` = поточний HEAD `main` (як gate у `publish-packages.yml`), і в реєстрі немає тегу з тим самим `<pg>` і більшим `n`; інакше — стоп. Мутація «перевірку HEAD прибрано» → червоний.
- W6. Платформні збірки — `provenance: false`, `sbom: false` (походження дає `attest-build-provenance` на index; інакше push повертає index з маніфестом атестації замість маніфесту платформи). Мутація «provenance увімкнено» → червоний. Дайджести маніфестів платформ — лише виходи job-ів цього запуску; job злиття вимагає рівно два (amd64, arm64) і після створення index звіряє його дескриптори саме з ними, без зайвих маніфестів.
- W7. Index створюється один раз і пушиться лише за дайджестом (`imagetools create --dry-run` дає маніфест, `oras manifest push <repo>@sha256:…` чи `crane` пушить його; тимчасовий тег заборонено — GHCR не знімає тег без видалення маніфесту); його дайджест із відповіді реєстру — `subject-digest` атестації; `<pg>-<n>` і `<pg>` ставляться посиланням на цей дайджест; після тегування дайджест кожного тегу = атестований. Мутація «теги з іншого посилання / повторне створення index» → червоний.
- W8. Атестація обов'язкова: на кроках атестації й тегування немає `continue-on-error`, `if: always()`, `if: failure()`; тегування залежить від успіху атестації. Мутації «`continue-on-error: true` на атестації», «`if: always()` на тегуванні» → червоні.
- W9. Перевірка перед піном (власник, задача 5): `gh attestation verify` з `--signer-workflow`, `--source-ref refs/heads/main` і `--source-digest <коміт релізу>`, плюс дайджест версійного тегу в GHCR = дайджест піна.

**Відомі обмеження (рядки в `docs/architecture/release.md`):** `ca-certificates` ставиться без піна (свідомо: пін живе лише в trixie-security і зникає; пакет підписаний Debian, тег незмінний); GHCR не має атомарної заборони перезапису — захист тримають єдиний видавець (W1), concurrency і перевірка тегу; якщо `<pg>-<n>` записано, а `<pg>` — ні, власник довиправляє `<pg>` за атестованим дайджестом вручну (команда в `docs/architecture/release.md`).

### Задача 4 — Політика й ADR (Р-978-3, Р-978-8)

- **Файли:** `docs/architecture/release.md` (розділ образу: теги, коли росте `n`, кроки оновлення: піни й тег → злиття (гейт у стані «очікує публікації») → `workflow_dispatch` власника → `gh attestation verify` → PR піна; та сама команда перевірки — для споживача), новий ADR у `docs/adr/`
- **Готово, коли:** `doc anchors && doc lint` чисті; ADR — статус «proposed» до затвердження архітекторкою
- **Після:** 3
- **Перевірка:** `doc anchors && doc lint`

### Задача 5 — Шаблон на опублікованому образі (Р-978-7; частина Б)

- **Файли:** `docker/postgres-image.txt` (новий, дайджест з підсумку workflow), `packages/create-simetra-app/template/docker/compose.yaml`, `template/docker/postgres/` (видалити), `template/scripts/db-dev.mjs` і `template/test/db-dev.test.ts` (без `--build`), `packages/create-simetra-app/template/docs/dev-stack.md`, `packages/create-simetra-app/template/docs/cluster-requirements.md`
- **Готово, коли:** `gh attestation verify oci://ghcr.io/vsydorenko/simetra-postgres@<digest> --repo VSydorenko/Simetra --signer-workflow VSydorenko/Simetra/.github/workflows/publish-postgres-image.yml --source-ref refs/heads/main` зелений (вивід у звіт) до запису піна; `compose.yaml` шаблону має `image:` з піна; копія шаблону в тимчасовій теці: `pnpm db:dev up`, `pnpm db:setup` (зокрема `simetra roles`) проходять на опублікованому образі — вивід у звіт (стек шаблону — окремий проєкт compose, не пул; після — `pnpm db:dev down --volumes`)
- **Після:** злиття PR-A, дайджест від власника
- **Перевірка:** `run-tests unit --filter db-dev`; ручний прогін копії (звіт)

### Задача 6 — Гейт піна образів шаблону (Р-978-6; частина Б)

- **Файли:** тест у `packages/simetra/test/db/stack-files.test.ts` (або поруч із ним, де вже тести піна)
- **Готово, коли:** тест читає всі `image:` `compose.yaml` шаблону й звіряє кожен із файлом піна в `docker/`; тег піна Postgres = тег Dockerfile; `<pg>` = версія `FROM`. Мутації «дайджест у шаблоні змінено», «пін новіший за Dockerfile», «рядок Centrifugo змінено» → червоні; контроль: тег Dockerfile на `n+1` при старому піні — зелений («очікує публікації»). Окремий тест: у стані «очікує публікації» `image:` шаблону дорівнює піну, а не тегу Dockerfile; мутація «шаблон посилається на тег Dockerfile» → червоний. Позитивний контроль: сервісів з `image:` > 0
- **Після:** 5
- **Перевірка:** `run-tests unit --filter stack-files`

### Задача 7 — Фінал

- **Файли:** —
- **Готово, коли:** фінальне рев'ю (Opus: безпека ланцюга постачання для PR-A; test-honesty, architecture); CI зелений; звіт архітекторці для кожного PR
- **Після:** 4 (для PR-A), 6 (для PR-B)
- **Перевірка:** CI

## Задачі власника

- Після злиття PR-A: запустити `workflow_dispatch` воркфлоу `publish-postgres-image.yml` з `main`; зробити пакет `simetra-postgres` у GHCR публічним; передати дайджест (він у підсумку job разом із командою перевірки атестації). Без цього частина Б не стартує. Кожна наступна зміна стадії `profile` — та сама дія власника.

## Підсумок аудиту

Раунд 1 (Opus): «план проти коду» — 2 major на виконуваність (тригер `push` публікував би на злитті PR-A; гейт рівності блокував оновлення) → рішення архітекторки Р3/Р4: лише `workflow_dispatch`, гейт у двох станах; 4 minor виправлено. «Безпека ланцюга постачання» — 4 security major (гонка перевірки тегу, отруєння кешу GHA, плаваючі QEMU/BuildKit, тег до атестації) → виправлено. Раунд 2 (Opus, diff) — 0 security major, 1 minor (перевірка тегу через registry API) → виправлено. Codex (тригер: security major) — 12 знахідок (1 blocker, 11 major), перевірено кожну: 9 → вимоги W1–W9, 3 → відомі обмеження з причинами (`ca-certificates` без піна, немає атомарної незмінності тегів GHCR, ручне відновлення плаваючого тегу). Вузький раунд (Opus, diff W1–W9) — 2 major на виконуваність (атестації BuildKit у платформних маніфестах; тимчасовий тег GHCR не знімається) → виправлено в W6, W7. Стан: 0 blocker, 0 security major відкритих. Не перевірено читанням документації: поведінку `github.triggering_actor` на повторах і прапорець `--source-digest` поточного `gh` — виконавець звіряє їх у задачі 3 (`gh attestation verify --help`, документація GitHub) і звітує розбіжність архітекторці.
