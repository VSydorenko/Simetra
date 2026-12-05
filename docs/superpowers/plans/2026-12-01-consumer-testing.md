# План Т1: тестовий вхід споживача `@simetrajs/designer/testing` (#525)

## 1. Заголовок

- **Блок:** Т1 «Тестовий вхід», issue #525. Спека-огляд — #501.
- **Приймає:** архітекторка `m4-sk-architect`, кожну частину окремо.
- **Виконання:** частини послідовно A → B, кожна — свій PR. A має `Refs #525`, B — `Closes #525`.
- **Якорі після:** незлитих залежностей немає. З1 (#523), Г1 (#527), #502 і #503 злиті; база — `main` e45a91b6.
- **Спільні ресурси:** стеки пулу `postgres` спільні. DB-прогони — лише через `run-tests db --filter …`; чужих стеків не зупиняти; бази прогону мають тег прогону й видаляються в `finally`.
- **Лише CI:** повні рівні `unit`, `db`, `e2e` і job `Packaging`. У `run-tests` немає рівня пакування. Тому `pnpm build:packages && pnpm test:packaging` локально запускає контролерка один раз наприкінці частини; доказом є job `Packaging`.

## 2. Мета · Архітектура · Спека

**Мета.** Застосунок-споживач поза монорепо тестує себе на базі розробника:
- база на прогін з тіні;
- користувачі, учасник в обхід запрошення, операції від імені користувача;
- сесія для Playwright, тестова пошта, стенд сигналів.

Ні функції, ні транспорт пошти не можуть потрапити в production чи спрацювати на production-базі.

**Архітектура.**
- Новий вхід `./testing` у мапі `exports` пакета `@simetrajs/designer` (ADR-0152). Вхід має другу точку збірки `tsdown` з декларацій типів.
- Вхід перевикористовує:
  - рушій схеми designer;
  - `simetra/server` (`createCommandRuntime`, `fromPgPool`);
  - рушій обслуговування прав `simetra/schema` (`runRightsMaintenance`);
  - конфіг сигналів designer (`tools/signals-config.ts`).
- Better Auth не стає залежністю входу. Функції, яким потрібна ідентичність, беруть фабрику застосунку `auth(pool)`.
- Шаблон дістає підшлях `#mail` з умовою `simetra-e2e`. Ця умова заміняє копію шаблону з підмінним `mail.ts` в e2e монорепо.

**Спека.**
- [Тестовий вхід](../specs/2026-11-30-consumer-testing-design.md) §1–§6.
- Огляд [споживача поза монорепо](../specs/2026-11-30-consumer-outside-monorepo-design.md) §5.3 (Т1) і §5.5 (маркери Г1).
- [Спека прав](../specs/2026-10-17-rights-design.md) §7 (режим обслуговування).
- П4 §6.12 (інструмент обслуговування прав).
- [Запрошення](../specs/2026-11-30-invitations-design.md) §7 (`workspaces`).

## 3. Глобальні обмеження

- Публічне API входу — англійські імена, JSDoc і типи. Помилки входу — клас з полем `code` (`testing.*`), текст англійською.
- Production-джерела designer не імпортують `better-auth` навіть для типів (`packages/designer/eslint.zones.js`, `TEST_ONLY_AUTH_PATTERN`). Тип фабрики — структурний: лише ті поля `auth.options` і `auth.$context`, які вхід читає.
- Піни бібліотек не змінюються: `better-auth` 1.7.12, `vite` 8.3.8, `@tanstack/react-start` 1.169.5.
- Строгість за ADR-0153:
  - повна (тест, який мутація перевірки робить червоним) — лише заборони production (§6 нижче);
  - решта — звичайна: поведінкові тести за спекою;
  - без характеризаційних тестів і нових сканерів джерел.
- Без шимів сумісності: у тому ж PR видалити все, що замінює новий шлях: `copyTemplateWithMailCapture`, `e2e/mail-capture.ts`, фрагмент `development` у `DATA_GUARD_FACTS_SQL`.

## 4. Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-Т1-1 | **Паролі ролей входу.** Функції, що будують DSN ролей входу (`prepareRunTemplate`, `createRunDatabase`), беруть паролі з опції `logins` (`{ owner, auth, runtime, signals }`). Без опції — зі змінних `SIMETRA_{OWNER,AUTH,RUNTIME,SIGNALS}_DEV_PASSWORD`, які вже пише `db-dev` шаблону (#503). Брак пароля — `testing.login-missing`. `urls` у результаті — DSN цих чотирьох ролей до бази прогону. Схвалено архітекторкою. | спека тестового входу §2: рядок про `logins` (задача 0) |
| Р-Т1-2 | **Перевірка бази розробника.** Designer має одну реалізацію в модулі `src/testing/development.ts`, без імпорту індексу входу: індекс кидає `testing.production`. Модуль дає дві функції. `assertLocalHost(dsn)` — loopback чи unix-сокет, до відкриття з'єднання. `assertDevelopmentDatabase(client, { database? })` — ознака в `pg_db_role_setting` (`setrole = 0`; база — поточна або названа через `pg_database`) на тому самому `client`. Вхід експортує обидві. Запобіжник `io/data.ts` кличе ці функції замість свого фрагмента `development` і зберігає свої коди `DataGuardRefusal`: `not-local`, `not-development`. **Скрипти шаблону** (`dev-user`, `seed`, `db-setup`) кличуть ту саму реалізацію через нову підкоманду CLI `simetra dev-check` (`runSimetra`/`simetraBin`, як `plan` у `db-setup-steps.mjs`; DSN — у змінній `SIMETRA_DATABASE_URL`, не в argv). `--host-only` перевіряє лише хост (для `db-setup`: ознаки ще немає), без нього — хост і ознаку. Відмова — ненульовий код виходу з кодом `testing.not-development` чи `testing.not-local` у stderr. Копію `template/scripts/dev-guard.mjs` видалено. Підстава: у монорепо `node packages/designer/bin/simetra.mjs` уже працює (`metadata:check`), а дві копії запобіжника повної строгості розійдуться. Якщо час старту CLI чи коло залежностей не дадуть цього зробити — розвилка архітекторці з доказом; запасний варіант — копія плюс тест еквівалентності. **Перевірка на тому самому з'єднанні.** Рушій apply і `runRightsMaintenance` відкривають власні пули (`createApplyDatabase`). Тому вхід обгортає `ApplyDatabase`: його `transaction` спершу виконує запит ознаки на `tx` тієї ж транзакції й лише тоді кличе тіло. Обгортка — лише на `writer`, якого apply передає `executePlan`, і на порті `runRightsMaintenance`. `reader` і `scratch` (жертовна копія без ознаки) лишаються без обгортки: вони не пишуть у ціль. Apply іде в процесі через рушій designer, не через CLI. `assertDevelopmentDatabase` і обгортка самі перевіряють і хост (`client.host` / `db.url`), тож одна перевірка знову покриває хост і ознаку. `assertLocalHost(dsn)` лишається ранньою перевіркою до з'єднання. Схвалено архітекторкою. | спека тестового входу §3: скрипти через `simetra dev-check`, `assertLocalHost`, обгортка apply; §2: `assertLocalHost` у таблиці API (задача 0) |
| Р-Т1-3 | **`addMember` — нова дія рушія обслуговування.** До `RightsMaintenanceRequest` додається дія `member { scopeKind, scope, user, roles, member? }`. Її кроки в тій самій транзакції під замком apply: перевірка рядка членства тим самим `encodeAttributes` + `checkMember`, режим обслуговування, вставка учасника, призначення кожної названої ролі рівня цього виду скоупу на учасника. Відмови: наявний учасник — `maintenance.member-exists`; роль не цього рівня — `maintenance.role-level`. Умову «нема власника повного доступу» дія не має: це додавання учасника, а не відновлення доступу. Інструмент CLI `rights-maintenance` дії не відкриває; її кличе лише вхід від `simetra_owner` (мігратор профілю postgres). `runRightsMaintenance` — публічний експорт `simetra/schema`, тому дія `member` сама перевіряє ознаку бази першим оператором своєї транзакції. Запит ознаки — одна стала SQL у `simetra/schema` (`DEVELOPMENT_DATABASE_SQL`); її беруть і дія, і `assertDevelopmentDatabase` designer, тож реалізація запиту одна. На базі без ознаки — `maintenance.not-development` до режиму обслуговування. Так обхід T0 і запис у режимі обслуговування лишаються на одному шляху. Схвалено архітекторкою. | П4 §6.12: рядок про дію `member` поза CLI (задача 0) |
| Р-Т1-4 | **Пін Centrifugo — стала збірки.** `src/testing/centrifugo-image.ts` містить рядок образу. Unit-тест designer порівнює його з `docker/centrifugo-image.txt`: файл лежить поза пакетом, тож у tarball не потрапляє. | немає |
| Р-Т1-5 | **`VIEW_SELECTORS` — у вході.** Стала `{ ready: 'html[data-hydrated] [data-region="list"][data-view-state="ready"][data-writes="idle"]', … }` за таблицею огляду §5.5: `hydrated`, `listReady`, `cardReady`. E2e монорепо (`e2e/browser.ts`, `settle`) бере її з входу замість рядка. Розбіжність з маркерами T5 ловить сам e2e: селектор не збігся б, і тест упав би за тайм-аутом. Окремого дзеркального тесту немає. | немає |
| Р-Т1-6 | **Cookie сесії.** Ім'я береться з `ctx.authCookies.sessionToken.name` (`await auth.$context`). Значення — `encodeURIComponent(token + "." + base64(HMAC-SHA256(token, ctx.secret)))`, Web Crypto, без імпорту `better-call`. Формат звірено з `better-call@1.4.4` `signCookieValue`/`getSignedCookie`; доказ — `auth.api.getSession` у сценарії §5. Рядок сесії створює `ctx.internalAdapter.createSession(user.id)`. | спека §2: «формат підпису — unverified» замінити посиланням на цей доказ (задача 0) |
| Р-Т1-7 | **Користувач.** Рядок користувача — `ctx.adapter.create({ model: "user", data: { name, email, emailVerified: true, … } })` на тому самому інстансі й перевіреному пулі, не `ctx.internalAdapter.createUser`: за `user.validateUserInfo` шаблону `createUser` 1.7.12 вимагає контексту endpoint-а (`getCurrentAuthEndpointContext`), а відкрити його вхід не може без імпорту Better Auth. Тестовий користувач — засіяні дані: хуки створення застосунку (`validateUserInfo`, `databaseHooks.user.create`) для нього не виконуються. Далі `linkAccount({ userId, providerId: "credential", accountId: userId, password: await ctx.password.hash(p) })`, як `sign-up` 1.7.12. Міграція схеми — `ctx.runMigrations()` на пулі ідентичності (`database` — сирий `Pool`). Схвалено контролеркою. | спека §2: рядок `createTestUser` |
| Р-Т1-8 | **Пул ідентичності.** Вхід будує пул з DSN ролі `simetra_auth` бази прогону з `options: "-c search_path=better_auth"` і передає фабриці. `testing.auth-pool` настає у двох випадках: `auth.options.database !== pool`; є `secondaryStorage` за будь-якого `session.storeSessionInDatabase`. Причина: `createSession` 1.7.12 дзеркалить сесію в `secondaryStorage` і в цьому режимі (`mirrorSessionToSecondaryStorage`), тож запис пішов би в неперевірене сховище. | спека §1: виняток `storeSessionInDatabase` прибрати (задача 0) |
| Р-Т1-9 | **Умова `simetra-e2e`.** Шаблон задає `#mail` у `imports` (`simetra-e2e` → `./src/server/mail-file.ts`, `default` → `./src/server/mail.ts`). Одне правило: збірка e2e = production + рівно `simetra-e2e` у **кожному** середовищі Vite. `vite.config.ts` лише за `mode === "e2e"` (`defineConfig(({ mode }) => …)`) додає плагін з `enforce: "post"` і хуком `configEnvironment`: середовищу з явними умовами (ssr і nitro їх отримують від Nitro) він дописує `simetra-e2e` (`mergeConfig` конкатенує масиви); середовищу без явних — типові Vite за споживачем (`defaultClientConditions` / `defaultServerConditions`) плюс `simetra-e2e`, бо часткове `["simetra-e2e"]` замінило б типові (`mergeWithDefaults`). Факти (Vite 8.3.8, nitro 3.0.261103-rc, Start 1.169.5): граф плагіна Nitro (`startup-plugin` → `start-checks` → `#mail`) збирається в середовищі `nitro`, а не `ssr`, тож перелік лише `ssr` + клієнт лишав `start-checks` на `mail.ts`; Nitro ставить ssr і nitro умови `production, wasm, unwasm, node`, і явний `defaultServerConditions` додав би `module` і `development\|production`. `mail-dev.ts` і `start-checks.ts` імпортують `#mail`, тож обидва графи бачать той самий транспорт. Умову вмикає лише режим Vite `e2e` (`vite build --mode e2e` у скрипті `build:e2e`), а не змінна середовища: успадкована змінна не потрапить у звичайний `build`. Розвилку задачі 6 вирішено архітекторкою (варіант плагіна). | спека §2: «unverified» зняти; умова — у кожному середовищі поверх його умов (задача 0, уточнено в задачі 6) |
| Р-Т1-10 | **Скринька.** Змінна `SIMETRA_TEST_MAIL_FILE`, рядки JSON `{ to, subject, text, at }`, файловий транспорт `src/server/mail-file.ts`. Негативний тест production-бандла шукає ім'я змінної `SIMETRA_TEST_MAIL_FILE` (замість `MAIL_CAPTURE_MARKER`), з позитивним контролем на e2e-збірці. | немає |
| Р-Т1-11 | **Пакування з базою.** Job `Packaging` у CI піднімає стек `postgres` тими самими кроками, що job `db`: збірка образу, `db:pg:start --no-build` з повторами. `timeout-minutes` переглянути. Сценарій §5 — окремий файл `*.pack.test.ts` проєкту `packaging` designer. Тест-процес монорепо бере `adminUrl` і паролі тими самими хелперами стека, що `app-database.mts` (`stackUrl`, `loginSecrets`), і передає їх сторонній теці змінними. Бази мають тег прогону й видаляються в `finally`. Docker для Centrifugo сценарій §5 не потребує; `startSignalStand` покриває DB-тест designer. | немає |
| Р-Т1-12 | **Ознака на стеку споживача.** Спека §3 каже, що базу обслуговування стека споживача позначає #503, але `template/scripts/db-dev.mjs` і `template/docker/**` ознаки не ставлять. Т1 додає: `db-dev.mjs up` після `--wait` ідемпотентно виконує `ALTER DATABASE postgres SET simetra.environment = 'development'` через `docker compose exec psql`, як `scripts/db-stack.mjs`. Образ ознаки не несе: його можуть перевикористати поза розробкою, а `initdb` бачить лише порожній том. Без цього вхід поза монорепо відмовляє на кожній функції. | спека §3: посилання на #503 виправити на Т1 (задача 0) |

## 5. Інтерфейси

| Що | Хто дає | Хто бере |
| --- | --- | --- |
| `@simetrajs/designer/testing`: функції спеки §2 + `VIEW_SELECTORS`, `assertLocalHost`, `assertDevelopmentDatabase`, клас помилки `TestingError` (`code`) | Т1 | тести споживача; e2e монорепо |
| `RightsMaintenanceRequest` дія `member` | Т1 (`simetra/schema`) | лише вхід `testing` |
| `CommandRuntime.workspaces` | З1 (злито) | `createTestRuntime().as(user).workspaces()` |
| `db:setup` / `db-dev` споживача: ролі кластера, `SIMETRA_*_DEV_PASSWORD` | #502, #503 (злито) | `prepareRunTemplate`, `createRunDatabase` |
| `#mail` шаблону (`simetra-e2e`) | Т1 | e2e споживача й монорепо |

## 6. Інваріанти безпеки

Кожен інваріант має тест, який мутація робить червоним. Мутацію описано словами.

| # | Інваріант | Тест | Мутація → червоний |
| --- | --- | --- | --- |
| І1 | Кожна функція спеки §3 перевіряє свою базу до першого запису чи запуску, на тому з'єднанні, яким пише (для рушія apply — обгортка Р-Т1-2) | DB-тест: кожна функція на базі без ознаки — `testing.not-development`, і жодного об'єкта не створено (база прогону, користувач, рядок членства, процес Centrifugo) | прибрати виклик перевірки з будь-якої функції; перенести перевірку після запису; перевіряти окремим клієнтом замість `tx` обгортки |
| І2 | Ознаку судить сама база, а не `current_setting` | DB-тест: з'єднання з `options=-c simetra.environment=development` до бази без ознаки — відмова | замінити запит до `pg_db_role_setting` на `current_setting` |
| І3 | Хост з'єднання — loopback чи unix-сокет, і в `assertDevelopmentDatabase`, і в обгортці apply | unit: клієнт і DSN з не-loopback хостом — відмова до запиту, для обох функцій і обгортки | прибрати перевірку хоста з будь-якої з трьох |
| І4 | `createRunDatabase` перевіряє і базу обслуговування, і шаблон (через `pg_database` за іменем) | DB-тест: шаблон без ознаки на базі обслуговування з ознакою — відмова, копії немає | перевіряти лише базу обслуговування |
| І5 | Обліковий запис і сесія створюються лише в перевіреній базі | DB-тест: фабрика, що тримає не переданий пул, — `testing.auth-pool`; фабрика з `secondaryStorage` (і з `storeSessionInDatabase: true`) — `testing.auth-pool`, і сховище не отримало запису; користувача ні в базі прогону, ні в іншій немає | прибрати порівняння `auth.options.database` з переданим пулом; пустити `secondaryStorage` з `storeSessionInDatabase` |
| І6 | Імпорт входу за `NODE_ENV=production` кидає `testing.production` | у сценарії пакування: дочірній процес з `NODE_ENV=production` імпортує вхід — код виходу й `testing.production` | прибрати перевірку під час імпорту |
| І7 | Production-код шаблону не імпортує вхід | негативний тест лінту шаблону: файл `src/` зі статичним імпортом і з `import("@simetrajs/designer/testing")` — помилки; файл `test/` з імпортом — без помилки. Заборона — окремий список лише для `src/**/*` усіх розширень (`allowJs` шаблону пускає `.js`, `.jsx`, `.mjs`, `.cjs`; тест має й файл не-TS розширення), який споживають `importRestrictions` і `dynamicImportSelectors` усередині `srcBlock`. Окремого блоку конфіга немає: у flat config пізніший блок заміняє опції правила, а не зливає їх. Не `ORACLE_IMPORTS`: той діє на всі файли. Тест — на файлі `.jsx`, на звичайному файлі `src/`, і на файлі з грантом (`src/server/runtime.ts`) | прибрати список з `srcBlock`; прибрати його з `dynamicImportSelectors` |
| І8 | Production-бандл шаблону не містить файлового транспорту | тест бандла: `SIMETRA_TEST_MAIL_FILE` відсутній у production-збірці й присутній в e2e-збірці (контроль) | умова `simetra-e2e` у звичайній збірці; умова за змінною середовища замість режиму |
| І9 | Обхід запрошення — лише записи режиму обслуговування від `simetra_owner`, лише на базі розробника | DB-тест: дія `member` від ролі рантайму — відмова бази, учасника немає; `runRightsMaintenance` з дією `member` напряму (без входу) на базі без ознаки — `maintenance.not-development`, учасника немає | дозволити дію без увімкнення режиму обслуговування; прибрати перевірку ознаки з дії `member` |

## 7. Частини

| Частина | Задачі | Готово, коли | PR |
| --- | --- | --- | --- |
| A — вхід, перевірка, база, ідентичність, рантайм | 0–5 | вхід збирається з типами, `publint` і `attw` зелені; DB-тести І1–І5, І9 зелені; `data.ts` і вхід на одній перевірці | `Refs #525` |
| B — пошта, сигнали, селектори, пакування | 6–9 | сценарій §5 і негативні тести §4/§5 зелені в job `Packaging`; e2e монорепо на `#mail` і `VIEW_SELECTORS` | `Closes #525` |

## 8. Задачі

### Задачі 0–9

| # | Задача | Модулі | Готово, коли | Після | Перевірка |
| --- | --- | --- | --- | --- | --- |
| 0 | Якорі й правки спек | план; спека тестового входу §2; П4 §6.12 | `orient --plan` без розбіжностей; правки спек Р-Т1-1, -2, -3, -6, -8, -9, -12 внесено; `doc anchors && doc lint` чисті | — | `doc anchors && doc lint` |
| 1 | Вхід і пакування | `packages/designer/package.json` (`exports` `./testing` із розділенням dev → `src`, publish → `dist` за зразком `simetra`; `bin` без змін), `tsdown.config.ts` (друга точка, `dts: true` для неї), `src/testing/index.ts` (кидає `testing.production` під час імпорту), `TestingError`; пакування: `attw --profile esm-only` для designer | `pnpm build:packages` дає `dist/testing/index.{js,d.ts}`; у `published-packages.pack.test.ts` designer проходить `publint` і `attw`; CLI-тести пакування зелені | 0 | `run-tests unit --changed`; job `Packaging` |
| 2 | Перевірка бази розробника | `src/testing/development.ts` (`assertLocalHost`, `assertDevelopmentDatabase`, обгортка `ApplyDatabase`), `src/io/data.ts` (кличе їх, коди `DataGuardRefusal` ті самі); підкоманда CLI `simetra dev-check` (`--host-only`); `template/scripts/{dev-user,seed,db-setup}.mjs` кличуть її, `template/scripts/dev-guard.mjs` видалено; лінт шаблону — блок `src/**` (І7); `template/scripts/db-dev.mjs` ставить ознаку на `postgres` (Р-Т1-12) | І2, І3, І7 зелені; наявні тести запобіжника даних designer і скриптів шаблону зелені; DB-тест скриптів: `seed` і `dev-user` на базі без ознаки, `db-setup` на не-loopback DSN — відмова до запису (мутація: прибрати виклик `dev-check` зі скрипта → червоний); тест `db-dev` шаблону: після `up` `postgres` має ознаку, образ — ні | 1 | `run-tests unit --changed`; `run-tests db --filter packages/designer/src/__tests__/<тест перевірки>` |
| 3 | База на прогін | `src/testing/run-database.ts`: `prepareRunTemplate`, `createRunDatabase` (кроки спеки §2; рецепт — `packages/create-simetra-app/scripts/lib/app-database.mts` `prepareDatabase`; рушій — `createPgDeltaEngine`/`createApplyDatabase`); `logins` (Р-Т1-1) | DB-тест: шаблон готується раз, дві копії на прогін незалежні, `drop()` прибирає все; копія без застосованого стану — `testing.template-not-applied`, копію видалено; І1 для двох функцій, І4 | 2 | `run-tests db --filter packages/designer/src/__tests__/<тест бази прогону>` |
| 4 | Ідентичність | `src/testing/identity.ts`: `createTestUser`, `createTestSession` (Р-Т1-6…8); міграція Better Auth у `prepareRunTemplate` через фабрику | `better-auth` 1.7.12 додати в `devDependencies` designer (lockfile; правило зон стосується лише production-джерел). DB-тест і фабрикою за зразком `template/src/server/auth.ts`: користувач з `emailVerified`; рядок «Користувачів» є; `auth.api.getSession` приймає `cookieHeader`; ліміт `/sign-in/email` не витрачено; І5; І1 для двох функцій | 3 | `run-tests db --filter packages/designer/src/__tests__/<тест ідентичності>` |
| 5 | Рантайм і учасник | `src/testing/runtime.ts` (`createTestRuntime`, `as(user)` → `{ run, read, workspaces }`); `packages/simetra/src/schema/apply/rights-maintenance.ts` (дія `member`, Р-Т1-3); `src/testing/member.ts` (`addMember` від `simetra_owner`) | DB-тест сценарію: тенант першим через `as(a).run`, `addMember(b, роль)`, `as(b).read` бачить рядок, `as(b).workspaces()` має скоуп; відмови `maintenance.member-exists`, `maintenance.role-level`, `maintenance.invalid-member`; І9; І1 для обох функцій | 4 | `run-tests db --filter packages/simetra/test/db/<тест обслуговування>`; `run-tests db --filter packages/designer/src/__tests__/<тест рантайму>` |
| 6 | Пошта шаблону | `template/package.json` (`imports` `#mail`, скрипт `build:e2e`), `template/vite.config.ts` (Р-Т1-9), `template/src/server/mail-file.ts`, `mail-dev.ts` і `start-checks.ts` (`#mail`); `src/testing/mailbox.ts` (`createTestMailbox`); e2e монорепо на `build:e2e` і `SIMETRA_TEST_MAIL_FILE`; видалити `e2e/template-copy.ts` `copyTemplateWithMailCapture` і `e2e/mail-capture.ts`; `e2e/build-content.build.test.ts` за Р-Т1-10 | І8 зелений; e2e входу з поштою (код входу з листа) зелений на e2e-збірці; `lastMailTo` без урахування регістру | 5 | `run-tests unit --changed`; `run-tests e2e --filter <e2e входу з поштою>` |
| 7 | Стенд сигналів | `src/testing/signal-stand.ts` (`startSignalStand`: образ — стала Р-Т1-4, нові ключі Ed25519, споживач outbox — DSN ролі сигналів через `SIGNAL_CONSUMER_ENV`); `src/testing/centrifugo-image.ts` + unit-звірка з `docker/centrifugo-image.txt` | DB-тест: стенд стартує, клієнт з токеном із `keys` отримує сигнал запису, `stop()` прибирає контейнер; І1 до запуску контейнера | 5 | `run-tests unit --changed`; `run-tests db --filter packages/designer/src/__tests__/<тест стенда>` |
| 8 | Селектори | `src/testing/view-selectors.ts` (`VIEW_SELECTORS`, Р-Т1-5); `e2e/browser.ts` (`settle`) бере її з входу | e2e монорепо зелений із сталою | 6 | `run-tests e2e --changed` |
| 9 | Сценарій пакування | новий файл `testing-entry.pack.test.ts` у `packages/designer/test/packaging/` (сценарій §5 у сторонній теці з tarball-ів; фабрика `auth` — у фікстурі споживача з `better-auth` 1.7.12); `.github/workflows/ci.yml` job `Packaging`: збірка образу й старт стека (Р-Т1-11) | у job `Packaging` зелені сценарій §5 і негативні: І6, І7 (лінт у сторонній теці з конфігом шаблону), `testing.not-development` для кожної функції §3, `testing.auth-pool` | 6, 7, 8 | job `Packaging`; локально наприкінці частини — контролерка |

**Нотатки виконавиці.**
- Задачі 3–5 і 7 пишуть від ролей кластера стека. Перед першим прогоном перевірте, чи CI-стек має `SIMETRA_*_DEV_PASSWORD` (`login-secrets.env`). Брак — розвилка архітекторці, не обхід.
- Імена тестів і допоміжних файлів обирає виконавиця.

## 9. Задача 0

1. Звірити якорі: `orient --plan docs/superpowers/plans/2026-12-01-consumer-testing.md`. Розбіжність — розвилка.
2. Внести правки спек:
   - спека тестового входу §1: `secondaryStorage` — завжди відмова (Р-Т1-8);
   - §2: `logins` (Р-Т1-1), `assertLocalHost` (Р-Т1-2), доказ формату cookie (Р-Т1-6), умова `simetra-e2e` у кожному середовищі Vite поверх його умов (Р-Т1-9);
   - §3: скрипти через `simetra dev-check` і обгортка apply (Р-Т1-2), ознака стека споживача — Т1 (Р-Т1-12);
   - П4 §6.12: дія `member` поза CLI, з власною перевіркою ознаки бази (Р-Т1-3).
3. Перевірити: `doc anchors && doc lint`.

## 10. Задачі власника

Немає.

## 11. Підсумок аудиту

Чотири раунди: раунд 1, раунд 2, Codex, вузький раунд.

1. Раунд 1 мав дві лінзи: opus «безпека обходів» і sonnet «план проти спеки й коду». Знайдено 9 major (5 з них безпекові) і 2 minor. Прийнято всі:
   - заборона лінту стосувалася всіх файлів і обходилась через `import()`;
   - `db-setup` не має ознаки до першого запуску;
   - перевірка мала стояти на з'єднанні, яким пише рушій;
   - `secondaryStorage` дзеркалить сесію;
   - стек споживача не мав ознаки;
   - `start-checks.ts` імпортував `./mail`;
   - голий `node` не вантажить вихідники designer;
   - job `Packaging` без стека, тегу й паролів;
   - `better-auth` бракувало в designer.
2. Раунд 2 (opus, diff правок) знайшов другу безпекову major: окремий блок flat config заміняє опції правил `srcBlock`. Прийнято, як і 3 minor: хост в одній перевірці, обгортка лише на `writer`, ознака стека через `db-dev`, а не образ.
3. Codex дав 1 blocker і 3 major:
   - прийнято blocker: дія `member` публічного `runRightsMaintenance` сама перевіряє ознаку;
   - прийнято major: умова пошти — лише режим Vite `e2e`;
   - прийнято major: `allowJs`;
   - відхилено major «рантайм перевіряє базу лише під час створення»: спека §3 так і каже, а зняти ознаку може лише власник чи суперкористувач.
4. Вузький раунд opus підтвердив, що правки Codex закриті, і погодився з відхиленням. 2 minor формулювань виправлено.

Підсумок: 0 blocker і 0 безпекових major лишилось.
