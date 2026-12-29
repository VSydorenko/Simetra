# Шаблон host-а

Шаблон host-а — застосунок TanStack Start у
`packages/create-simetra-app/template/`, який споживач копіює. Він з'єднує
рантайм команд T3 з HTTP: серверний entry, одна Server Function даних, сесія Better
Auth, маршрути сигналів і файлів, SSR з рантаймом даних на запит. Безпеку даних тримає
база (RLS під claims сесії); host відповідає за справжність claims і за
власне походження запиту. Терміни — [глосарій](../GLOSSARY.md) «Інтерфейс і
host». Рішення й причини:

- [ADR-0089](../adr/0089-host-template-package-and-session.md) — пакет шаблону, справжня dev-сесія, два шляхи транспорту, межа тіла на entry, оракул поза шаблоном;
- [ADR-0062](../adr/0062-identity-provider-as-preset.md) — ідентичність `postgres` — Better Auth, claims формує host;
- [ADR-0087](../adr/0087-postgres-profile-roles.md) — плагін `anonymous` увімкнено за профілем, екрана гостя немає;
- [ADR-0074](../adr/0074-session-scoped-core-no-server-cache.md) — SSR — рантайм даних на запит; розрив сесії — виняток безпеки;
- [ADR-0088](../adr/0088-centrifugo-namespaces-tokens-port.md) — токени сигналів видає host через порт, JWKS публікує host;
- [ADR-0122](../adr/0122-app-client-every-user-own-sign-in-methods.md) — способи входу й самореєстрація — налаштування host-а;
- [ADR-0207](../adr/0207-agent-oauth-core-in-package.md) — ядро сервера авторизації агентів — у пакеті `simetra`, host його лише зв'язує.

Хости сторінки (T5) і маршрути T6 — [П4-D](../superpowers/specs/2026-11-08-p4-d-hosts-design.md) §5–§6; вхід кодом, OAuth, запрошення й самореєстрація — [спека публічної частини](../superpowers/specs/2026-11-25-public-app-part-design.md) §5.5.

## Будова

| Частина                                                                                                                                                                                                                                                                                                                | Де (`template/src/`)                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| серверний entry: адреса клієнта, межа тіла, заголовки; вхід агента й OAuth перед Start                                                                                                                                                                                                                                 | `server.ts`                                                                                                                                                                         |
| відмови старту                                                                                                                                                                                                                                                                                                         | `server/config.ts`, `start-checks.ts`, `startup-plugin.ts`                                                                                                                          |
| форма HTTP-відмови сирого маршруту (статус, тіло, `Request-Id`, подія)                                                                                                                                                                                                                                                 | `server/route-refusal.ts`                                                                                                                                                           |
| зв'язування рантайму команд: пул `simetra_runtime`, `createCommandRuntime`, `createDataHandler`                                                                                                                                                                                                                        | `server/runtime.ts`                                                                                                                                                                 |
| вартовий запиту й транспорт даних (`dataFn`, `ssrTransport`)                                                                                                                                                                                                                                                           | `server/request-guard.ts`, `data-fn.ts`, `data-request.ts`, `ssr-transport.ts`                                                                                                      |
| сесія: конфіг Better Auth, `verifySession`, читання сесії для SSR, людина для рамки                                                                                                                                                                                                                                    | `server/auth.ts`, `auth-db.ts`, `session.ts`, `session-user.ts`                                                                                                                     |
| сервер авторизації агентів: зв'язування ядра `simetra/shell/agent-oauth`                                                                                                                                                                                                                                               | `server/agent-oauth.ts`, `agent-tenants.ts`                                                                                                                                         |
| сигнали: маршрути токенів і JWKS, клієнт токенів                                                                                                                                                                                                                                                                       | `server/signal-routes.ts`, `routes/simetra/signals/`, `signal-tokens-client.ts`                                                                                                     |
| файли: обробники двох маршрутів і `fileResponse`; ліміти host-а на завантаження; `FileStore` процесу; клієнт S3 (єдине місце шаблону з `@aws-sdk/*`); скрипти оператора `files:bind`, `files:reconcile` (`scripts/files-*.mjs`, обгортки над командами CLI `simetra files-bind` / `files-reconcile`); Garage у compose | `server/file-routes.ts`, `routes/api/files/`, `server/file-limits.ts`, `server/files.ts`, `server/s3-store.ts`; compose стенда розробки (профіль `files`, `pnpm db:dev up --files`) |
| SSR і клієнт: роутер, область host-а, `RuntimeHolder`, видимість, шина вкладок                                                                                                                                                                                                                                         | `router.tsx`, `host-scope.ts`, `host-session.ts`, `visibility.ts`, `tab-bus.ts`                                                                                                     |
| рамка: проводка `AppFrame`, меню й іконки, головна, сторінка без рамки (вхід, запрошення)                                                                                                                                                                                                                              | `root-view.tsx`, `frame.ts`, `demo-config.ts`, `routes/index.tsx`, `entry-page.tsx`                                                                                                 |

Ціль збірки — Nitro `node-server`; демо host знає лише через `demo-config.ts` і генеровані файли;
шов інструментування — порожній модуль `#instrument`. `template/` не залежить
від `test-host` і `simetra/*/testing`; e2e — у `packages/create-simetra-app/e2e/`.

**Відмови старту.** Плагін Nitro `startupPlugin` і верхній рівень `server.ts`
кличуть одну функцію `assertStartable` (`server/start-checks.ts`). Вона
синхронно перевіряє канонічне `SIMETRA_APP_ORIGIN`, `BETTER_AUTH_SECRET` у
production, ключі входу агента (`agentOauthKeys` з `simetra/shell/agent-oauth`),
налаштування входу (`assertAuthStartable`) і
пару `SIMETRA_SIGNALS_URL` / `SIMETRA_SIGNALS_KEYS` (обидві або жодної),
п'ять змінних `SIMETRA_S3_*` сховища файлів (`fileStorageConfig` з
`simetra/server`; усі або жодної; код
`files-config-incomplete`, хибна адреса — `files-config-invalid`) і ліміти
завантаження `SIMETRA_FILES_*` (`files-limit-invalid`). Без змінних S3 шаблон
стартує: файлові маршрути відповідають 404 `files-not-configured`.
Плагін потрібен, бо production Nitro вантажить entry лише першим запитом;
у `vite dev` він теж іде, але процесу не зупиняє, і відмову видно на запиті.
Ротація без зрілого ключа — попередження лише плагіна ([Реалтайм](realtime.md) «Токени»).

**Production** визначає одна функція `isProduction()` (`server/config.ts`) із
суцільним літералом `process.env.NODE_ENV`: збірка підставляє саме цей вираз, тож
production-збірка лишається production і без змінної `NODE_ENV` у процесі.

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
- **Межа тіла** (`limitBody`) діє на кожен не-`GET`/`HEAD` запит, крім одного
  винятку: точного `POST /api/files/<один сегмент>` (без хвоста), який
  визначає одна експортована функція `bypassesBodyLimit`; межу його тіла
  тримає сам маршрут (`maxBytes` об'єкта, «Маршрути файлів»). `Content-Length` понад `PAYLOAD_MAX_BYTES`, `Content-Encoding` не
  `identity` чи потік-лічильник на межі — HTTP 413, `command.invalid` з
  `reason: payload-too-large`. Тіло наперед не читається; стан лічильника entry
  звіряє й після виклику Start, бо Start може проковтнути виняток читання.
- **Заголовки** неасетної відповіді: `Cache-Control: no-store`, HTML —
  `private, no-store` і `Vary: Cookie`; `nosniff`, `Referrer-Policy:
same-origin`; успішний вихід — `Clear-Site-Data: "cache"`. Власний
  `Cache-Control` маршруту лишається, якщо містить `no-store` (відповідь файлу;
  `no-cache` не лишається). `frame-ancestors 'none'` додається окремою
  політикою `Content-Security-Policy` поруч із політикою маршруту, а не
  директивою в ній: кожна політика діє незалежно, тож CSP маршруту заборони
  вбудовування не послабить.

## Сервер авторизації агентів

Ядро — вхід `simetra/shell/agent-oauth` пакета `simetra`; його будова й правила —
[П4-F](../superpowers/specs/2026-11-24-p4-f-agents-design.md) §5.4.
`server/agent-oauth.ts` створює його фабрикою `createAgentOauth` раз на процес, ліниво;
невдалий старт не кешується. Host передає `origin` (`appOrigin()`), `pool` (пул
ролі auth), `keys` (`agentKeys()` з `server/config.ts`), `verifySession` (сесія Better
Auth) і `diagnostics` (приймач журналу процесу). У `server.ts` `withAgentOauth`
лише віддає шляхи сервера авторизації ядру й вантажить його. Вимог до entry ядро не
ставить: захист цих шляхів — у `AgentOauth.fetch`, адреси клієнта ядро не читає.
API взаємодії для сторінки згоди й списку підключених клієнтів дає `agentInteraction()`:
тенанти людини — `workspaces()` рантайму під її сесією (`server/agent-tenants.ts`),
підпис — з рядка кореня, а без видимого кореня — `id`; `null` — у каталозі без
видів скоупу.
Ключі з оточення дає лише `agentKeys`: вона дозволяє пакету ключі процесу, коли
`isProduction()` хибне. Сам пакет про production не судить: без ключів і без
дозволу він відмовляє.

Таблиці задає `simetra/shell/agent-oauth/schema.sql`, їх ставить крок
`db:setup`. Після оновлення пакета `simetra` host повторює `db:setup`: файл
ідемпотентний.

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
стають помилками з одним кодом (`sanitizeMatchErrors`), корінь показує
текст наслідку, а код несе в атрибуті `data-simetra-error`.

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

**Claims** (`createReadSession`; `createVerifySession` віддає лише їх): без сесії — `null`; інакше `{ sub,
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

**Людина для рамки** — пара `{ subject, name }` з того самого читання сесії,
окремо від claims: ті йдуть у базу, а їхня схема зайвого поля не відмовляє. Ім'я —
з Better Auth, порожнє — пошта; довідника користувачів рамка не читає, бо права на
нього людина може не мати. У журнал, адресу й консоль пара не йде.

**Неявна прив'язка** (Better Auth 1.7.12, `account.accountLinking` шаблон не
задає, `trustedProviders` порожній): соціальний вхід з email наявного
користувача без облікового запису цього провайдера прив'язується лише коли
email провайдера перевірений і локальний `emailVerified` — `true`, інакше
відмова; невідомий email за закритої реєстрації — відмова, користувача немає.
Код на пошту входить наявним користувачем і за закритої реєстрації. Неперевірений
рядок він робить перевіреним, а облікові записи й сесії, здобуті до того, Better
Auth видаляє (`revokeUnprovenAccountAccess`): доведений власник скриньки не
успадковує чужого доступу. Так входить користувач, імпортований з Supabase
([ADR-0180](../adr/0180-account-import-without-passwords.md)): без транспорту
листів — Google. **Охоронець** (`user.validateUserInfo`, дія
`link-account`) відмовляє, коли користувач уже має обліковий запис того самого
`providerId`: код `oauth_provider_already_linked` і подія
`host.oauth-link-refused` без значень. Він відмовляє також створенню й прив'язці,
коли `emailVerified` провайдера не строго `true` (`email_not_verified`): бібліотека
перевіряє на прив'язці лише істинність, і рядок `"false"` пройшов би. Перелік дій
закритий: `sign-in` охоронець пропускає явно, дію, якої не знає, —
відмовляє (`auth_action_unknown`); так само прив'язку без провайдера
(`link_provider_missing`) чи без користувача (`link_user_missing`).

**Межа гарантії.** Власні тригери й функції застосунку на схемі `better_auth`,
крім підписки `EventSubscription`, — поза гарантією платформи. Її тригери на
`better_auth."user"` — лише `AFTER` (вставка, конвертація аноніма, видалення):
чужий `BEFORE`, що скасував запис, вона не побачить. Тексти `RAISE` її функцій не
несуть значень рядка, а повідомлення чужого `RAISE` імпорт облікових записів
друкує як є.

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
підпису чи зрілого ключа, 500 — решта, без тексту винятку. Тіло кожної відмови — `{ reason, message, requestId }`
(`route-refusal`, «Маршрути файлів» «Форма відмови» нижче). Без конфігу сигналів усі три маршрути — 404, клієнт
працює без каналу. Клієнт токенів на 401 замінює `RuntimeHolder` і йде на вхід, лише
якщо `RuntimeHolder` досі тримає той самий `subject`; на 403 — лише `SignalAuthRefused`.

## Маршрути файлів

Два сирі маршрути (`routes/api/files/`, обробники — `file-routes.ts`) над
портом `FileStore` ([спека профілю `postgres`](../superpowers/specs/2026-11-08-postgres-profile-design.md)
§8.2; ADR-0060, ADR-0123: посилань на байти без сесії немає):

- `POST /api/files/$object` — завантаження;
- `GET /api/files/$object/$id` — читання.

`$object` — UUID об'єкта каталогу, що має `storage`, `$id` — UUID рядка. Шлях
розбирається з сирого `pathname`: закодований `/` не стає іншим об'єктом.
Видалення й заміна — наявна команда `markDeletion` через Server Function даних;
endpoint-ів для них немає. Права на байти судить лише рядок файлу: `checkUpload`
і `attachFile` для запису, `runtime.read` під роллю запиту для читання; рядок,
що посилається на файл, прав не дає.

**Форма відмови.** Одна для всіх сирих маршрутів шаблону — `routeRefusal`
(`route-refusal.ts`): статус, тіло `{ reason, message, requestId }`, заголовок
`Request-Id`; текст має чотири частини й код (`reason`). Відмова зі статусом
нижче 500 — подія `host.route-refusal` (`info`); збій 5xx журналює свою
подію сам. Подію видає `routeRefusal`; вимкнені сигнали відповідають порожньою 404 без
події. Прийом подій браузера (#877) матиме ту саму форму відповіді, але без події:
подію на кожну відмову задавав би браузер, і вона сама заливала б журнал. Тіло відповіді рантайму (`checkUpload`,
`attachFile`, `read`) — інше:
`{ ok: false, error, requestId }`, де `error` — та сама форма, що в обробника
даних (`commandFailureToWire` з `simetra/server`), статус за однією таблицею `COMMAND_STATUS`:
`command.unauthenticated` 401, `command.forbidden` 403, `command.invalid` 400,
`command.rejected` 409, `command.unavailable` 503, решта 500; помилка запису
несе `fate`.

**Завантаження** — перевірки в порядку, кожна відмовляє до наступної:

1. сховище не налаштоване — 404 `files-not-configured`;
2. `guardRequest` у режимі запису (походження, сесія, не анонім) — 403/401;
3. `Content-Encoding` не `identity` — 415 (межа рахує сирі байти);
4. заголовок `X-Simetra-File` — base64url від JSON за суворою схемою (`name`,
   `scope?`, `fields?`; не довше 8192 символів; поля `id` немає — id рядка
   генерує сервер), інакше 400 `file-header-invalid`; виняток розбору в журнал
   не йде, бо цитує вхід;
5. невідомий `$object` чи об'єкт без `storage`, або відмова `checkUpload` —
   та сама 403 `file-forbidden`: вона не розкриває, чи об'єкт існує;
6. `Content-Type` запиту (без параметрів, малими літерами) поза `mediaTypes`
   об'єкта — 415; `Content-Length` понад `maxBytes` — 413 до читання тіла;
7. ліміти host-а — 503 `files-busy` до читання тіла;
8. `FileStore.put` потоком із межею — розміром спроби, потім повторна перевірка сесії
   (інший користувач чи відмова — байти видаляються), потім `attachFile`.

Успіх — 201 `{ ok: true, id, requestId }`. Ключ байтів виводить сервер
(`fileObjectKey`).

**Компенсація.** Байти власної спроби видаляє сам маршрут, коли доведено, що
рядка немає: `attachFile` відмовив з `fate: "not_applied"`, вікно до `attachFile`
сплило (408 `file-window-expired`), клієнт обірвав тіло (400
`file-upload-aborted`), сесія змінилася за час `put`. За `applied` і `unknown`
байти лишаються звірці; збій самого видалення — подія `host.file-delete`.

**Ліміти host-а** (`file-limits.ts`; env, читаються як решта конфігу; хибне
значення — відмова старту `files-limit-invalid`; типові значення —
`FILE_LIMIT_DEFAULTS` у `config.ts`, найдовше вікно —
`FILES_ATTACH_WINDOW_MAX_SECONDS`):

| Змінна                                | Що обмежує                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `SIMETRA_FILES_CONCURRENT_UPLOADS`    | одночасних завантажень одного користувача                                                                                  |
| `SIMETRA_FILES_BUFFER_BUDGET_BYTES`   | сума піків буфера завантажень у польоті; пік одного — `uploadPeakBytes` від розміру спроби (один множник на слот і бюджет) |
| `SIMETRA_FILES_ATTACH_WINDOW_SECONDS` | вікно від початку `put` до `attachFile`: сплило — обрив потоку, видалення байтів, відмова                                  |

**Розмір спроби** — одне правило резерву: заявлений `Content-Length` (уже не
більший за `maxBytes`), без нього — `maxBytes`. Від нього беруться і пік буфера
в бюджеті, і межа `put`; тіло, довше за заявлене, `put` відкидає — 413
`file-too-large`, байтів у сховищі немає.

Слот і резерв бюджету звільняються після завершення `put` (чи всієї спроби), а
не за таймером: обірваний потік ще може тримати буфер. Ліміти — на процес.

**Читання.** Вартовий у режимі читання: лише сесія й «не анонім», без правила
походження (пряма адреса дає `Sec-Fetch-Site: none`; cookie `SameSite=Lax`, а
відповідь — `attachment` під CSP, тож міжсайтова навігація нічого не
розкриває); сесія читається з `disableRefresh`, тож такий запит не продовжує
сесію записом і не ставить `Set-Cookie`. Невідомий об'єкт чи об'єкт без
`storage`, хибний `$id`, відмова `command.forbidden` на читання, невидимий
рядок — одна 404 `file-not-found`. Байти — лише після рядка. Рядок без байтів —
500 `internal` і подія `host.file-missing`.

**Відповідь читання** будує одна функція `fileResponse`: `Content-Disposition:
attachment; filename*=UTF-8''…` (ім'я без керівних символів, `/` і `\`,
кодування RFC 5987), `Content-Type` із `mediaTypes` об'єкта, інакше
`application/octet-stream`, `nosniff`, `Cross-Origin-Resource-Policy:
same-origin`, CSP `sandbox; default-src 'none'`, `Cache-Control: private,
no-store`. Публічний маршрут файлу (D6 #444) бере її ж і додає свою політику
кешу.

**Звірка й прив'язка бакета** — команди оператора, таймера в процесі сервера
немає. `pnpm files:bind` — перша прив'язка бакета до бази (`bindFileStore`),
повтор безпечний; її кличе й `pnpm db:setup`, коли змінні S3 задано.
`pnpm files:reconcile` друкує `ReconcileReport` (JSON), ненульовий код — на
`refused`, записи журналу звірки — у stderr. Скрипти — обгортки над командами
CLI `simetra files-bind` і `simetra files-reconcile` (designer; `db:setup` кличе
`files-bind --if-configured`): команда бере DSN ролі рантайму
(`SIMETRA_RUNTIME_DATABASE_URL`) і `generated/runtime-catalog.json`, а розбір
змінних `SIMETRA_S3_*` і опції клієнта S3 — з `simetra/server`
(`fileStorageConfig`, `s3ClientOptions`), ті самі, що в сервера: ті самі коди
відмов. Запуск за розкладом — cron оператора, наприклад щодоби:

```cron
17 3 * * * cd /srv/app && pnpm files:reconcile >> /var/log/app-files-reconcile.log 2>&1
```

Без звірки сироти (байти без рядка, зокрема після збою процесу між `put` і
`attachFile`) накопичуються в бакеті, а рядки без байтів ніхто не помічає;
живим даним це не шкодить. Звірка видаляє лише сироти, старші за `RECONCILE_GRACE_MS` (`simetra/server`).

**Розробка.** `pnpm db:dev up --files` піднімає Garage (профіль `files` у
compose), пише змінні S3 у `.env.dev`, створює ключ і бакет. Демо-довідник
`ClientFile` зі `storage` і роль `ClientFileUploader` — демо-метадані
`strip-demo` їх прибирає.

## Рантайм даних на сервері й у браузері

Роутер (`getRouter`) — на кожен запит; область host-а (`HostScope`) тримає
`RuntimeHolder`, банер застарілого клієнта й шину вкладок.
Сервер і клієнт розрізняє будова (`createIsomorphicFn`, `createServerOnlyFn`):
серверний транспорт і `centrifuge` у чужу збірку не потрапляють.

- **Сервер.** `beforeLoad` кореня читає сесію в процесі, без правила
  походження (запит — сама навігація). З сесією — рантайм даних суб'єкта з
  `ssrTransport`, `visible: false`, без сигналів; `RuntimeHolder` — у контексті
  роутера для loader-ів T6. Закривається на `router.serverSsr.onCleanup`, не
  після `dehydrate`. Дегідроване — знімок рантайму, людина сесії, вигляд першого кадру (`settings`) й адреса Centrifugo з
  оточення (одна збірка — різні розгортання); ключів клієнт не бачить.
- **Права до першого кадру.** `loader` кореня лише на сервері кличе
  `preloadRights()` поруч із завантажувачем сторінки, а не в `beforeLoad` перед ним,
  тож права їдуть одним запитом із її даними, і меню є вже в HTML. Без рантайму й на сторінці без рамки читання немає;
  збій читання сторінки не валить.
- **Людина рамки** (`HostScope.user`). Сервер пише пару до рантайму запиту, вхід
  паролем чи кодом — з відповіді входу до `holder.replace`, клієнт — зі знімком,
  лише коли той прийнято. Прибирає її одна підписка на тримач, щойно він спорожнів:
  вихід, вихід в іншій вкладці, розрив сесії, кінець запиту. Рамка показує ім'я лише
  в рантаймі того самого `subject`.
- **Вигляд першого кадру** (`HostScope.settings`): тема, щільність і згорнуте меню людини
  сесії з cookie запиту ([interface-settings.md](interface-settings.md) «Стан інтерфейсу на
  пристрої»). Сервер малює з ними `<html>` і меню, клієнт дістає їх поруч зі знімком.
- **Рамка.** `RootLayout` ставить `AppFrame` під `DeviceSettingsProvider` і `SelectedScopeProvider`, банер
  кореня — у її `notice`. `/login` і `/accept-invitation` рамки не мають
  (`staticData.simetraFrame: false`); `/` без сесії дає лише посилання на вхід, із
  сесією — розділи меню. Поведінка рамки — [модель інтерфейсу](../superpowers/specs/2026-11-26-ui-model-design.md) §5.6.
- **Клієнт.** `hydrate` створює рантайм суб'єкта знімка через
  `holder.hydrateFrom` до першого рендера: транспорт `dataFn`, `visible:
!document.hidden`, сигнали — лише за адресою зі знімка. Ефект кореня раз
  кличе `endHydration()`; звірку робить T4 ([Ядро даних клієнта](client-data.md)
  «Звірка сумісності й контракт сесії»). `suspend()`/`resume()` поточного
  рантайму host кличе на `visibilitychange` і `focus`, пар не рахує.
- **Зміна сесії.** Вхід і вихід замінюють рантайм через `RuntimeHolder`; вихід — після
  успіху сервера, і шина вкладок гасить рантайм того самого суб'єкта в інших
  вкладках. Вихід із рамки спершу питає картки з незбереженою правкою, і запит іде
  лише після згоди людини. `command.unauthenticated` без `reason` (розрив поза вкладкою) і
  `onSessionChanged` — заміна через `RuntimeHolder` і вхід, лише коли відповідь стосується
  поточного рантайму. `onStaleClient` вмикає банер оновлення.
- **Мова екранів.** Вхід, запрошення, «сторінку не знайдено» і лист із кодом беруть тексти з
  `src/texts.ts`, решту дає платформа. `<html lang>` і `RootError`, що стоїть поза
  `RootLayout`, читають ту саму мову з `app`.
- **Обрив оновлень наживо.** Слот банера кореня тримає `LiveUpdatesNotice`
  (`simetra/ui`, [Хости сторінки](page-hosts.md) «Доступність») і лише без банера
  оновлення: той уже просить перезавантажити сторінку, а двох смуг слот не показує.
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
- **Код журналу не йде в клієнт.** Ізоморфний модуль (`router.tsx`) кличе журнал
  лише через `createServerOnlyFn` у серверному модулі (`route-error.ts`). Межу
  тримає гейт складу збірки (`e2e/build-content.build.test.ts`,
  `SERVER_MARKERS`): кожен маркер є в серверному бандлі й відсутній у
  клієнтському. Маркер — рядок, що переживає мініфікацію й живе лише в серверному
  коді; для коду журналу це стала, а не текст повідомлення. Негативний контроль
  вживає сталі у виразі, а не через `createServerOnlyFn` (його тіло компілятор
  вирізає), і вимагає кожного маркера.

| Подія                             | Рівень  | Коли                                                                                                         |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `host.runtime-pool`               | `error` | помилка пулу `simetra_runtime`                                                                               |
| `host.auth-pool`                  | `error` | помилка пулу бази Better Auth                                                                                |
| `host.session`                    | `error` | збій читання сесії                                                                                           |
| `host.data-function`              | `error` | необроблений виняток Server Function даних                                                                   |
| `host.data-refusal`               | `info`  | відмова вартового походження чи межі тіла; відповідь, не збій                                                |
| `host.route-refusal`              | `info`  | відмова сирого маршруту зі статусом нижче 500 (`http.status`, `attributes.reason`); відповідь, не збій       |
| `host.files-busy`                 | `warn`  | завантаження відмовлено лімітом host-а (503); 5xx за задумом, `route-refusal` її не журналює                 |
| `host.file-upload`                | `error` | збій завантаження файлу (виняток сховища чи рантайму)                                                        |
| `host.file-delete`                | `error` | збій компенсаційного видалення байтів; їх прибере звірка                                                     |
| `host.file-read`                  | `error` | збій читання файлу                                                                                           |
| `host.file-missing`               | `error` | рядок файлу є, байтів у сховищі немає; лише ідентифікатори об'єкта й рядка                                   |
| `host.signal-tokens-unavailable`  | `warn`  | маршрут токенів сигналів відповів 503: див. нижче                                                            |
| `host.signal-route`               | `error` | інший збій маршруту сигналів                                                                                 |
| `host.invitation`                 | `error` | збій запрошення; лише ім'я класу помилки, секрет запрошення не потрапляє й у повному режимі                  |
| `host.agent-oauth-revoke`         | `error` | збій відкликання в OAuth агентів                                                                             |
| `host.agent-oauth-sweep`          | `error` | збій очищення сховища OAuth агентів                                                                          |
| `host.agent-oauth-ephemeral-keys` | `warn`  | див. нижче                                                                                                   |
| `host.deferred`                   | `error` | збій відкладеного завдання `defer`                                                                           |
| `host.signals-key`                | `warn`  | ключі сигналів у перехідній фазі чи з вадою (`attributes.problem`)                                           |
| `host.route-error`                | `error` | помилка збігу маршруту під SSR                                                                               |
| `host.oauth-link-refused`         | `warn`  | охоронець прив'язки відмовив: користувач уже має обліковий запис цього провайдера (`attributes.provider_id`) |

Рівень `error` — лише збій, якого клієнт не може викликати сам; відмову
запиту чи тиск ліміту він не виправдовує (`info`, `warn`). Ім'я й поля файлу
в події не потрапляють у жодному режимі.

Події `host.agent-oauth-*` видає ядро пакета `simetra` у приймач `diagnostics`,
який передає host.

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
гігієна цього домену, а не межа безпеки.

Правила форми коду інтерфейсу — пакет `simetra/eslint` (таблиця й
ідентифікатори — [модель інтерфейсу](../superpowers/specs/2026-11-26-ui-model-design.md)
§5.12), копії в шаблоні немає. Клієнтський код — `src/**` без серверних
файлів `src/server/**/*.ts` і `src/server.ts`; компонента списку шаблон не
має, тож прокрутка й віртуалізатор заборонені в усьому клієнтському коді.

- `simetra/no-direct-network` вимкнено лише для `src/session-actions.ts` і
  `src/signal-tokens-client.ts`: вхід, вихід і токени сигналів — не дані ядра;
- `simetra/no-server-entry`: клієнтський код `src/` не імпортує
  `simetra/server`; `test/` і `scripts/` поза правилом;
- `simetra/no-db-driver`: драйвер Postgres — лише `server/runtime.ts` і
  `server/auth-db.ts` (`import type` дозволено); `test/` і `scripts/` поза
  правилом;
- `simetra/no-testing-entry` — увесь шаблон.

Решта — правила самого шаблону. Заборони імпорту — одне правило
`template/import-grants` з таблицею `IMPORT_BANS`: рядок називає модуль, файли,
де заборона діє, дозволені файли й код `template.<name>`; нова заборона — новий
рядок. Права на синтаксис — таблиця `GRANTS`. Заборони:

- `SIMETRA_RUNTIME_DATABASE_URL` і рядки з `SET ROLE`, `set_config`,
  `simetra.`, `request.jwt.claims` — лише `runtime.ts`;
- `@aws-sdk/*` — лише `server/s3-store.ts`: маршрути доходять до байтів через
  порт `FileStore`;
- `inProcess` — лише `ssr-transport.ts` (читання SSR іде в процесі сервера) і
  `agent-tenants.ts` (список тенантів для згоди агента: ядро кличе функцію з
  перевіреною сесією, а не із запитом). Перший імпортує лише `router.tsx`,
  другий — лише `agent-oauth.ts`; обидва модулі й ці два файли не вживають
  `createServerFn`; `#instrument` — лише точки з `allow`
  свого рядка;
- `child_process` у `scripts/` і `src/` — лише
  `packages/create-simetra-app/template/scripts/run-process.mjs`: один
  вигляд збою (команда, причина, хвости виводу); `test/` поза правилом;
- `simetra`, `simetra/*` і `@simetrajs/*` у `scripts/**/*.mjs` — заборонені:
  скрипти звертаються до платформи лише через CLI `simetra`, один вхід і в
  монорепо, і у встановленому застосунку;
- `createRequire`, `import()` з нелітеральним аргументом, імпорт `scripts/` і
  тестового входу designer у `src/` — помилка; пакет оракула заборонений
  всьому шаблону;
- `template/no-outside-import` (локальний плагін `eslint.config.js`, код
  `template.outside-import`): відносний специфікатор, що виходить за теку
  шаблону, — помилка. Рядкові шляхи (`globalSetup`, `readFileSync`) правило
  не бачить;
- обидва локальні правила бачать `import`, `export … from`, `import()` з
  літералом і `import x = require()`; `createRequire` не розбирають, тож у
  `scripts/` імпорт через нього проходить;
- `no-console` — помилка в `src/server/**`, `src/server.ts`, `src/router.tsx`:
  подію пише `journal().host(…)`. Винятки — файл `src/server/mail-dev.ts`
  (dev-лист у термінал) і рядок гідратації `router.tsx`. Та сама заборона в
  `packages/simetra/src` (`eslint.tier-zones.js`); винятки — `server/default-sink.ts`
  і `data/runtime/runtime.ts`.

## Інваріанти

1. Запит з HTTP не вибирає `inProcess`: обробник даних дістає його лише від
   SSR. Для списку тенантів агента його ставить сервер (`agent-tenants.ts`):
   виклик лише читає членство людини з перевіреної сесії, а підтвердження
   згоди тримає токен показу, зв'язаний із цією людиною.
2. Відмова походження передує будь-якому кроку з сесією — на шляхах запису:
   `dataFn`, маршрути токенів, завантаження файлу. Єдиний виняток — режим
   читання вартового (`GET` файлу): лише сесія й «не анонім», з `disableRefresh`.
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
- **Ліміти завантаження файлів** (`file-limits.ts`) діють на процес, а не на
  розгортання; кілька процесів множать їх.
- **`HEAD`** файлу іде в обробник `GET`: зайвий `GetObject`, тіло не віддається.
- **`pnpm demo` без сховища:** файлові маршрути демо відповідають 404
  `files-not-configured`, першу прив'язку бакета демо не робить (#1006).
