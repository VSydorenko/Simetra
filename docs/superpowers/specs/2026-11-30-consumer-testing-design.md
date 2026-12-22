# Тестовий вхід споживача `@simetrajs/designer/testing`

Issue: #501 — статус лише в GitHub (`track`), не в цьому файлі.
Parent: [спека споживача поза монорепо](2026-11-30-consumer-outside-monorepo-design.md) · Глосарій:
[`docs/GLOSSARY.md`](../../GLOSSARY.md) · ADR: [ADR-0152](../../adr/0152-consumer-testing-entry.md)

## 1. Вхід і залежності

Рішення — [ADR-0152](../../adr/0152-consumer-testing-entry.md). Новий вхід
пакета `@simetrajs/designer` для тестів застосунку-споживача: Vitest у процесі
й Playwright з окремим процесом сервера. Designer — інструмент розробника,
який споживач уже тримає в `devDependencies`, і в ньому вже є рушій схеми,
`pg`, конфіг сигналів і робота з тінями. Таблиця ярусів `simetra` не
змінюється. Публічне API — англійські імена, JSDoc і типи.

- **Пакування.** Designer має мапу `exports` (`"./testing"`; CLI
  лишається в `bin`), другий вхід збірки з декларацій типів і перевірку
  пакета (`publint`, `attw`) у `pnpm test:packaging`.
- **Better Auth — не залежність входу.** Функції, яким потрібна
  ідентичність, беруть **фабрику** `auth: (pool: pg.Pool) => <інстанс Better
  Auth застосунку>` і будують інстанс самі — на пулі входу ідентичності тієї
  бази, яку вже перевірено (§3); інстанс, що тримає не переданий пул
  (`auth.options.database`) чи має `secondaryStorage` (за будь-якого
  `session.storeSessionInDatabase`: `createSession` дзеркалить сесію в
  `secondaryStorage` і в цьому режимі, тож запис пішов би в неперевірене
  сховище), — відмова `testing.auth-pool`. Пул ідентичності — з DSN ролі
  `simetra_auth` бази прогону з `options: "-c search_path=better_auth"`. Поверхня — `auth.$context`
  (`runMigrations`, `internalAdapter`, `password.hash`, `secret`); методи
  звірено з піном `better-auth` шаблону.
- **Операції від імені користувача** — рантайм `simetra/server`
  (`createCommandRuntime`), якому вхід передає пул входу рантайму.

## 2. API

| Функція | Що робить |
| --- | --- |
| `prepareRunTemplate({ adminUrl, project, auth, tag?, logins? })` | раз на прогін (`globalSetup`). `project` — шлях до теки метаданих (як `--dir` CLI). Ім'я шаблону — `simetra_template_<tag>_<випадковий хвіст>`, ім'я копії — `simetra_run_<tag>_<випадковий хвіст>`; `tag` — `[a-z0-9]{1,16}`, без нього випадковий; прибиральник стека впізнає обидва за тегом прогону. Паролі ролей входу (власника, ідентичності, рантайму, сигналів) — з опції `logins` (`{ owner, auth, runtime, signals }`), без неї — зі змінних `SIMETRA_{OWNER,AUTH,RUNTIME,SIGNALS}_DEV_PASSWORD`, які пише `db-dev` шаблону; брак пароля — `testing.login-missing`. Ролі кластера вже є (`db:setup` розробника, #502); кроку `roles` функція не робить — `roles` відмовляє `roles.shared-cluster` на кластері з базою розробника. Кроки: `CREATE DATABASE <шаблон з тегом> OWNER simetra_owner TEMPLATE <шаблон тіні провайдера>`; одразу — ознака бази розробника на новій базі; гранти `CONNECT` входам рантайму, ідентичності й сигналів; кожен наступний пул до першого запису проходить перевірку нової бази; кожна схема ролі auth з `POSTGRES_AUTH_SCHEMAS` (`simetra/schema`; нині `better_auth` і `agent_oauth`) з власником `simetra_auth` — той самий перелік, що створює `roles`; міграція схеми Better Auth (лише в `better_auth`) інстансом фабрики на пулі входу ідентичності; адресні гранти ідентичності; застосування моделі `project` рушієм designer від входу власника `simetra_owner`; `ALTER DATABASE … IS_TEMPLATE true ALLOW_CONNECTIONS false`. Повертає `{ name, drop() }`; `drop()` знімає `IS_TEMPLATE` і видаляє базу. Тег не тієї форми — `testing.invalid-tag` (і в `createRunDatabase`); метадані не компілюються, план відмовлено чи застосування не закомічено — `testing.apply-failed` |
| `createRunDatabase({ adminUrl, template, tag?, logins? })` | паролі ролей — як у `prepareRunTemplate` (`logins` чи `SIMETRA_*_DEV_PASSWORD`); `urls` у результаті — DSN чотирьох ролей до бази прогону. `CREATE DATABASE <ім'я з тегом> OWNER simetra_owner TEMPLATE <шаблон прогону>`; одразу — ознака бази розробника на копії (налаштування бази `TEMPLATE` не копіює); гранти `CONNECT` трьом входам. Копія без застосованого стану (`simetra.applied_snapshot_hash()` порожній на копії) — `testing.template-not-applied`, копію видалено. Повертає `{ name, urls, drop() }`; `drop()` завершує з'єднання й видаляє базу — гранти `CONNECT` зникають разом із нею |
| `createTestUser(db, { auth, email, password?, name? })` | обліковий запис з `emailVerified: true` інстансом фабрики, без відкритого шляху `/sign-up`: користувача й обліковий запис пароля пише ядро `writeAccount` (ADR-0180) однією транзакцією адаптера бази (`internalAdapter.createUser` за `user.validateUserInfo` вимагає контексту endpoint-а, який вхід без імпорту Better Auth не відкриє; тож хуки створення застосунку для тестового користувача не виконуються); провізія дає рядок «Користувачів». Повертає `{ id, email, password }` |
| `createTestRuntime({ db, catalog, objectModules? })` | `createCommandRuntime` на пулі входу рантайму; повертає `{ runtime, as, close() }`: `as(user)` дає `{ run, read, workspaces }` з claims `{ sub, is_anonymous: false }` (`sub` — id користувача нижнім регістром), `close()` закриває пул до `drop()` бази. Операції — у процесі, без CLI й HTTP |
| `addMember(db, { project, scopeKind, scope, user, values?, roles })` | учасник в обхід запрошення: від мігратора, у режимі обслуговування, одна транзакція — рядок членства (значення перевіряє той самий обхід T0, що `member` інструмента обслуговування) і призначення названих ролей рівня цього виду скоупу. `project` — тека метаданих застосованої моделі (як у `prepareRunTemplate`): дії рушія обслуговування потрібна скомпільована модель, а база прогону її не несе. Відмови рушія — `TestingError` з кодом діагностики (`maintenance.*`). Повертає id учасника |
| `createTestSession(db, { auth, user })` | сесія внутрішнім адаптером інстансу фабрики (`createSession`) й cookie: ім'я з `ctx.authCookies.sessionToken.name`, значення `encodeURIComponent(token + "." + base64(HMAC-SHA256(token, ctx.secret)))` (Web Crypto; формат звірено з `better-call` `signCookieValue`/`getSignedCookie`, доказ — `auth.api.getSession` у сценарії §5); повертає `{ cookies, cookieHeader }` (cookies — у формі `storageState` Playwright: домен — `attributes.domain` cookie сесії, без нього — хост `ctx.baseURL`; `path`, `secure`, `httpOnly`, `sameSite` — з атрибутів, `expires` — з рядка сесії; інстанс без статичного `baseURL` — `testing.auth-base-url`). Шляхів `/sign-in/*` не кличе, тож ліміт входу не витрачається й лишається увімкненим |
| `createTestMailbox({ file })` | читач скриньки: `lastMailTo(address)` (адреса без урахування регістру) і `clear()` над файлом формату скриньки (нижче) |
| `startSignalStand({ db, project, origin, labels? })` | контейнер Centrifugo; образ — той самий пін `docker/centrifugo-image.txt`, який збірка designer вбудовує сталою (тест звіряє їх); конфіг — рівно вихід генератора `centrifugoConfig`: `audience` — `centrifugo:<ім'я проєкту>` з теки метаданих `project`, `origin` — `issuer` і дозволене походження, тож токени стенд перевіряє як production (чужі `aud` чи `iss` відхиляє); ключі підпису — нові Ed25519 на кожен стенд, їхній JWKS віддає сам стенд на `127.0.0.1`; споживач outbox — вхід сигналів бази `db` (DSN лише в середовищі контейнера); `labels` — мітки контейнера (`{ ключ: значення }`; монорепо передає мітки прогону й стека, за якими контейнери бачить сторож стека), власних міток стенд не ставить; DSN сигналів має вести на базу по TCP — unix-сокет хоста з контейнера не видно (відома межа: І1 такий DSN пропускає, а контейнер, що вийшов, стенд звітує одразу, без очікування тайм-ауту готовності). Повертає `{ url, wsUrl, keys, stop() }`: `url` — HTTP-походження на `127.0.0.1`, `wsUrl` — `…/connection/websocket`, `keys` — `SigningKey[]` для `SIMETRA_SIGNALS_KEYS` host-а; `stop()` видаляє контейнер, конфіг і сервер JWKS, повтор безпечний. Потребує Docker |
| `assertLocalHost(dsn)` | рання перевірка хоста (loopback чи unix-сокет) до відкриття з'єднання (§3) |
| `assertDevelopmentDatabase(client, { database? })` | перевірка бази розробника (§3) |
| `VIEW_SELECTORS` | селектори маркерів ([огляд](2026-11-30-consumer-outside-monorepo-design.md) §5.5) |

Відома межа: інстанс фабрики будується до міграції своїх таблиць, тож Better
Auth раз на `prepareRunTemplate` пише в лог розбіжність схеми; тестова фабрика
споживача може вимкнути це через `advanced.database.validateSchema: false` чи
`logger`.

**Скринька пошти.** Формат — рядки JSON `{ to, subject, text, at }` у файлі,
шлях якого несе змінна `SIMETRA_TEST_MAIL_FILE`. Пише їх файловий транспорт
пошти шаблону `src/server/mail-file.ts`. Шаблон має підшлях імпорту
`#mail` в `imports` `package.json`: умова `simetra-e2e` веде на файловий
транспорт, `default` — на `src/server/mail.ts` застосунку; збірку з умовою
`simetra-e2e` (лише в режимі Vite `e2e`: плагін `configEnvironment` з `enforce: "post"` дописує умову до чинних умов **кожного** середовища Vite — клієнта, `ssr` і `nitro`, де збирається плагін старту, — тож збірка e2e = production + рівно `simetra-e2e`) запускає лише e2e застосунку, тож
production-збірка файлового транспорту не містить (негативний тест — пошук
його коду в production-бандлі). E2e монорепо бере той самий механізм. Процес сервера вхід
`@simetrajs/designer/testing` не імпортує; читає скриньку лише процес тесту.

## 3. База розробника

**База розробника** — база з налаштуванням `simetra.environment =
'development'` рівня бази (`pg_db_role_setting`, `setrole = 0`, поточна база)
і хостом loopback чи unix-сокетом. Перевірку робить сама база на з'єднанні,
яким функція потім пише: `current_setting` не годиться, бо його підробляє
`options=-c` у DSN. Одна реалізація — `assertDevelopmentDatabase(client, { database? })`: без
`database` — поточна база з'єднання, з `database` — названа база за спільним
каталогом; запит ознаки — одна стала `DEVELOPMENT_DATABASE_SQL` з
`simetra/schema`. `assertLocalHost(dsn)` — рання перевірка хоста до з'єднання.
Запобіжник даних designer (`packages/designer/src/io/data.ts`) кличе обидві
функції й зберігає свої коди `not-local`, `not-development`. Скрипти шаблону
(`dev-user`, `seed`, `db-setup`) кличуть ту саму реалізацію через підкоманду
CLI `simetra dev-check` (DSN — у `SIMETRA_DATABASE_URL`; `--host-only` — лише
хост, для `db-setup`, де ознаки ще немає); відмова — ненульовий код виходу з
`testing.not-development` чи `testing.not-local` у stderr. Рушій apply і
`runRightsMaintenance` відкривають власні пули, тож вхід обгортає
`ApplyDatabase`: `transaction` спершу виконує запит ознаки на тій самій
транзакції й лише тоді кличе тіло; обгортка — на `writer` і на порті
`runRightsMaintenance`, а `reader` і `scratch` (не пишуть у ціль) лишаються без
неї. Відмова — `testing.not-development`.

Відома межа: скрипти шаблону перевіряють базу окремим з'єднанням CLI; межа —
loopback і той самий DSN.

Яку базу перевіряє кожна функція:

| Функція | База перевірки |
| --- | --- |
| `prepareRunTemplate`, `createRunDatabase` | база обслуговування за `adminUrl` (на стеку розробника — `postgres`, ознаку ставить `pnpm db:pg:start` з `docker/postgres-stack/dev-environment.sql`; на стеку споживача ознаку ставить `db-dev.mjs up` шаблону) до `CREATE DATABASE`; після нього — нова база на кожному пулі, яким функція пише; `createRunDatabase` — ще й шаблон, з бази обслуговування за спільним каталогом (`pg_db_role_setting` з `pg_database` за іменем шаблону): до шаблону з `ALLOW_CONNECTIONS false` не під'єднатися |
| `createTestUser`, `createTestSession` | база `db` на з'єднанні пулу входу ідентичності, на якому функція будує інстанс фабрики |
| `createTestRuntime`, `startSignalStand` | база `db` до створення рантайму чи запуску споживача outbox (споживач видаляє доставлені рядки outbox — у чужій базі він крав би сигнали) |
| `addMember` | база `db` на з'єднанні мігратора |

## 4. Що заборонено в production і як

1. **База.** Кожна функція з §3 до першого запису чи запуску проходить
   перевірку своєї бази.
2. **Імпорт.** Production-код шаблону вхід не імпортує — правило лінту
   шаблону (тестові входи не імпортуються з `src/`) з негативним тестом;
   тести споживача імпортують.
3. **Процес.** Модуль кидає `testing.production` під час імпорту, коли
   `process.env.NODE_ENV === "production"`.
4. **Схема.** Обхід запрошення — звичайні записи режиму обслуговування від
   мігратора (режим база вмикає лише власнику функцій прав,
   [Адміністрування прав](../../architecture/rights-administration.md) «Обслуговування під мігратором»); функції «додати учасника» в
   схемі бази немає, тож у production-базі нічого кликати.

## 5. Сценарій пакування

`pnpm test:packaging` у сторонній теці: `prepareRunTemplate`, база на прогін,
два користувачі, створення тенанта першим через `as(a).run`, `addMember`
другого з роллю, читання другим, сесія, яку `auth.api.getSession` приймає,
лист у скриньці, `drop()`. Негативні: імпорт із `src/` шаблону — помилка
лінту; імпорт за `NODE_ENV=production` — `testing.production`; кожна функція
§3 на базі без ознаки — `testing.not-development`; фабрика `auth`, чий
інстанс тримає не переданий пул (`auth.options.database`), — `testing.auth-pool`.

## 6. Безпека

Заборони production — чотири незалежні шари §4: перевірка бази на з'єднанні,
яким функція пише (§3), лінт шаблону, відмова імпорту за
`NODE_ENV=production`, обхід запрошення лише записами режиму обслуговування.
Інстанс Better Auth будує сам вхід на пулі перевіреної бази, тож обліковий
запис чи сесію не створити в іншій базі.
