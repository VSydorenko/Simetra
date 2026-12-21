# Шаблон host-а

Шаблон host-а — застосунок TanStack Start у
`packages/create-simetra-app/template/`, який споживач копіює. Він з'єднує
рантайм команд T3 з HTTP: серверний entry, одна Server Function даних, сесія Better
Auth, маршрути сигналів, SSR з рантаймом даних на запит. Безпеку даних тримає
база (RLS під claims сесії); host відповідає за справжність claims і за
власне походження запиту. Терміни — [глосарій](../GLOSSARY.md) «Інтерфейс і
host». Рішення й причини:

- [ADR-0089](../adr/0089-host-template-package-and-session.md) — пакет шаблону, справжня dev-сесія, два шляхи транспорту, межа тіла на entry, оракул поза шаблоном;
- [ADR-0062](../adr/0062-identity-provider-as-preset.md) — ідентичність `postgres` — Better Auth, claims формує host;
- [ADR-0087](../adr/0087-postgres-profile-roles.md) — плагін `anonymous` увімкнено за профілем, екрана гостя немає;
- [ADR-0074](../adr/0074-session-scoped-core-no-server-cache.md) — SSR — рантайм даних на запит; розрив сесії — виняток безпеки;
- [ADR-0088](../adr/0088-centrifugo-namespaces-tokens-port.md) — токени сигналів видає host через порт, JWKS публікує host;
- [ADR-0122](../adr/0122-app-client-every-user-own-sign-in-methods.md) — способи входу й самореєстрація — налаштування host-а.

Хости сторінки (T5) і маршрути T6 — [П4-D](../superpowers/specs/2026-11-08-p4-d-hosts-design.md) §5–§6; вхід кодом, OAuth, запрошення й самореєстрація — [спека публічної частини](../superpowers/specs/2026-11-25-public-app-part-design.md) §5.5.

## Будова

| Частина | Де (`template/src/`) |
| --- | --- |
| серверний entry: адреса клієнта, межа тіла, заголовки; вхід агента й OAuth перед Start | `server.ts` |
| відмови старту | `server/config.ts`, `start-checks.ts`, `startup-plugin.ts` |
| зв'язування рантайму команд: пул `simetra_runtime`, `createCommandRuntime`, `createDataHandler` | `server/runtime.ts` |
| вартовий запиту й транспорт даних (`dataFn`, `ssrTransport`) | `server/request-guard.ts`, `data-fn.ts`, `data-request.ts`, `ssr-transport.ts` |
| сесія: конфіг Better Auth, `verifySession`, читання сесії для SSR | `server/auth.ts`, `auth-db.ts`, `session.ts` |
| сигнали: маршрути токенів і JWKS, клієнт токенів | `server/signal-routes.ts`, `routes/simetra/signals/`, `signal-tokens-client.ts` |
| SSR і клієнт: роутер, область host-а, `RuntimeHolder`, видимість, шина вкладок | `router.tsx`, `host-scope.ts`, `host-session.ts`, `visibility.ts`, `tab-bus.ts` |

Ціль збірки — Nitro `node-server`; демо host знає лише через `demo-config.ts`;
шов інструментування — порожній модуль `#instrument`. `template/` не залежить
від `test-host` і `simetra/*/testing`; e2e — у `packages/create-simetra-app/e2e/`.

**Відмови старту.** Плагін Nitro `startupPlugin` і верхній рівень `server.ts`
синхронно перевіряють канонічне `SIMETRA_APP_ORIGIN`, `BETTER_AUTH_SECRET` у
production, ключі входу агента, налаштування входу (`assertAuthStartable`) і
пару `SIMETRA_SIGNALS_URL` / `SIMETRA_SIGNALS_KEYS` (обидві або жодної).
Плагін потрібен, бо production Nitro вантажить entry лише першим запитом;
ротація без зрілого ключа — попередження ([Реалтайм](realtime.md) «Токени»).

## Серверний entry

`createEntryFetch` (`server.ts`) обгортає обробник Start:

- **Адреса клієнта.** Вхідний `x-simetra-client-ip` стирається завжди; власне
  значення — із сокета чи заголовка довіреного проксі за
  `SIMETRA_CLIENT_IP_SOURCE`. Його читає ліміт спроб Better Auth: без адреси
  лічильник був би один на всіх.
- **`requestId` межі.** Entry створює UUID на кожен запит до межі тіла й
  кладе його у внутрішній заголовок `x-simetra-request-id`; значення клієнта
  стирається завжди. Заголовок читає лише модуль доступу `server/request-context.ts`
  (`requestContextOf`): `CallContext` з `requestId` і вхідним `traceparent`;
  без заголовка — свіжий UUID. Маршрут даних передає контекст обробнику T3;
  MCP бере `requestIdOf`; сигнали й запрошення кличуть `runtime.withRequest`.
  Транспорт SSR контексту не передає: обробник створює свій UUID.
- **`Request-Id`** стоїть на кожній неасетній відповіді. Власну відмову entry,
  зокрема 413, і заголовок, і тіло несуть з тим самим `requestId`.
- **Межа тіла** (`limitBody`) діє на кожен не-`GET`/`HEAD` запит, шлях не
  впливає: `Content-Length` понад `PAYLOAD_MAX_BYTES`, `Content-Encoding` не
  `identity` чи потік-лічильник на межі — HTTP 413, `command.invalid` з
  `reason: payload-too-large`. Тіло наперед не читається; стан лічильника entry
  звіряє й після виклику Start, бо Start може проковтнути виняток читання.
- **Заголовки** неасетної відповіді: `Cache-Control: no-store`, HTML —
  `private, no-store` і `Vary: Cookie`; `nosniff`, `Referrer-Policy:
  same-origin`, `frame-ancestors 'none'`; успішний вихід — `Clear-Site-Data:
  "cache"`.

## Server Function даних

`dataFn` (`POST`) — транспорт рантайму даних у браузері; кроки — у `handleDataRequest`
(окремо, щоб `auth`, пул і каталог не потрапили в клієнтський пакет):

1. вартовий `guardRequest`: походження з `Sec-Fetch-Site`, `Origin` і
   `SIMETRA_APP_ORIGIN` (ніколи з `Host` чи `X-Forwarded-*`), відмова —
   `command.forbidden` `origin` ще до `getSession`, яка може продовжити сесію
   записом і `Set-Cookie`; далі `verifySession`, `null` чи анонім —
   `command.unauthenticated`;
2. обробник T3 ([Читання даних](data-read.md) «Конверт і обробник»);
3. виняток вартового (до обробника) — `command.internal` без тексту, оригінал —
   у журнал.

**Доля запису на маршрутах** ([спека журналу, частина «Сервер»](../superpowers/specs/2026-12-18-tech-journal-server-design.md)
§5.3). Відмова вартового над конвертом запису — `fate: "not_applied"`, тією
самою функцією модуля долі T3: до обробника запит не дійшов. Виняток після
передачі запиту обробнику конвертом не стає, а кидається далі: клієнт бачить
«відповіді немає» й читає її як `unknown`. Правило одне для всіх запитів: читання в цьому випадку теж бачить «відповіді немає», тож отримує `command.unavailable` транспорту, а не `command.internal`. Маршрут запрошень передає `fate`
відповіді `acceptInvitation`, а клієнт шаблону (`accept-invitation.ts`,
`AcceptResult`) його несе; виняток транспорту — `unknown`.

Голу відмову 403 CSRF-фільтра Start клієнтський транспорт перекладає в ту саму
відмову `origin` (`withStartRefusal`); доказу етапу, на якому відмовив Start,
немає, тож для запису відмова несе явне `fate: "unknown"`, читання — без поля.
Текст помилки клієнту не йде: читання
сесії ловить виняток і дає `null`, помилки збігів роутера до `dehydrate`
стають помилками з одним кодом (`sanitizeMatchErrors`), корінь показує лише код.

## Сесія й claims

Конфіг Better Auth — `authOptions` (`server/auth.ts`); база — пул ролі
`simetra_auth` з `search_path=better_auth`, без `schemaName`.

- Паролем не реєструється ніхто; запис з `emailVerified !== true` не створює
  жоден спосіб; способи входу й `signUp` — env (`authSettings`).
- Відкриті лише `OPEN_AUTH_PATHS` і `PARAM_AUTH_PATHS`; решту маршрутів ядра й
  плагінів (`getEndpoints` з тими самими опціями) закриває `disabledPaths`,
  тож новий маршрут бібліотеки закривається сам, а `/sign-in/anonymous` закритий.
- `session.cookieCache` вимкнено (відкликана сесія не живе до кінця кешу);
  ліміт спроб — у базі; cookie — `HttpOnly`, `SameSite=Lax`, `Secure` для `https`.

**Claims** (`createVerifySession`): без сесії — `null`; інакше `{ sub,
is_anonymous }`, `sub` — UUID нижнім регістром, `is_anonymous` — завжди
булеве. Claims будуються на кожен запит, тож недійсність користувача діє з
наступного. Роль ставить T3, а не claim; `act` Better Auth не дає — його ставить
лише агентний шлях платформи. Анонімна сесія для host-а — відсутність сесії:
вартовий відмовляє, рантайму даних немає, сторінка з даними веде на вхід. T3
незалежно обирає роль запиту за `anonymousClaim` пресету і відмовляє до будь-якого
I/O, коли claim відсутній (`sessionKind`, `packages/simetra/src/server/runtime.ts`).
Службові claims (`principal_key`, `system`) host не формує — їх дають лише
методи рантайму `principalEnroll`, `principalSession` і `systemSession`.
Claims у базу T3 серіалізує одним `claimsText` (брендований `ClaimsText`), який відмовляє
службовим claims з `act`, `pin`, анонімністю чи обома ключами разом
([спека ключів](../superpowers/specs/2026-12-11-m9-principal-keys-design.md) §5.4).

**Неявна прив'язка** (Better Auth 1.7.12, `account.accountLinking` шаблон не
задає, `trustedProviders` порожній): соціальний вхід з email наявного
користувача без облікового запису цього провайдера прив'язується лише коли
email провайдера перевірений і локальний `emailVerified` — `true`, інакше
відмова; невідомий email за закритої реєстрації — відмова, користувача немає.
Код на пошту входить наявним користувачем і за закритої реєстрації. Так
входить користувач, імпортований з Supabase
([спека маршруту](../superpowers/specs/2026-12-21-supabase-postgres-route-design.md) §5.4):
без транспорту листів — Google. **Охоронець** (`user.validateUserInfo`, дія
`link-account`) відмовляє, коли користувач уже має обліковий запис того самого
`providerId`: код `oauth_provider_already_linked` і подія
`host.oauth-link-refused` без значень.

**Розробка** (`packages/create-simetra-app/template/scripts/`). Сесія
розробника — та сама сесія Better Auth; користувача заводить `dev-user.mjs`
власним екземпляром Better Auth з дозволеною реєстрацією після `simetra
dev-check` над тим самим DSN ([глосарій](../GLOSSARY.md) «База розробника»);
`db-setup.mjs` іде порядком спеки профілю `postgres` §4.2. Production-збірка
скриптів не містить.

## Маршрути сигналів

`signal-routes.ts`, під `/simetra/signals/`: `GET` JWKS на `SIGNALS_JWKS_PATH`
— без походження й сесії (його читає Centrifugo); `POST connection-token` і
`POST channel-tokens` — той самий вартовий, що й `dataFn`, потім `subject` тіла
проти `claims.sub` (розбіжність — 401 `session-changed` до гранту) і свіжий
грант `runtime.authorizeChannels` на кожен запит ([Реалтайм](realtime.md)
«Авторизація каналу», «Токени»). Статуси: 403 — походження, 401 — без сесії,
без користувача, анонім чи `session-changed`, 400 — тіло, 503 — немає ключа
підпису чи зрілого ключа, 500 — решта, без тексту винятку. Без конфігу сигналів усі три маршрути — 404, клієнт
працює без каналу. Клієнт токенів на 401 замінює `RuntimeHolder` і йде на вхід, лише
якщо `RuntimeHolder` досі тримає той самий `subject`; на 403 — лише `SignalAuthRefused`.

## Рантайм даних на сервері й у браузері

Роутер (`getRouter`) — на кожен запит; область host-а (`HostScope`) тримає
`RuntimeHolder`, банер застарілого клієнта й шину вкладок.
Сервер і клієнт розрізняє будова (`createIsomorphicFn`, `createServerOnlyFn`):
серверний транспорт і `centrifuge` у чужу збірку не потрапляють.

- **Сервер.** `beforeLoad` кореня читає сесію в процесі, без правила
  походження (запит — сама навігація). З сесією — рантайм даних суб'єкта з
  `ssrTransport`, `visible: false`, без сигналів; `RuntimeHolder` — у контексті
  роутера для loader-ів T6. Закривається на `router.serverSsr.onCleanup`, не
  після `dehydrate`. Дегідроване — знімок рантайму й адреса Centrifugo з
  оточення (одна збірка — різні розгортання); ключів клієнт не бачить.
- **Клієнт.** `hydrate` створює рантайм суб'єкта знімка через
  `holder.hydrateFrom` до першого рендера: транспорт `dataFn`, `visible:
  !document.hidden`, сигнали — лише за адресою зі знімка. Ефект кореня раз
  кличе `endHydration()`; звірку робить T4 ([Ядро даних клієнта](client-data.md)
  «Звірка сумісності й контракт сесії»). `suspend()`/`resume()` поточного
  рантайму host кличе на `visibilitychange` і `focus`, пар не рахує.
- **Зміна сесії.** Вхід і вихід замінюють рантайм через `RuntimeHolder`; вихід — після
  успіху сервера, і шина вкладок гасить рантайм того самого суб'єкта в інших
  вкладках. `command.unauthenticated` без `reason` (розрив поза вкладкою) і
  `onSessionChanged` — заміна через `RuntimeHolder` і вхід, лише коли відповідь стосується
  поточного рантайму. `onStaleClient` вмикає банер оновлення.
- **`defer`** бере `waitUntil` поточного запиту на кожен виклик.

## Журнал

Шаблон — єдиний приймач технологічного журналу процесу: події платформи й
власні події `host.*` проходять через `journal()` (`src/server/journal.ts`).
Контракт, модель OpenTelemetry і безпека — [спека «Хост»](../superpowers/specs/2026-12-18-tech-journal-host-design.md)
§5.5; правила полів — скіл `tech-journal`. Тут лише те, що оператор бачить у
шаблоні.

- **Приймач.** Без змінних експортера — один JSON-рядок на подію в stdout
  (`process.stdout.write`); з `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` чи
  `OTEL_EXPORTER_OTLP_ENDPOINT` — OTLP/HTTP JSON через `fetch`, без SDK.
  Збій приймача й експорту журнал поглинає: він не ламає запит і старт.
- **Змінні.** `SIMETRA_JOURNAL_LEVEL` (`debug`, `info`, `warn`, `error`;
  порожня — `info`) відсікає події нижчого рівня; недійсне значення
  відмовляє старт із кодом `journal.level-invalid`. Повний режим (причина
  для оператора в записі) вмикає лише `SIMETRA_JOURNAL_FULL=1`; про це
  процес пише `journal.full-mode` на старті.
- **Черга OTLP.** Обмежена, з окремою часткою для подій браузера; переповнення
  відкидає новий запис і лічиться в `journal.dropped`; пакет зі збою не
  повторюється, збій — `journal.export-failed`, щонайбільше раз на хвилину.
- **Події шаблону.** Ім'я — контракт для оператора; нове ім'я — рядок тут.
  Подія не несе значень; ім'я помилки в `attributes.error` — із закритого
  переліку журналу. Події з запиту несуть `requestId` і трасові поля з
  `contextFieldsOf`.

| Подія | Рівень | Коли |
| --- | --- | --- |
| `host.runtime-pool` | `error` | помилка пулу `simetra_runtime` |
| `host.auth-pool` | `error` | помилка пулу бази Better Auth |
| `host.session` | `error` | збій читання сесії |
| `host.data-function` | `error` | необроблений виняток Server Function даних |
| `host.data-refusal` | `info` | відмова вартового походження чи межі тіла; відповідь, не збій |
| `host.signal-tokens-unavailable` | `warn` | маршрут токенів сигналів відповів 503: див. нижче |
| `host.signal-route` | `error` | інший збій маршруту сигналів |
| `host.invitation` | `error` | збій запрошення; лише ім'я класу помилки, секрет запрошення не потрапляє й у повному режимі |
| `host.agent-oauth-revoke` | `error` | збій відкликання в OAuth агентів |
| `host.agent-oauth-sweep` | `error` | збій очищення сховища OAuth агентів |
| `host.agent-oauth-ephemeral-keys` | `warn` | див. нижче |
| `host.deferred` | `error` | збій відкладеного завдання `defer` |
| `host.signals-key` | `warn` | ключі сигналів у перехідній фазі чи з вадою (`attributes.problem`) |
| `host.route-error` | `error` | помилка збігу маршруту під SSR |
| `host.oauth-link-refused` | `warn` | охоронець прив'язки відмовив: користувач уже має обліковий запис цього провайдера (`attributes.provider_id`) |

Виклик інструмента агента — подія `agent.call` (опція `diagnostics` MCP-входу;
типово `defaultSink`).

**Ефемерні ключі agent-oauth.** Без `SIMETRA_AGENT_OAUTH_COOKIE_KEYS` і
`SIMETRA_AGENT_OAUTH_SIGNING_KEY` (розробка) процес генерує ключі сам; після
перезапуску видані токени й cookie недійсні, і клієнти ШІ мають підключитися
знову. Подія `host.agent-oauth-ephemeral-keys` — одна на процес. У
production задайте обидві змінні.

**Ключі сигналів і 503.** Маршрути токенів сигналів відповідають 503, коли
`SIMETRA_SIGNALS_KEYS` не має ключа підпису чи достатньо зрілого ключа
(`signals.no-signing-key`, `signals.no-mature-key`). Подію
`host.signals-key` видає старт, `host.signal-tokens-unavailable` — кожну
таку відповідь, із `code` причини. Штатна фаза ротації — попередження, не
помилка; правило ротації — [realtime](realtime.md) «Токени».

## Лінт споживача

Код, що володіє пулом `simetra_runtime`, — домен довіри `runCommand`; лінт
(`template/eslint.config.js`, негативні тести — `test/lint-rules.test.ts`) —
гігієна цього домену, а не межа безпеки. Права на імпорт — таблиця `GRANTS`:

- драйвер Postgres — лише `server/runtime.ts` і `server/auth-db.ts`;
  `SIMETRA_RUNTIME_DATABASE_URL` і рядки з `SET ROLE`, `set_config`,
  `simetra.`, `request.jwt.claims` — лише `runtime.ts`;
- `simetra/server` — лише `src/server/**` і `src/server.ts`;
- `inProcess` — лише `ssr-transport.ts`, його імпортує лише `router.tsx`, і
  обидва не вживають `createServerFn`; `#instrument` — лише точки з гранту;
- `createRequire`, `import()` з нелітеральним аргументом, імпорт `scripts/` і
  тестового входу designer у `src/` — помилка; пакет оракула й
  `simetra/*/testing` заборонені всьому шаблону;
- `template/no-outside-import` (локальний плагін `eslint.config.js`, код
  `template.outside-import`): відносний специфікатор, що виходить за теку
  шаблону, — помилка в `import`, `export … from`, `import()` з літералом,
  `import x = require()`. Рядкові шляхи (`globalSetup`, `readFileSync`) правило
  не бачить;
- `no-console` — помилка в `src/server/**`, `src/server.ts`, `src/router.tsx`:
  подію пише `journal().host(…)`. Винятки — файл `src/server/mail-dev.ts`
  (dev-лист у термінал) і рядок гідратації `router.tsx`. Та сама заборона в
  `packages/simetra/src` (`eslint.tier-zones.js`); винятки — `server/default-sink.ts`
  і `data/runtime/runtime.ts`.

## Інваріанти

1. `inProcess` не доходить до обробника з HTTP-шляху.
2. Відмова походження передує будь-якому кроку з сесією — на `dataFn` і на
   маршрутах токенів.
3. Перевірка сесії одна для розробки й production; production-збірка не має
   dev-шляху ідентичності й e2e-обв'язки.
4. Пул `simetra_runtime` — лише в зв'язуванні рантайму команд.
5. Рантайм даних на сервері — на запит; запит без сесії чи з анонімною сесією
   його не створює.

## Відомі обмеження

- **Стиснення** відповідей на `node-server` немає (#210).
- **Vercel** (збірка, розгортання, межа тіла й стиснення на краю) — #215.
- **Інструментування e2e** не підставлене: `#instrument` порожній (#210).
- **Повна CSP** — з оформленням; зараз лише `frame-ancestors 'none'`.
- **Спільний пакет правил лінту** для застосунків поза шаблоном — блок UI-12
  [моделі інтерфейсу](../superpowers/specs/2026-11-26-ui-model-design.md) §5.12.
- **Маршруту завантаження файлів** немає (#491): межа тіла — на кожен шлях.
