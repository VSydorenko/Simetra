# Моніторинг залежностей

Тут записано, де Simetra обходить, закріплює чи стереже поведінку сторонньої
залежності: дефект і наш обхід, upstream-issue, умова зняття обходу й що
звіряти на оновленні. Правило піна й портів — [CONTRIBUTING](../CONTRIBUTING.md)
§ "Dependencies"; тут — лише живі особливості.

Востаннє звірено: 2026-11-04.

## Як користуватися

**Моніторинг issue.** Для кожного запису з upstream-issue перевіряйте
відповіді й статус. 🔴 Статус issue — не доказ фікса: обхід знімають лише
тоді, коли червоніє його контрольний тест на новій версії, а не тоді, коли
issue закрили.

**Оновлення пакета** — це підняти версію плюс ревізія дельти:

1. Базова лінія до змін: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm test`
   і `pnpm test:db:pg` — інакше не відрізнити «зламало оновлення» від «було зламано».
2. Прочитати дельту, не всю історію: журнал змін у встановленому пакеті →
   GitHub Releases → diff `.d.ts` між версіями.
3. Звірити кожен запис цього файлу для пакета: що перевірити, чи не
   почервонів контрольний тест, чи не змінився розпізнаваний текст.
4. Окремо шукати мовчазні ламання: нові чи зниклі пакети в diff
   `pnpm-lock.yaml`, `deprecat|will be removed` у виводі тестів.
5. Кандидат зі змін реліз-нот приймається лише з конкретним місцем у нашому
   коді; запис тут оновлюється тим самим комітом.

## pg-delta — двигун схеми

Альфа, точний пін у `packages/designer/package.json`, лише за портом
`SchemaEngine` (`packages/simetra/src/schema/engine/port.ts`); адаптер —
`packages/designer/src/schema-engine/pg-delta/`. Пакет не патчимо (ні
`pnpm patch`, ні копії коду).

### Порядок колонок у плані з порожньої бази

- **Дефект.** Колонку, DEFAULT якої викликає функцію користувача, двигун
  додає окремим `ADD COLUMN` після решти колонок таблиці: Postgres виконує
  функцію під час додавання, а вона може читати пізнішу колонку. Копія доказу
  тоді має інший порядок колонок, ніж ціль. Згенеровану колонку й колонку
  типу, створеного тим самим планом, двигун з 1.0.0-alpha.60 тримає на місці
  сам.
- **Upstream:** [supabase/pg-toolbelt#518](https://github.com/supabase/pg-toolbelt/issues/518)
  (наш коментар з аналізом планувальника —
  [#518, коментар](https://github.com/supabase/pg-toolbelt/issues/518#issuecomment-6246926553));
  реліз-ноти alpha.60 називають цей випадок невиправленим навмисно.
- **Обхід.** `withColumnOrder` (`pg-delta/column-order.ts`) додає ребра
  `c[k+1] → c[k]` між сусідніми колонками лише тих нових таблиць, де DEFAULT
  якоїсь колонки залежить від функції; `cloneAndRun` (`pg-delta/adapter.ts`)
  планує копію над ними. Таблиця, де ребра дали б цикл (посилання вперед,
  DEFAULT чи CHECK домену з функцією, що читає пізнішу колонку, перехресні
  нові таблиці), ребер не дістає — чесний `plan.clone-mismatch`.
- **Умова зняття.** Контрольні тести двигуна
  `the engine alone orders …` (`packages/designer/src/schema-engine/__tests__/column-order.test.ts`)
  фіксують, що двигун робить сам для кожного випадку обходу. Коли рядок
  «DEFAULT calls a user function» почервоніє (двигун тримає порядок),
  прибрати `withColumnOrder` разом із тестами. Почервонілий інший рядок
  означає регресію двигуна — тоді розширити звуження.

### Ідентичність версії двигуна

- `IDENTITY.version` у `pg-delta/adapter.ts` записана вручну: пакет не
  експортує свій `package.json`, а його `ENGINE_VERSION` — версія формату плану.
  Те саме значення — у тестах, що пінять ідентичність артефакту.
- **На оновленні:** спершу змінити `IDENTITY.version`, потім тести.
  Рівність встановленому пакету тримає `engine-identity.test.ts`.

### Стережі, що навмисно червоніють на зміні двигуна

- **Керування транзакцією витягу.** Двигун відкриває `BEGIN` і ставить
  `SET LOCAL search_path = pg_catalog`; `savepoint-pool.ts` перетворює це на
  `SAVEPOINT` і робить `ROLLBACK TO` + `RELEASE`. Тест «rewrites exactly the
  engine's control statements» (`savepoint-extract.db.test.ts`) пінить
  послідовність операторів поточної версії: зміна — через архітектора.
- **`search_path` витягу.** `routine-volatility.ts` дублює
  `SEARCH_PATH_STATEMENT` двигуна (пакет його не експортує) і покладається на
  те, що `pg_get_functiondef` не друкує `VOLATILE`. Звірити обидва.
- **Порожній `search_path` дефініцій** (`map-definitions.ts`): ціль поза
  `pg_catalog` завжди кваліфікована.
- **Невідомі властивості.** Невідомий ключ payload у мапері — гучна помилка
  (`map-tables.ts`); партиції (`partitionKey`, `partitionBound`, індекс-партиція)
  — `engine.unrepresentable`.
- **Повнота контракту.** Таблиці фактів і ребер (`census-facts.ts`,
  `fingerprint-coverage.ts`) — новий вид факту чи ребра ламає typecheck або
  DB-тест на багатому каталозі; невідомий `SET` у преамбулі —
  `engine.preamble-unknown` (`ENGINE_PREAMBLE_ALLOWED`, `port.ts`); переліки
  схем і розширень провайдера (`PROVIDER_SCHEMAS` у T0,
  `schema/engine/provider/presets.ts`) тримають тести адаптера.

### Під наглядом

- Помітна частка часу плану — CPU двигуна на повних витягах каталогу
  (кандидат — [#185](https://github.com/VSydorenko/Simetra/issues/185)).

## `libpg-query` і `@libpg-query/parser` — парсер SQL

Точні піни в `packages/simetra/package.json`; мажор 17 = Postgres 17.
`loadSqlParser` (`packages/simetra/src/compiler/sql/parse.ts`) кешує
ініціалізацію WASM, невдалу — ні. Порожній текст парсер відхиляє винятком без
деталей; зміщення — індекси UTF-16. `@libpg-query/parser` дає
`parsePlPgSQL` (`packages/simetra/src/compiler/sql/plpgsql.ts`), якого
`libpg-query` 17 не має; з мажором 18 обидва API — в одному пакеті. Мажор 18 —
граматика Postgres 18: оновлюється разом із мажором сервера, а не окремо
(перехід — [#164](https://github.com/VSydorenko/Simetra/issues/164)).
⚠️ Звірити розбіжність версії з картою перевикористання
(`docs/research/stack/reuse-map-2026-09.md`).

## TypeScript 7 і typescript-eslint

`tsc` — TypeScript 7 (нативний, пакет `@typescript/native`); пакет `typescript`
— аліас на TypeScript 6, бо typescript-eslint потребує JS API TS 6. Умова
зняття аліаса: мажор typescript-eslint, що працює з JS API TS 7.

## `better-auth` і `kysely` — точні піни

`better-auth` 1.7.12 — рантайм-залежність шаблону
(`packages/create-simetra-app/template/package.json`) і `devDependencies` пакетів
`simetra`, `@simetrajs/designer` і `create-simetra-app`; усі піни оновлюють разом,
збіг тримає група версій syncpack. `kysely` — лише `devDependencies` пакета `simetra`: найновіша версія
в межах `^0.28.17 || ^0.29`, опублікована щонайменше за 14 днів до піна. У `simetra`
обидві потрібні DB-тестам стека `postgres`: хелпер
`packages/simetra/test/db/better-auth.ts` запускає міграцію Better Auth, щоб
перевірити колонки джерела подій `better_auth.user`. Production-джерела пакетів їх не імпортують (лінт-зони `packages/simetra/eslint.tier-zones.js`
і `packages/designer/eslint.zones.js`) і тарболи не оголошують (гейт пакування).
Міграція йде без `schemaName`: з ним Better Auth шле `CREATE SCHEMA IF NOT EXISTS`,
а Postgres перевіряє `CREATE` на базі раніше за `IF NOT EXISTS`. На оновленні —
звірити `getMigrations`, порядок колонок `user` з `PROVIDER_EVENT_SOURCES`,
поведінку `search_path` і перелік дій `ValidateUserInfoAction`: охоронець прив'язки
шаблону (`server/auth.ts`) судить їх поіменно, а невідому відмовляє; нова дія
дає помилку типу.

## `centrifuge` — клієнт Centrifugo

Точний пін (`centrifuge` 5.8.0, ліцензія MIT — `LICENSE` репозиторію
`centrifugal/centrifuge-js`) у двох місцях: `devDependencies` пакета `simetra`
і `dependencies` шаблону `packages/create-simetra-app/template/package.json`.
Збіг тримає група версій syncpack «centrifuge — точний пін шаблону збігається
з dev-піном simetra» (`.syncpackrc.json`): оновлюють обидва піни разом, а також
`docker/centrifugo-image.txt`; після оновлення — гейт БД і e2e `signals.spec`.
Dev-клієнт потрібен гейту доставки сигналу на стенді (`packages/simetra/test/db/signal-stand.ts`,
`packages/designer/src/__tests__/signal-delivery.support.ts`): клієнт
WebSocket Node з токенами порту `simetra/server/signals`. Production-джерела
його не імпортують (клієнт шаблону — окремий споживач). Скрипт збирання `protobufjs` вимкнено (`allowBuilds` у
`pnpm-workspace.yaml`): гейт іде транспортом JSON. Коди відмов, які гейт
закріплює (3500, 3501, 109, 2501), і відновлення (`recovered`) — поведінка
пари SDK і піну образу Centrifugo (`docker/centrifugo-image.txt`): на оновленні будь-якого з них — звірити
кейси гейта.

## `@base-ui/react` і `lucide-react` — примітиви інтерфейсу

Необов'язкові peer пакета `simetra` (ADR-0196); точні піни в його
`devDependencies` і в `dependencies` шаблону, збіг тримають групи версій
syncpack. Імпортуються лише входи з `T5_IMPORTS`
(`packages/simetra/eslint.tier-zones.js`); іконки беруться поіменно — це
домовленість, лінт її не тримає.

На оновленні Base UI звірити: вимкнена кнопка з `focusableWhenDisabled` лишає
фокус і не надсилає форму (`packages/simetra/src/ui/primitives/__tests__/button.test.ts`).

## `oidc-provider` і `srvx` — сервер авторизації агентів

`oidc-provider` 9.12.2 і `srvx` 1.0.8 — точні необов'язкові peer (і
`devDependencies`) пакета `simetra` (`packages/simetra/package.json`) та прямі
залежності шаблону (`packages/create-simetra-app/template/package.json`); піни
піднімаються разом. Сервер авторизації агентів (спека П4-F §5.4) —
`packages/simetra/src/shell/agent-oauth/`. CIMD у бібліотеці експериментальний
(`features.clientIdMetadataDocument`, `ack: "draft-02"`): оновлення
`oidc-provider` — окрема зміна з тестами F4
(`packages/simetra/src/shell/agent-oauth/__tests__/`; host-а —
`template/test/agent-oauth-*.test.ts`).

На оновленні звірити:

- **Порядок вживання й ресурсу.** Код (`consumeGrantSource`,
  `lib/actions/grants/authorization_code.js`) і токен оновлення
  (`refreshToken.consume()`, `lib/actions/grants/refresh_token.js`)
  вживаються раніше, ніж `resolveResource` розв'язує ресурс. Тому перевірка
  `resource` на `/token` стоїть у ядрі до бібліотеки (`request-guard.ts`).
  Стережуть тести «/token resource checked before the library»
  (`agent-oauth-flows.db.test.ts`).
- **Межа тіла `/token`.** Перевірка `resource` читає тіло не більше 56 КБ —
  стільки ж, скільки бібліотека (`lib/shared/selective_body.js`). Звірити, що
  межі збігаються. Стережуть тести «/token body limit» і «the real library parses
  a /token body of exactly the limit» (`agent-oauth-mount.test.ts`).
- **Адреса клієнта.** `ctx.ip` читає лише `deviceInfo` device flow
  (`lib/helpers/defaults.js`), а device flow вимкнений, тож ядро адреси клієнта
  не передає. Звірити, що інший код бібліотеки `ctx.ip` не читає.
- **Шляхи.** Маршрутизатор бібліотеки (`lib/helpers/router.js`) зіставляє шлях
  не дослівно, а ядро віддає бібліотеці лише точні шляхи з `paths.ts`. Звірити
  перелік із маршрутами бібліотеки. Стереже «the core over the real library
  refuses a path its router would accept» (`agent-oauth-mount.test.ts`).
- **Вживання читанням до запису.** Бібліотека перевіряє `consumed` читанням,
  атомарність дає адаптер (`store.ts`). Стереже тест паралельних оновлень
  (`agent-oauth-flows.db.test.ts`).
- **Адреси кінцевих точок.** `urlFor` (`lib/helpers/oidc_context.js`) будує їх
  з `ctx.href`, тобто з `Host` і `X-Forwarded-*`, тому ядро закріплює запит за
  `origin`, переданим `createAgentOauth`. Стереже «host pinning over the real
  library» (`agent-oauth-mount.test.ts`).
- **Порт loopback.** `#redirectAllowed` (`lib/models/client.js`) ігнорує порт
  лише для `native` loopback. Стереже тест Claude Code (`agent-oauth-cimd.db.test.ts`).
- **Ім'я й `ack` CIMD.** Вони в `lib/helpers/features.js` (`EXPERIMENTS`).
- **Типи.** Бібліотека власних типів не має; локальний
  `oidc-provider.d.ts` описує лише те, чим користується ядро. Звірити його з
  новою версією; у публічні `.d.ts` пакета він не потрапляє.
- **`srvx`: `toFetchHandler`** (`srvx/node`). Будує Node-обгортки над
  веб-`Request` без `runtime`. Звірити, що `Host` проходить, а сокет не
  `encrypted`.

## Драйвер `pg`

`TRANSPORT_MESSAGE` (`packages/designer/src/schema-engine/apply-database.ts`)
розпізнає транспортні збої за текстом помилки драйвера. На оновленні `pg` —
звірити тексти.
