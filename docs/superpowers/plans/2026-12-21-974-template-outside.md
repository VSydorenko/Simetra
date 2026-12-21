# План #974: шаблон поза монорепо — тести, сторож стеку, dev

- **Статус:** чернетка на прийняття `chief-architect`. Рішення архітекторки 21.12: коментарі 5 і 6 issue входять у блок; зв'язка `globalSetup` локальна в шаблоні (Р-974-2); `prepareRunTemplate` створює всі `POSTGRES_AUTH_SCHEMAS` (Р-974-4); два оракули переїжджають у пакети монорепо (Р-974-5).
- **Issue:** #974 (віха М2, закінчує ціль спеки #501). Гілка `issue-974-template-outside`, worktree `.worktrees/974-template-outside` від `main` 0e2085fb1.
- **Якорі після:** немає.
- **Паралельно:** `template/eslint.config.js` змінюють інші лінії. Хто зливається другим — `git merge origin/main`. VISUAL #839 чекає на цей блок: архітекторці — рядок, коли PR ready.
- **Лише CI:** повні рівні `unit`, `db`, job `packaging` і `host-template`. Локально — цільові `run-tests unit --filter <файл>` і `run-tests db --filter <файл>`; `test:packaging` — один локальний прогін наприкінці (задача 9).
- **Спільні ресурси:** стеки пулу postgres. DB-тести беруть стек лише через сторож монорепо. Тест не змінює ролей стека (writing-tests §2). Об'єкти стека створює лише вхід `@simetrajs/designer/testing` (бази `simetra_template_<tag>_…`, `simetra_run_<tag>_…`) і тегована роль задачі 4.
- **Push:** `pr-gate open --draft` з `Closes #974` після задачі 1, далі після кожної задачі. Land — архітекторка.

## Мета / Архітектура / Спека

**Мета.** Копія `packages/create-simetra-app/template/` поза монорепо, встановлена з tarball-ів, проходить `typecheck`, `lint`, `test` і `test:db` без правок. `pnpm dev` і `pnpm dev-user` читають `.env.dev`. Гейт `test:packaging` тримає це надалі, а правило лінту не дає знову імпортувати код за межами шаблону.

**Архітектура.** Тести шаблону беруть базу лише з публічного входу `@simetrajs/designer/testing`. Перевірки локальності й ознаки бази розробника лишаються в пакеті (`prepareRunTemplate`, `createRunDatabase`). Зв'язка `globalSetup` — код застосунку в шаблоні (`template/test/global-setup.ts`). Вона читає контракт середовища стеку розробника (`.env.dev`, який пише `db:dev up`), готує шаблон прогону й передає його назву воркерам. У монорепо батьківський пакет `create-simetra-app` запускає ті самі тести під сторожем пулу. Міст подає той самий контракт середовища зі стека пулу. Правила стеків (`.agents/skills/writing-tests/references/stacks-and-ci.md`) не змінюються. Так уже працює `testing-entry.pack.test.ts`: сторож пулу в батьківському процесі, контракт — у середовищі дочірнього.

**Спека.** [Тестовий вхід](../specs/2026-11-30-consumer-testing-design.md) §2 (`prepareRunTemplate` — поправка задачі 0), §3, §4 п. 2, §5. [Огляд споживача поза монорепо](../specs/2026-11-30-consumer-outside-monorepo-design.md) §3 (блок Т1). Механізми: `docs/architecture/host-template.md` «Лінт споживача», `docs/architecture/release.md`, `.agents/skills/writing-tests/references/stacks-and-ci.md` (лише опис job-ів CI, правила не змінюються).

## Глобальні обмеження

- **Нормальна строгість**, крім двох місць повної: перевірка бази розробника (задача 4, переміщений оракул ролі) і прибирання баз прогону (жоден тест не видаляє базу, якої його прогін не створював).
- Нових експортів `@simetrajs/designer/testing` немає. Потреба в ньому — розвилка архітекторці (бриф).
- Оракули не послаблюються. Тест, що переїжджає, зберігає кожен кейс. Набір імен тестів до і після звіряється (рядок у звіті задачі).
- Кожне нове повідомлення для споживача (відмова зв'язки, лінт, `runSimetra`) має форму «Messages for agents»: що не так, правило, точне виправлення, сталий код.
- Без `console.*` поза скриптами CLI шаблону (там вивід — це інтерфейс).
- `legacy/` не чіпати. Нової залежності в шаблоні немає: правило лінту — локальний плагін у самому `eslint.config.js` (сценарій `testing-entry.pack.test.ts` копіює цей файл у споживача лише з `eslint` і `typescript-eslint`).

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-974-1 | **Правило форми «імпорт не виходить за межі шаблону».** Локальний плагін у `template/eslint.config.js`, правило `template/no-outside-import`. Воно резолвить відносний специфікатор від теки файлу й відмовляє, коли шлях виходить за теку конфіга (`import.meta.dirname`). Охоплює `import`, `export … from`, `import()` з літералом, `import x = require()`. Регекс специфікатора цього не виразить: `../../app` законний у `src/routes/clients/`. Правило окреме, тож пізніші блоки `no-restricted-imports` його не перекривають. Межа гарантії: рядкові шляхи не є імпортом (`globalSetup`, `readFileSync`), їх ловить гейт копії (Р-974-6). Код повідомлення — `template.outside-import` | `docs/architecture/host-template.md` «Лінт споживача» — рядок правила |
| Р-974-2 | **Зв'язка `globalSetup` — у шаблоні** (рішення архітекторки 21.12). `template/test/global-setup.ts` читає `SIMETRA_SUPERUSER_DATABASE_URL`. `adminUrl` — той самий сервер, база `postgres`: ознаку там ставить `db-dev.mjs up`, а URL у `.env.dev` веде на `app`. Паролі ролей `prepareRunTemplate` бере сам із `SIMETRA_*_DEV_PASSWORD`. Тег береться з необов'язкової `SIMETRA_TEST_TAG`. Назва шаблону йде воркерам через `provide`/`inject` vitest; teardown кличе `drop()`. Без змінної — відмова з назвою змінної й виправленням (`pnpm db:dev up && pnpm db:setup`), код `template.test-env-missing`, а не падіння. Замка немає: кожен прогін має власні бази | немає (рішення архітекторки — у тілі PR) |
| Р-974-3 | **Монорепо — батьківський проєкт.** `packages/create-simetra-app/vitest.config.ts` отримує проєкт `db`: `root` — `template`, ті самі файли `*.db.test.ts`, `globalSetup` — [сторож пулу `stack-guard.postgres.ts`, міст, `template/test/global-setup.ts`]. Міст (новий файл пакета `create-simetra-app` поза `template/`, лише монорепо) пише в env URL суперкористувача стека пулу, паролі з `loginSecrets()` і `SIMETRA_TEST_TAG = runTag()`. Teardown іде у зворотному порядку: бази шаблону зникають до звірки стека сторожем. Скрипт `test` пакета стає `vitest run --project unit` (інакше `turbo test` у job `Checks` без стека запустить `db`). Профіль kit: `levels.db.packages` = `simetra`, `designer`, `e2e` (ключ `e2e` = `packages/create-simetra-app`), без `template`. `run-tests` бере найглибший пакет шляху (`packageOf`), тож DB-перевірки файлів шаблону пишуться з `--package e2e`. Крок CI «Template database tests» веде на `test:db` пакета. Власний проєкт `db` шаблону лишається для споживача; монорепо його не запускає | `.agents/skills/writing-tests/references/stacks-and-ci.md` — рядок про job `host-template`, якщо змінюється команда |
| Р-974-4 | **`prepareRunTemplate` створює всі `POSTGRES_AUTH_SCHEMAS`** (рішення архітекторки 21.12) з власником — роллю auth, як `roles`. Перелік один, без другої копії. Міграцію Better Auth робить фабрика. Таблиці `agent_oauth` — код шаблону: `migrateAgentOauth` від ролі auth на кожну базу прогону | тестовий вхід §2 — поправка в задачі 0 |
| Р-974-5 | **Розбір тестів** — таблиця нижче. Тест поведінки коду шаблону лишається в шаблоні на вході. Оракул платформи переїжджає в пакет (рішення архітекторки 21.12) | немає |
| Р-974-6 | **Гейт копії в `test:packaging`.** Новий файл у `packages/designer/test/packaging/`. Копія `template/` у `os.tmpdir()` без `node_modules` і виходу збірки. Єдина трансформація — та сама, що в `tarball-build.build.test.ts`: `simetra` і `@simetrajs/designer` → `file:<tarball>`, `pnpm-workspace.yaml` репо без списку пакетів і з override `simetra`. Ця трансформація переїжджає в один помічник `support.ts`, який беруть обидва тести, — без другої копії. Далі в копії: `pnpm install`, `typecheck`, `lint`, `test`, `test:db`. `test:db` іде під сторожем пулу в процесі гейту, а контракт середовища — як у Р-974-3. Копія не бере `.env*` робочого дерева (спільний помічник їх виключає; контроль — у копії немає `.env.dev`). Контролі: справжній шлях копії поза `REPO`; у JSON-звіті vitest кожного проєкту passed == total > 0 і skipped == 0; число файлів кожного проєкту дорівнює числу файлів джерельного шаблону за незалежним глобом (`test/**/*.test.ts` і `src/**/*.test.ts` без `*.db.test.ts`; `**/*.db.test.ts`), а не за `include` копії | `docs/architecture/release.md`, `.agents/skills/writing-tests/references/stacks-and-ci.md` — рядок про склад гейту |
| Р-974-7 | **Скрипти з `.env.dev`.** `dev`: `node --env-file-if-exists=.env.dev node_modules/vite/bin/vite.js dev`. `dev-user` і `test:db` шаблону — так само через `--env-file-if-exists=.env.dev`, як `db:setup`. `seed` має ту саму форму, але бриф його не називає: рядок у звіті, не зміна | README шаблону — рядок про `dev` |
| Р-974-8 | **`runSimetra` читає потоком** (коментар 5 issue, вимоги архітекторки). `spawn` замість `spawnSync`, вивід накопичується без межі буфера, функція асинхронна, виклики оновлюються. Збій кроку називає команду, код виходу (чи сигнал) і хвіст stderr, у формі «Messages for agents». `maxBuffer` не підіймається | немає |
| Р-974-9 | **Тести агентського входу не залежать від метаданих шаблону** (коментар 6 issue). `agent-entry-wiring.test.ts`, `agent-entry.test.ts` і `agent-entry.db.test.ts` виводять `scopeKinds` явно в обидва боки: каталог з `scopeKinds: false` і окремий кейс `true`. Очікування — з того самого значення, а не стала «областей немає» | немає |

**Таблиця розбору тестів** (`template/test/`; перевірено розбором Opus 21.12 і звіркою автора):

| Файл | Що тестує | Куди | Причина |
| --- | --- | --- | --- |
| `agent-oauth-helpers.ts` (стенд) | збирає сервер авторизації агентів шаблону на Postgres | шаблон на вході: база — `createRunDatabase`, таблиці — `migrateAgentOauth(urls.auth)` двічі (ідемпотентність лишається) | код під тестом — `template/src/server/agent-oauth/*`, DDL — `template/scripts/db-setup-steps.mjs` `AGENT_OAUTH_DDL`; власні ролі стенд створював лише заради бази |
| `agent-entry.db.test.ts`, `agent-oauth-cimd.db.test.ts`, `agent-oauth-flows.db.test.ts`, `agent-oauth-interaction.db.test.ts`, `agent-oauth-sweep.db.test.ts` | вхід MCP, CIMD/PKCE/`safeFetch`, ротація й відкликання, згода, `sweepExpired` | шаблон на вході (через стенд) | код шаблону; дубліката в платформі немає (`simetra/src/shell/mcp/__tests__/entry.test.ts` тестує адаптер із заглушеним портом). Запит `pg_stat_activity` у sweep — пулом auth чи адмін-DSN до бази прогону |
| `auth-options.test.ts` | форма схеми `authSchemaOptions` = `authOptions` | шаблон без помічника; звірка з `testAuthOptions` пакета `simetra` → unit `create-simetra-app` | звірка між пакетами має сенс лише в монорепо |
| `dev-user.db.test.ts` | `createDevUser`: відмова поза базою розробника, створення й оновлення | шаблон на вході; кейс ознаки рівня ролі (`ALTER ROLE … SET simetra.environment`) → designer `development.db.test.ts` з тегованою роллю | кейс змінює спільну роль стека; його оракул — `DEVELOPMENT_DATABASE_SQL` (`setrole = 0`) платформи. Кейси підробки `options`, не-loopback і подвійного `host` лишаються в шаблоні: вони доводять, що скрипт перевіряє той самий рядок, яким відкриває пул |
| `seed.db.test.ts` | `seed.mjs` відмовляє без ознаки до першого запису; з ознакою пише | шаблон на вході: `createRunDatabase`, ознака знімається через адмін-DSN для кейсу відмови | ім'я й прибирання бази — від входу, а не `testDatabaseName` монорепо |
| `self-sign-up.db.test.ts` | самореєстрація, провізія, права `everyUser` | шаблон на вході: `prepareRunTemplate`/`createRunDatabase`, `createTestRuntime` | `prepareDatabase` з `create-simetra-app/scripts/lib` робить те саме, що вхід |
| `sign-in-code.db.test.ts` | слот надсилання коду, advisory lock, ліміти | шаблон на вході | код шаблону (`src/server/sign-in-code-slot.ts`) |
| `vitest.config.ts` (`globalSetup`) | — | `./test/global-setup.ts` (Р-974-2) | шлях монорепо |

Адмін-DSN до бази прогону (наглядач, зняття ознаки) — локальний помічник у `template/test/`, без нового експорту.

## Інтерфейси

- **Дає:** правило `template/no-outside-import` (код `template.outside-import`); відмова зв'язки `template.test-env-missing`; контракт середовища тестів шаблону — `SIMETRA_SUPERUSER_DATABASE_URL`, `SIMETRA_*_DEV_PASSWORD`, необов'язкова `SIMETRA_TEST_TAG`; скрипт `dev`; асинхронний `runSimetra` з причиною збою; проєкт `db` пакета `create-simetra-app`; файл гейту копії в `test:packaging`.
- **Бере:** `prepareRunTemplate`, `createRunDatabase`, `createTestUser`, `createTestSession`, `createTestRuntime`, `createTestMailbox` (`packages/designer/src/testing`); `POSTGRES_AUTH_SCHEMAS` (`simetra/schema`); `setupFor`, `runTag` (`packages/simetra/test/db`); `loginSecrets`, `stackUrl` (`scripts/db-stack.mjs`); `packWorkspace` (`packages/designer/test/packaging/support.ts`).

## Механізми блоку

| Концепт | Наявний механізм | Запит orient | Новий → задача |
| --- | --- | --- | --- |
| база прогону для тестів застосунку | `prepareRunTemplate` / `createRunDatabase` | `orient prepareRunTemplate` | — |
| перевірка бази розробника | `assertDevelopmentDatabase` + `assertLocalHost` | `orient assertDevelopmentDatabase` | — |
| стек і замок DB-прогону в монорепо | сторож `setupFor` | `orient setupFor` | — (міст env — задача 3) |
| копія шаблону з tarball-ів | `installTemplate` у `e2e/tarball-build.build.test.ts` + `installConsumer` | `orient installConsumer` | спільний помічник → задача 8 (друга копія заборонена) |
| запуск CLI `simetra` зі скриптів шаблону | `runSimetra` | `orient runSimetra` | — (зміна форми, задача 6) |
| правило імпорту шаблону | `template/eslint.config.js` + `test/lint-rules.test.ts` | `orient importRestrictions` | нове правило → задача 1 |

## Інваріанти безпеки й цілісності

1. **Запис лише в базу розробника.** Тести шаблону пишуть лише в бази, які створив вхід після перевірки ознаки. Доказ — наявні негативні тести входу (сценарій `testing-entry.pack.test.ts`). Блок їх не змінює. Мутація «зв'язка передає `adminUrl` бази без ознаки» — `prepareRunTemplate` відмовляє `testing.not-development`, кейс зв'язки червоний.
2. **Перевірка ігнорує ознаку рівня ролі.** Переміщений кейс designer: тегована роль із `simetra.environment = 'development'` на рівні ролі (для бази і для всіх баз), база без ознаки → відмова. Мутація «запит ознаки без `setrole = 0`» — кейс червоний.
3. **Прибирання — лише своїх баз.** Teardown видаляє лише бази, які повернув вхід цього прогону (`drop()`), ніколи за шаблоном імені. Сторож пулу в монорепо звіряє стек після прогону — це доказ.
4. **Імпорт за межі шаблону.** Негативний тест правила в `test/lint-rules.test.ts`: віртуальні файли на різній глибині, статичний, `export from`, динамічний імпорт і `import = require`; контроль — законний `../../app` у `src/routes/clients/`. Мутація «правило прибрано з конфіга» — тест червоний.
5. **Гейт без хибного зеленого.** Мутація «у копії додано імпорт `../../simetra/...`» — `typecheck` копії червоний. Мутація «`include` проєкту `db` копії звужено до одного файлу» — контроль числа файлів червоний.

## Задачі

### Задача 0 — Якорі й поправка спеки

- **Файли:** план; `docs/superpowers/specs/2026-11-30-consumer-testing-design.md` §2
- **Готово, коли:** `orient --plan` і `doc anchors` чисті; §2 `prepareRunTemplate` каже «схеми ролі auth — `POSTGRES_AUTH_SCHEMAS`, як `roles`»
- **Після:** —
- **Перевірка:** `doc anchors && doc lint`

### Задача 1 — Правило `template/no-outside-import` (Р-974-1)

- **Файли:** `template/eslint.config.js`, `template/test/lint-rules.test.ts`, `docs/architecture/host-template.md` «Лінт споживача»
- **Готово, коли:** інваріант 4 зелений; мутація з нього червона; `pnpm --filter create-simetra-app-template lint` показує наявні порушення лише в шести файлах `test/` (`agent-oauth-helpers.ts`, `auth-options.test.ts`, `dev-user.db.test.ts`, `seed.db.test.ts`, `self-sign-up.db.test.ts`, `sign-in-code.db.test.ts`; очікувано до задачі 4). Тому правило вмикається з тимчасовим `ignores` рівно на ці файли, кожен з причиною, і задача 4 його знімає
- **Після:** 0
- **Перевірка:** `run-tests unit --filter lint-rules`

### Задача 2 — `prepareRunTemplate` — усі схеми auth (Р-974-4)

- **Файли:** `packages/designer/src/testing/run-database.ts`, його DB-тест
- **Готово, коли:** DB-тест входу: база прогону має кожну схему з `POSTGRES_AUTH_SCHEMAS` з власником — роллю auth; роль auth створює таблицю в `agent_oauth`. Мутація «лише `better_auth`» — червоний
- **Після:** 0
- **Перевірка:** `run-tests db --filter run-database`

### Задача 3 — Зв'язка й батьківський проєкт (Р-974-2, Р-974-3)

- **Файли:** `template/test/global-setup.ts`, `template/vitest.config.ts`, `packages/create-simetra-app/vitest.config.ts`, міст, `package.json` пакета (`test:db`), `.agents/kit.profile.json` (рівень `db`), `.github/workflows/ci.yml` (крок «Template database tests»)
- **Готово, коли:** `run-tests db --package e2e --filter self-sign-up` іде через батьківський проєкт під сторожем пулу, у звіті — число зібраних файлів = числу `*.db.test.ts` шаблону; `pnpm --filter create-simetra-app test` без стека зелений; unit-тест зв'язки: без `SIMETRA_SUPERUSER_DATABASE_URL` — відмова `template.test-env-missing` з назвою змінної; контроль — з адресою не-loopback відмова `testing.not-local`.
- **Після:** 2
- **Перевірка:** `run-tests unit --filter global-setup`; `run-tests db --package e2e --filter self-sign-up`

### Задача 4 — Перенесення тестів на вхід (Р-974-5, таблиця)

- **Файли:** файли таблиці; `packages/designer/src/__tests__/development.db.test.ts`; unit `create-simetra-app` у `scripts/**` (звірка `testAuthOptions`; `include` проєкту `unit` — лише `scripts/**/*.test.ts`)
- **Готово, коли:** у `template/` немає жодного імпорту за межі шаблону; тимчасовий `ignores` задачі 1 знято; набори імен тестів до/після однакові (звіт); тегована роль — з даних T0 (`PROVIDER_LOGIN_ROLES`), не літерал
- **Після:** 1, 3
- **Перевірка:** `run-tests db --package e2e --filter <файл>` для кожного файлу шаблону; `run-tests db --filter development` (designer); `run-tests unit --filter auth-options`

### Задача 5 — Скрипти `.env.dev` (Р-974-7)

- **Файли:** `template/package.json`, README шаблону
- **Готово, коли:** unit-тест: команда `dev-user` з `package.json` у тимчасовій теці з `.env.dev` (`SIMETRA_AUTH_DATABASE_URL` на не-loopback) дає `testing.not-local`, без файлу — «not set»; той самий тест для `dev`: команда несе `--env-file-if-exists=.env.dev` і веде на `vite.js` пакета, що існує
- **Після:** —
- **Перевірка:** `run-tests unit --filter <файл тесту>`

### Задача 6 — `runSimetra` потоком (Р-974-8, коментар 5)

- **Файли:** `template/scripts/db-setup-steps.mjs`, `db-setup.mjs`, `dev-user.mjs`, `seed.mjs`, `create-simetra-app/scripts/lib/seed.mts` (виклики; кожен — з `await`: `dev-check` у `dev-user.mjs` стоїть до відкриття пулу)
- **Готово, коли:** unit-тест: дочірній процес, що друкує ≥ 2 MiB stdout (типовий `maxBuffer` — 1 MiB) і виходить з 0, повертає весь вивід; процес з кодом ≠ 0 дає помилку з командою, кодом і хвостом stderr. Мутація «повернути `spawnSync` без `maxBuffer`» — перший кейс червоний (`run-tests --mutate`)
- **Після:** —
- **Перевірка:** `run-tests unit --filter db-setup-steps`

### Задача 7 — `scopeKinds` явно (Р-974-9, коментар 6)

- **Файли:** `template/test/agent-entry-wiring.test.ts`, `agent-entry.test.ts`, `agent-entry.db.test.ts`
- **Готово, коли:** кейси `scopeKinds: false` і `true` обидва; очікування кожного — окремі сталі, не вираз від `scopeKinds`; мутація «зв'язка ігнорує `scopeKinds` (жорстко `false`)» робить кейс `true` червоним; доказ незалежності — тимчасово додати вид скоупу в метадані, тести зелені (у звіті, не в коді)
- **Після:** 4
- **Перевірка:** `run-tests unit --filter agent-entry`; `run-tests db --package e2e --filter agent-entry`

### Задача 8 — Гейт копії (Р-974-6)

- **Файли:** `packages/designer/test/packaging/` (новий файл, помічник у `support.ts`), `create-simetra-app/e2e/tarball-build.build.test.ts` (бере помічник), `.github/workflows/ci.yml` і `publish-packages.yml` (межа часу, якщо треба), `docs/architecture/release.md`, `.agents/skills/writing-tests/references/stacks-and-ci.md`
- **Готово, коли:** інваріант 5: обидві мутації червоні (перевірка — один прогін `test:packaging` з мутацією, задача 9); у тілі PR рядок про job publish: що додано, звідки Postgres (`.github/actions/postgres-stack`), скільки часу
- **Після:** 3, 5
- **Перевірка:** CI job `packaging`

### Задача 9 — Фінал

- **Файли:** —
- **Готово, коли:** `test:packaging` один раз локально — зелений; мутації інваріанту 5 — червоні; фінальне рев'ю (Opus: test-honesty, architecture, «гейт без хибного зеленого»); `doc anchors && doc lint`
- **Після:** усі
- **Перевірка:** `pnpm build:packages && pnpm test:packaging`

Порядок виконання: 0 → 1 (push draft) → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9. Задачі 5 і 6 незалежні від 2–4. Гейт (8) пишеться після 3: без зв'язки `test:db` копії не має чого запускати.

## Задачі власника

Немає. Зміна гейту релізу (`test:packaging` у `publish-packages.yml` стає довшим) — архітекторка показує власнику до злиття.

## Підсумок аудиту

Раунд 1, дві лінзи Opus: «план проти спеки й коду» і «гейт без хибного зеленого». Блокерів і безпекових major немає, тож раунду 2 й Codex немає. Знайдено два major на виконуваність, обидва виправлено. (1) `run-tests` бере найглибший пакет шляху (`packageOf`): профіль `db` тепер має `e2e` без `template`, перевірки файлів шаблону пишуться з `--package e2e`. (2) Голий `vitest run` пакета `create-simetra-app` запустив би проєкт `db` у job `Checks` без стека: `test` стає `--project unit`. Minor-знахідки виправлено одним рядком кожна: виклик `runSimetra` у `dev-user.mjs`; точний перелік шести файлів для `ignores`; поріг ≥ 2 MiB; мутація й сталі очікування задачі 7; копія без `.env*`; контроль числа файлів за незалежним глобом, passed == total, skipped == 0; голі ідентифікатори рішень. Відкритих знахідок немає. Примітка виконавцю: `run-tests db --changed` ганяє весь пакет `e2e` (vitest `--changed` у батьківському проєкті з `root: template` не перевірено). Якщо прогін збирає не ті файли — рядок архітекторці, і gap kit (мапінг найглибшого пакета не налаштовується) іде через `retro`.
