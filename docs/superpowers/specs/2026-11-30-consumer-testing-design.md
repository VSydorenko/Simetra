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

- **Пакування.** Блок додає designer першу мапу `exports` (`"./testing"`;
  CLI лишається в `bin`), другий вхід збірки з декларацій типів і перевірку
  пакета (`publint`, `attw`) у `pnpm test:packaging`.
- **Better Auth — не залежність входу.** Функції, яким потрібна
  ідентичність, беруть **фабрику** `auth: (pool: pg.Pool) => <інстанс Better
  Auth застосунку>` і будують інстанс самі — на пулі входу ідентичності тієї
  бази, яку вже перевірено (§3); інстанс, що тримає не переданий пул
  (`auth.options.database`) чи має `secondaryStorage` без
  `session.storeSessionInDatabase` (сесія пішла б у зовнішнє сховище), —
  відмова `testing.auth-pool`. Поверхня — `auth.$context`
  (`runMigrations`, `internalAdapter`, `password.hash`, `secret`); точні
  методи план звіряє з піном шаблону.
- **Операції від імені користувача** — рантайм `simetra/server`
  (`createCommandRuntime`), якому вхід передає пул входу рантайму.

## 2. API

| Функція | Що робить |
| --- | --- |
| `prepareRunTemplate({ adminUrl, project, auth })` | раз на прогін (`globalSetup`). Ролі кластера вже є (`db:setup` розробника, #502); кроку `roles` функція не робить — `roles` відмовляє `roles.shared-cluster` на кластері з базою розробника. Кроки: `CREATE DATABASE <шаблон з тегом> OWNER simetra_owner TEMPLATE <шаблон тіні провайдера>`; одразу — ознака бази розробника на новій базі; гранти `CONNECT` входам рантайму, ідентичності й сигналів; кожен наступний пул до першого запису проходить перевірку нової бази; `CREATE SCHEMA better_auth AUTHORIZATION simetra_auth`; міграція схеми Better Auth інстансом фабрики на пулі входу ідентичності; адресні гранти ідентичності; застосування моделі `project` рушієм designer від входу власника `simetra_owner`; `ALTER DATABASE … IS_TEMPLATE true ALLOW_CONNECTIONS false`. Повертає `{ name, drop() }`; `drop()` знімає `IS_TEMPLATE` і видаляє базу |
| `createRunDatabase({ adminUrl, template, tag? })` | `CREATE DATABASE <ім'я з тегом> OWNER simetra_owner TEMPLATE <шаблон прогону>`; одразу — ознака бази розробника на копії (налаштування бази `TEMPLATE` не копіює); гранти `CONNECT` трьом входам. Копія без застосованого стану (`simetra.applied_snapshot_hash()` порожній на копії) — `testing.template-not-applied`, копію видалено. Повертає `{ name, urls, drop() }`; `drop()` завершує з'єднання й видаляє базу — гранти `CONNECT` зникають разом із нею |
| `createTestUser(db, { auth, email, password?, name? })` | обліковий запис з `emailVerified: true` внутрішнім адаптером інстансу фабрики, без відкритого шляху `/sign-up`; провізія дає рядок «Користувачів». Повертає `{ id, email, password }` |
| `createTestRuntime({ db, catalog, objectModules? })` | `createCommandRuntime` на пулі входу рантайму; `as(user)` дає `{ run, read, workspaces }` з claims `{ sub, is_anonymous: false }`. Операції — у процесі, без CLI й HTTP |
| `addMember(db, { scopeKind, scope, user, values?, roles })` | учасник в обхід запрошення: від мігратора, у режимі обслуговування, одна транзакція — рядок членства (значення перевіряє той самий обхід T0, що `member` інструмента обслуговування) і призначення названих ролей рівня цього виду скоупу. Повертає id учасника |
| `createTestSession(db, { auth, user })` | сесія внутрішнім адаптером інстансу фабрики й cookie, підписана його секретом (формат підпису — unverified); повертає `{ cookies, cookieHeader }` (cookies — у формі `storageState` Playwright). Шляхів `/sign-in/*` не кличе, тож ліміт входу не витрачається й лишається увімкненим |
| `createTestMailbox({ file })` | читач скриньки: `lastMailTo(address)` (адреса без урахування регістру) і `clear()` над файлом формату скриньки (нижче) |
| `startSignalStand({ db })` | контейнер Centrifugo; образ — той самий пін `docker/centrifugo-image.txt`, який збірка designer вбудовує сталою (тест звіряє їх); ключі підпису — нові на кожен стенд; споживач outbox — вхід сигналів. Повертає `{ url, wsUrl, keys, stop() }`. Потребує Docker |
| `assertDevelopmentDatabase(client, { database? })` | перевірка бази розробника (§3) |
| `VIEW_SELECTORS` | селектори маркерів ([огляд](2026-11-30-consumer-outside-monorepo-design.md) §5.5) |

**Скринька пошти.** Формат — рядки JSON `{ to, subject, text, at }` у файлі,
шлях якого несе змінна `SIMETRA_TEST_MAIL_FILE`. Пише їх файловий транспорт
пошти шаблону `src/server/mail-file.ts`. Блок Т1 додає шаблону підшлях імпорту
`#mail` в `imports` `package.json`: умова `simetra-e2e` веде на файловий
транспорт, `default` — на `src/server/mail.ts` застосунку; збірку з умовою
`simetra-e2e` (`resolve.conditions` Vite; підтримку умови піном Vite і TanStack Start —
unverified) запускає лише e2e застосунку, тож
production-збірка файлового транспорту не містить (негативний тест — пошук
його коду в production-бандлі). Цей механізм заміняє копію шаблону з
підмінним `mail.ts` у e2e монорепо. Процес сервера вхід
`@simetrajs/designer/testing` не імпортує; читає скриньку лише процес тесту.

## 3. База розробника

**База розробника** — база з налаштуванням `simetra.environment =
'development'` рівня бази (`pg_db_role_setting`, `setrole = 0`, поточна база)
і хостом loopback чи unix-сокетом. Перевірку робить сама база на з'єднанні,
яким функція потім пише: `current_setting` не годиться, бо його підробляє
`options=-c` у DSN. Одна реалізація — `assertDevelopmentDatabase(client, { database? })`: без
`database` — поточна база з'єднання, з `database` — названа база за спільним
каталогом; запобіжник
даних designer (`packages/designer/src/io/data.ts`) і скрипти шаблону, що
кличуть копію `dev-guard.mjs` (`dev-user`, `seed`, `db-setup`), беруть її.
Відмова — `testing.not-development`.

Яку базу перевіряє кожна функція:

| Функція | База перевірки |
| --- | --- |
| `prepareRunTemplate`, `createRunDatabase` | база обслуговування за `adminUrl` (на стеку розробника — `postgres`, ознаку ставить `pnpm db:pg:start` з `docker/postgres-stack/dev-environment.sql`; на стеку споживача — #503) до `CREATE DATABASE`; після нього — нова база на кожному пулі, яким функція пише; `createRunDatabase` — ще й шаблон, з бази обслуговування за спільним каталогом (`pg_db_role_setting` з `pg_database` за іменем шаблону): до шаблону з `ALLOW_CONNECTIONS false` не під'єднатися |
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
   [спека прав](2026-10-17-rights-design.md) §7); функції «додати учасника» в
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
