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
- Без шимів сумісності: у тому ж PR видалити все, що замінює новий шлях: `copyTemplateWithMailCapture`, `e2e/mail-capture.ts`, копію `dev-guard.mjs`.

## 4. Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-Т1-1 | **Паролі ролей входу.** Функції, що будують DSN ролей входу (`prepareRunTemplate`, `createRunDatabase`), беруть паролі з опції `logins` (`{ owner, auth, runtime, signals }`). Без опції — зі змінних `SIMETRA_{OWNER,AUTH,RUNTIME,SIGNALS}_DEV_PASSWORD`, які вже пише `db-dev` шаблону (#503). Брак пароля — `testing.login-missing`. `urls` у результаті — DSN цих чотирьох ролей до бази прогону. **На схвалення архітекторки.** | спека тестового входу §2: рядок про `logins` (задача 0) |
| Р-Т1-2 | **Одна перевірка бази розробника.** `assertDevelopmentDatabase(client, { database? })` живе в designer (`src/testing/`). Вона перевіряє дві речі: хост з'єднання (`client.host`: loopback чи unix-сокет) і ознаку бази в `pg_db_role_setting` (`setrole = 0`, база — поточна або названа через `pg_database`). Запобіжник даних `io/data.ts` кличе її замість власного фрагмента `development` у `DATA_GUARD_FACTS_SQL`. Скрипти шаблону (`dev-user`, `seed`, `db-setup`) імпортують її з `@simetrajs/designer/testing`, а копію `template/scripts/dev-guard.mjs` видалено. Спека §3 каже, що реалізація одна; designer уже стоїть у `devDependencies` шаблону, а скрипти не production-код. | немає (спека §3 це вже каже) |
| Р-Т1-3 | **`addMember` — нова дія рушія обслуговування.** До `RightsMaintenanceRequest` додається дія `member { scopeKind, scope, user, roles, member? }`. Її кроки в тій самій транзакції під замком apply: перевірка рядка членства тим самим `encodeAttributes` + `checkMember`, режим обслуговування, вставка учасника, призначення кожної названої ролі рівня цього виду скоупу на учасника. Відмови: наявний учасник — `maintenance.member-exists`; роль не цього рівня — `maintenance.role-level`. Умову «нема власника повного доступу» дія не має: це додавання учасника, а не відновлення доступу. Інструмент CLI `rights-maintenance` дії не відкриває; її кличе лише вхід від `simetra_owner` (мігратор профілю postgres). Так обхід T0 і запис у режимі обслуговування лишаються на одному шляху. **На схвалення архітекторки.** | П4 §6.12: рядок про дію `member` поза CLI (задача 0) |
| Р-Т1-4 | **Пін Centrifugo — стала збірки.** `src/testing/centrifugo-image.ts` містить рядок образу. Unit-тест designer порівнює його з `docker/centrifugo-image.txt`: файл лежить поза пакетом, тож у tarball не потрапляє. | немає |
| Р-Т1-5 | **`VIEW_SELECTORS` — у вході.** Стала `{ ready: 'html[data-hydrated] [data-region="list"][data-view-state="ready"][data-writes="idle"]', … }` за таблицею огляду §5.5: `hydrated`, `listReady`, `cardReady`. E2e монорепо (`e2e/browser.ts`, `settle`) бере її з входу замість рядка. Розбіжність з маркерами T5 ловить сам e2e: селектор не збігся б, і тест упав би за тайм-аутом. Окремого дзеркального тесту немає. | немає |
| Р-Т1-6 | **Cookie сесії.** Ім'я береться з `ctx.authCookies.sessionToken.name` (`await auth.$context`). Значення — `encodeURIComponent(token + "." + base64(HMAC-SHA256(token, ctx.secret)))`, Web Crypto, без імпорту `better-call`. Формат звірено з `better-call@1.4.4` `signCookieValue`/`getSignedCookie`; доказ — `auth.api.getSession` у сценарії §5. Рядок сесії створює `ctx.internalAdapter.createSession(user.id)`. | спека §2: «формат підпису — unverified» замінити посиланням на цей доказ (задача 0) |
| Р-Т1-7 | **Користувач.** `ctx.internalAdapter.createUser({ name, email, emailVerified: true })`, далі `linkAccount({ userId, providerId: "credential", accountId: userId, password: await ctx.password.hash(p) })` — та сама послідовність, що `sign-up` 1.7.12. Міграція схеми — `ctx.runMigrations()` на пулі ідентичності (`database` — сирий `Pool`). | немає |
| Р-Т1-8 | **Пул ідентичності.** Вхід будує пул з DSN ролі `simetra_auth` бази прогону з `options: "-c search_path=better_auth"` і передає фабриці. `testing.auth-pool` настає у двох випадках: `auth.options.database !== pool`; є `secondaryStorage` без `session.storeSessionInDatabase === true`. | немає |
| Р-Т1-9 | **Умова `simetra-e2e`.** Шаблон задає `#mail` у `imports` (`simetra-e2e` → `./src/server/mail-file.ts`, `default` → `./src/server/mail.ts`). `vite.config.ts` додає умову в `environments.ssr.resolve.conditions` і в `resolve.conditions` клієнта поверх стандартних (`defaultServerConditions`, `defaultClientConditions` з `vite`). Додає лише тоді, коли збірку запущено скриптом `build:e2e` (змінна середовища збірки). Факти: Vite 8.3.8 `resolveSubpathImports` бере `options.conditions` середовища; верхній `resolve.conditions` у ssr не доходить (`getDefaultEnvironmentOptions`); TanStack Start 1.171.56 умов не змінює. `mail-dev.ts` імпортує `#mail` замість `./mail`. | спека §2: «unverified» зняти, назвати `environments.ssr.resolve.conditions` (задача 0) |
| Р-Т1-10 | **Скринька.** Змінна `SIMETRA_TEST_MAIL_FILE`, рядки JSON `{ to, subject, text, at }`, файловий транспорт `src/server/mail-file.ts`. Негативний тест production-бандла шукає ім'я змінної `SIMETRA_TEST_MAIL_FILE` (замість `MAIL_CAPTURE_MARKER`), з позитивним контролем на e2e-збірці. | немає |
| Р-Т1-11 | **Пакування з базою.** Job `Packaging` у CI піднімає стек `postgres` (`pnpm db:pg:start --no-build`, як job `db`). Сценарій §5 — окремий файл `*.pack.test.ts` проєкту `packaging` designer. Docker для Centrifugo сценарій §5 не потребує; `startSignalStand` покриває DB-тест designer. | немає |

## 5. Інтерфейси

| Що | Хто дає | Хто бере |
| --- | --- | --- |
| `@simetrajs/designer/testing`: функції спеки §2 + `VIEW_SELECTORS`, `assertDevelopmentDatabase`, клас помилки `TestingError` (`code`) | Т1 | тести споживача; e2e монорепо; скрипти шаблону |
| `RightsMaintenanceRequest` дія `member` | Т1 (`simetra/schema`) | лише вхід `testing` |
| `CommandRuntime.workspaces` | З1 (злито) | `createTestRuntime().as(user).workspaces()` |
| `db:setup` / `db-dev` споживача: ролі кластера, `SIMETRA_*_DEV_PASSWORD` | #502, #503 (злито) | `prepareRunTemplate`, `createRunDatabase` |
| `#mail` шаблону (`simetra-e2e`) | Т1 | e2e споживача й монорепо |

## 6. Інваріанти безпеки

Кожен інваріант має тест, який мутація робить червоним. Мутацію описано словами.

| # | Інваріант | Тест | Мутація → червоний |
| --- | --- | --- | --- |
| І1 | Кожна функція спеки §3 перевіряє свою базу до першого запису чи запуску, на тому з'єднанні, яким пише | DB-тест: кожна функція на базі без ознаки — `testing.not-development`, і жодного об'єкта не створено (база прогону, користувач, рядок членства, процес Centrifugo) | прибрати виклик перевірки з будь-якої функції; перенести перевірку після запису |
| І2 | Ознаку судить сама база, а не `current_setting` | DB-тест: з'єднання з `options=-c simetra.environment=development` до бази без ознаки — відмова | замінити запит до `pg_db_role_setting` на `current_setting` |
| І3 | Хост з'єднання — loopback чи unix-сокет | unit: клієнт з не-loopback `host` — відмова до запиту | прибрати перевірку хоста |
| І4 | `createRunDatabase` перевіряє і базу обслуговування, і шаблон (через `pg_database` за іменем) | DB-тест: шаблон без ознаки на базі обслуговування з ознакою — відмова, копії немає | перевіряти лише базу обслуговування |
| І5 | Обліковий запис і сесія створюються лише в перевіреній базі | DB-тест: фабрика, що тримає не переданий пул, — `testing.auth-pool`, користувача ні в базі прогону, ні в іншій немає | прибрати порівняння `auth.options.database` з переданим пулом |
| І6 | Імпорт входу за `NODE_ENV=production` кидає `testing.production` | у сценарії пакування: дочірній процес з `NODE_ENV=production` імпортує вхід — код виходу й `testing.production` | прибрати перевірку під час імпорту |
| І7 | Production-код шаблону не імпортує вхід | негативний тест лінту шаблону: файл `src/` з імпортом `@simetrajs/designer/testing` — помилка правила `ORACLE_IMPORTS` | прибрати шаблон з `ORACLE_IMPORTS` |
| І8 | Production-бандл шаблону не містить файлового транспорту | тест бандла: `SIMETRA_TEST_MAIL_FILE` відсутній у production-збірці й присутній в e2e-збірці (контроль) | умова `simetra-e2e` у звичайній збірці |
| І9 | Обхід запрошення — лише записи режиму обслуговування від `simetra_owner` | DB-тест: дія `member` від ролі рантайму — відмова бази, учасника немає | дозволити дію без увімкнення режиму обслуговування |

## 7. Частини

| Частина | Задачі | Готово, коли | PR |
| --- | --- | --- | --- |
| A — вхід, перевірка, база, ідентичність, рантайм | 0–5 | вхід збирається з типами, `publint` і `attw` зелені; DB-тести І1–І5, І9 зелені; `data.ts` і скрипти шаблону на одній перевірці | `Refs #525` |
| B — пошта, сигнали, селектори, пакування | 6–9 | сценарій §5 і негативні тести §4/§5 зелені в job `Packaging`; e2e монорепо на `#mail` і `VIEW_SELECTORS` | `Closes #525` |

## 8. Задачі

| # | Задача | Модулі | Готово, коли | Після | Перевірка |
| --- | --- | --- | --- | --- | --- |
| 0 | Якорі й правки спек | план; спека тестового входу §2; П4 §6.12 | `orient --plan` без розбіжностей; правки спек Р-Т1-1, -3, -6, -9 внесено; `doc anchors && doc lint` чисті | — | `doc anchors && doc lint` |
| 1 | Вхід і пакування | `packages/designer/package.json` (`exports` `./testing` із розділенням dev → `src`, publish → `dist` за зразком `simetra`; `bin` без змін), `tsdown.config.ts` (друга точка, `dts: true` для неї), `src/testing/index.ts` (кидає `testing.production` під час імпорту), `TestingError`; пакування: `attw --profile esm-only` для designer | `pnpm build:packages` дає `dist/testing/index.{js,d.ts}`; у `published-packages.pack.test.ts` designer проходить `publint` і `attw`; CLI-тести пакування зелені | 0 | `run-tests unit --changed`; job `Packaging` |
| 2 | Перевірка бази розробника | `src/testing/development.ts` (`assertDevelopmentDatabase`), `src/io/data.ts` (кличе її), `template/scripts/{dev-user,seed,db-setup}.mjs` (імпорт із входу), видалити `template/scripts/dev-guard.mjs`; лінт шаблону: `@simetrajs/designer/testing` в `ORACLE_IMPORTS` для `src/` з негативним тестом | І2, І3, І7 зелені; наявні тести запобіжника даних designer і скриптів шаблону зелені | 1 | `run-tests unit --changed`; `run-tests db --filter packages/designer/src/__tests__/<тест перевірки>` |
| 3 | База на прогін | `src/testing/run-database.ts`: `prepareRunTemplate`, `createRunDatabase` (кроки спеки §2; рецепт — `packages/create-simetra-app/scripts/lib/app-database.mts` `prepareDatabase`; рушій — `createPgDeltaEngine`/`createApplyDatabase`); `logins` (Р-Т1-1) | DB-тест: шаблон готується раз, дві копії на прогін незалежні, `drop()` прибирає все; копія без застосованого стану — `testing.template-not-applied`, копію видалено; І1 для двох функцій, І4 | 2 | `run-tests db --filter packages/designer/src/__tests__/<тест бази прогону>` |
| 4 | Ідентичність | `src/testing/identity.ts`: `createTestUser`, `createTestSession` (Р-Т1-6…8); міграція Better Auth у `prepareRunTemplate` через фабрику | DB-тест з `better-auth` 1.7.12 з `devDependencies` designer і фабрикою за зразком `template/src/server/auth.ts`: користувач з `emailVerified`; рядок «Користувачів» є; `auth.api.getSession` приймає `cookieHeader`; ліміт `/sign-in/email` не витрачено; І5; І1 для двох функцій | 3 | `run-tests db --filter packages/designer/src/__tests__/<тест ідентичності>` |
| 5 | Рантайм і учасник | `src/testing/runtime.ts` (`createTestRuntime`, `as(user)` → `{ run, read, workspaces }`); `packages/simetra/src/schema/apply/rights-maintenance.ts` (дія `member`, Р-Т1-3); `src/testing/member.ts` (`addMember` від `simetra_owner`) | DB-тест сценарію: тенант першим через `as(a).run`, `addMember(b, роль)`, `as(b).read` бачить рядок, `as(b).workspaces()` має скоуп; відмови `maintenance.member-exists`, `maintenance.role-level`, `maintenance.invalid-member`; І9; І1 для обох функцій | 4 | `run-tests db --filter packages/simetra/test/db/<тест обслуговування>`; `run-tests db --filter packages/designer/src/__tests__/<тест рантайму>` |
| 6 | Пошта шаблону | `template/package.json` (`imports` `#mail`, скрипт `build:e2e`), `template/vite.config.ts` (Р-Т1-9), `template/src/server/mail-file.ts`, `mail-dev.ts` (`#mail`); `src/testing/mailbox.ts` (`createTestMailbox`); e2e монорепо на `build:e2e` і `SIMETRA_TEST_MAIL_FILE`; видалити `e2e/template-copy.ts` `copyTemplateWithMailCapture` і `e2e/mail-capture.ts`; `e2e/build-content.build.test.ts` за Р-Т1-10 | І8 зелений; e2e входу з поштою (код входу з листа) зелений на e2e-збірці; `lastMailTo` без урахування регістру | 5 | `run-tests unit --changed`; `run-tests e2e --filter <e2e входу з поштою>` |
| 7 | Стенд сигналів | `src/testing/signal-stand.ts` (`startSignalStand`: образ — стала Р-Т1-4, нові ключі Ed25519, споживач outbox — DSN ролі сигналів через `SIGNAL_CONSUMER_ENV`); `src/testing/centrifugo-image.ts` + unit-звірка з `docker/centrifugo-image.txt` | DB-тест: стенд стартує, клієнт з токеном із `keys` отримує сигнал запису, `stop()` прибирає контейнер; І1 до запуску контейнера | 5 | `run-tests unit --changed`; `run-tests db --filter packages/designer/src/__tests__/<тест стенда>` |
| 8 | Селектори | `src/testing/view-selectors.ts` (`VIEW_SELECTORS`, Р-Т1-5); `e2e/browser.ts` (`settle`) бере її з входу | e2e монорепо зелений із сталою | 6 | `run-tests e2e --changed` |
| 9 | Сценарій пакування | новий файл `testing-entry.pack.test.ts` у `packages/designer/test/packaging/` (сценарій §5 у сторонній теці з tarball-ів; фабрика `auth` — у фікстурі споживача з `better-auth` 1.7.12); `.github/workflows/ci.yml` job `Packaging` піднімає стек (Р-Т1-11) | у job `Packaging` зелені сценарій §5 і негативні: І6, І7 (лінт у сторонній теці з конфігом шаблону), `testing.not-development` для кожної функції §3, `testing.auth-pool` | 6, 7, 8 | job `Packaging`; локально наприкінці частини — контролерка |

**Нотатки виконавиці.**
- Задачі 3–5 і 7 пишуть від ролей кластера стека. Перед першим прогоном перевірте, чи CI-стек має `SIMETRA_*_DEV_PASSWORD` (`login-secrets.env`). Брак — розвилка архітекторці, не обхід.
- Імена тестів і допоміжних файлів обирає виконавиця.

## 9. Задача 0

1. Звірити якорі: `orient --plan docs/superpowers/plans/2026-12-01-consumer-testing.md`. Розбіжність — розвилка.
2. Внести правки спек:
   - спека тестового входу §2: `logins` (Р-Т1-1), доказ формату cookie (Р-Т1-6), умова в `environments.ssr.resolve.conditions` (Р-Т1-9);
   - П4 §6.12: дія `member` поза CLI (Р-Т1-3).
3. Перевірити: `doc anchors && doc lint`.

## 10. Задачі власника

Немає.

## 11. Підсумок аудиту

(заповнює авторка після аудиту)
