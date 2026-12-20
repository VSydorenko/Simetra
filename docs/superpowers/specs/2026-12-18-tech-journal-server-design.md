# Технологічний журнал, зріз А — сервер: подія T0, доставка після виклику, подія завершення, ідентифікатор у відповіді

Issue: #866 — статус у GitHub (`track`), не в цьому файлі
Parent: [Технологічний журнал, зріз А](2026-12-18-tech-journal-design.md) — мета, блоки, інтерфейси, безпека · ADR: [ADR-0172](../../adr/0172-tech-journal-event-port-after-call.md), [ADR-0173](../../adr/0173-journal-safe-fields-by-default.md)

## 5. Блоки докладно

### 5.1 Ж1 Подія й порт T0

Новий файл `diagnostics.ts` у `packages/simetra/src/model/runtime/` (T0: лише `zod`,
без API Node, працює в браузері). Схема — `z.strictObject`: платформа не
видає поля поза схемою. Читач JSON-рядка журналу ігнорує невідоме поле.

**Загальні поля** кожної події:

| Поле | Тип | Сенс |
| --- | --- | --- |
| `schema` | `1` | версія схеми події |
| `eventId` | UUID | ідентифікатор цієї події |
| `time` | ISO 8601 UTC з мілісекундами | мить, коли виробник створив подію |
| `name` | ім'я з переліку нижче | що сталося |
| `severity` | `debug` \| `info` \| `warn` \| `error` | рівень |
| `source` | `server` \| `browser` | хто створив; `browser` — недовірене джерело (§6) |
| `requestId?` | рядок `^[A-Za-z0-9._-]{1,64}$` | ідентифікатор запиту |
| `traceId?`, `spanId?` | 32 і 16 малих hex, не всі нулі | батьківський контекст W3C із прийнятого `traceparent` |
| `callId?` | UUID | виклик рантайму |
| `attempt?` | ціле ≥ 1 | спроба транзакції |
| `actor?` | атрибуція (нижче) | хто діяв |

**Поля за іменем** — групи, які ім'я вимагає чи дозволяє (таблиця імен);
група, якої рядок імені не називає, — відмова схеми. Так само за іменем
допускаються необов'язкові загальні поля `requestId`, `traceId`, `spanId`,
`callId`, `attempt` і `actor`. Кожне поле всередині
групи `database`, `client`, `http` і `agent` необов'язкове, крім названих
у таблиці імен.

| Поле | Тип | Сенс |
| --- | --- | --- |
| `method` | ім'я методу `CommandRuntime` чи `start`; у схемі T0 — рядок граматики ідентифікатора `^[a-z][A-Za-z0-9]{0,63}$`, а не перелік: T0 не бачить `CommandRuntime`, повноту (кожен метод має подію) тримає виробник за ключами інтерфейсу | який виклик рантайму |
| `outcome` | `ok` \| `refused` \| `failed` | результат: значення; відмова за правилом; збій платформи чи середовища |
| `transaction` | `committed` \| `rolled_back` \| `unknown` \| `none` | стан транзакції |
| `durationMs` | ціле ≥ 0 | тривалість |
| `code` | рядок `^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$`, ≤ 64 | стабільний код (`command.*`, `catalog.*`, `client.*` тощо) |
| `reason` | рядок `^[A-Za-z0-9._:-]{1,64}$` | причина з переліку коду чи код `ctx.reject` |
| `object` | UUID | об'єкт метаданих |
| `operation` | `action` операції T0 | дія фази |
| `phase` | ціле ≥ 0 | порядковий номер фази в спробі транзакції |
| `counts` | об'єкт з необов'язковими цілими ≥ 0: `operations`, `phases`, `rows`, `parts`, `partsFailed`, `dropped`, `limit`, `count`, `objects`, `views`, `ageMs` | лічильники |
| `database` | `sqlstate` (5 символів `[0-9A-Z]`), `schema`, `table`, `column`, `constraint` — рядки ≤ 63; кожне необов'язкове, група може бути порожньою | ідентифікатори помилки бази |
| `agent` | `tool` — ім'я інструмента каталогу (граматика `^[A-Za-z0-9_.-]{1,128}$` MCP-входу); ім'я поза граматикою чи поза каталогом — сталий `<invalid>` (текст абонента в журнал не йде); `inputHash` (64 hex) | виклик інструмента агента |
| `http` | `route` (id маршруту роутера, не шлях: виробник кладе шаблон на кшталт `/items/:id`; ≤ 128 символів `[A-Za-z0-9/_.$:{}-]`, тож закодовані символи (`%`) і адреси (`@`), пробіл, `?`, `#` схема відсікає, а сегмент у формі токена не впіймає), `status` (ціле) | межа хоста |
| `client` | `kind` (`error` \| `unhandled-rejection` \| `render` \| `router` \| `snapshot`), `errorName` (≤ 64), `fingerprint` (64 hex), `frames` (до 5 рядків `<файл>:<рядок>:<колонка>`, ≤ 256, без `?` і `#`), `build` (≤ 64), `clientTime` (ISO), `lastResponseId` (рядок `^[A-Za-z0-9._-]{1,64}$`; `requestId` останньої відповіді, яку бачив браузер, — неперевірене твердження браузера; кореляція за `requestId` — лише поле верхнього рівня) | помилка браузера |
| `attributes` | до 16 ключів `^[a-z][a-z0-9_.]{0,63}$` → рядок ≤ 256 \| скінченне число \| булеве | поля подій `app.*`, `host.*` і `journal.*` |

**Атрибуція** `actor`: `kind` (`human` \| `agent` \| `machine` \| `system`
\| `anonymous`), `userId?` (UUID — `sub` claims), `agentClient?` (`act.sub`,
≤ 512), `pin?` (UUID — закріплення скоупу), `initiator?`. Вид виробник
виводить із claims: `system: true` — `system`; `principal_key` —
`machine`; `act` — `agent`; claim аноніма профілю — `anonymous`; інакше —
`human`. `actor` будують із сесії, яку рантайм прийняла (claims пройшли
`sessionClaimsSchema` у серіалізаторі T3): текст, що йде в `set_config`,
розбирають заново, і з нього беруть вид і поля (`userId`, `agentClient`,
`pin`, `initiator` — кожне лише коли проходить свою схему). `actor` є лише в
події виклику, чиї claims прийняв серіалізатор `claimsText` (зокрема й
тоді, коли виклик відмовив після нього, до бази); виклик без сесії (`start`, `reconcileFiles`,
`bindFileStore`, `rebindFileStore`, `principalEnroll`, `principalSession`,
`systemSession`), з відхиленою сесією чи відмовою до серіалізатора — без `actor`. Ефективного користувача судить база (`current_user_id()`), тож
`userId` події — твердження сесії, а не доказ. Людина в події — лише UUID,
ніколи ім'я чи email.

**Ініціатор** — `{ userId?: UUID, job?: рядок ^[a-z][a-z0-9.-]{0,63}$ }`,
хоча б одне поле; у claims — поле `initiator`, яке `sessionClaimsSchema`
допускає лише поряд із `system: true` (відмова — у правилі службових claims).

**Імена подій.** Перелік платформи — закритий; простори `app.` і `host.`
відкриті за шаблоном `^(app|host)\.[a-z][a-z0-9-]{0,62}$`: ними володіють
застосунок і хост.

| Ім'я | Хто видає | Рівень | Обов'язково | Дозволено також | Причина для оператора |
| --- | --- | --- | --- | --- | --- |
| `runtime.call` | T3, Ж2 | `info`; `failed` — `error` | `callId`, `method`, `outcome`, `transaction`, `durationMs` | `requestId`, `traceId`, `spanId`; `attempt` (остання спроба; лише коли `transaction` ≠ `none`); `actor`; `code`, `reason`, `object`, `operation` при відмові; `counts` | — |
| `runtime.database-error` | T3, #368 | `error` | `callId`, `database` | `code` (код відмови виклику, коли вона є), `requestId`, `traceId`, `spanId`, `attempt`, `object`, `operation`, `phase` | помилка бази чи виняток (аномалія відповіді) |
| `runtime.internal-error` | T3, Ж2 | `error` | `callId` | `requestId`, `traceId`, `spanId`, `attempt` | виняток (кинуте значення, яке межа виклику не класифікувала як відмову) |
| `runtime.hook-error` | T3, #368 | `error` | `callId`, `attempt`, `object`, `phase` | `requestId`, `traceId`, `spanId`, `operation` | виняток |
| `runtime.late-action` | T3, #368 | `warn` | `callId` | `requestId`, `traceId`, `spanId`, `attempt` | — |
| `runtime.release-error` | T3, #368 | `warn` | `callId` | `requestId`, `traceId`, `spanId`, `attempt` | виняток |
| `runtime.after-commit-error` | T3, #368 | `error` | `callId` | `requestId`, `traceId`, `spanId` | виняток |
| `runtime.buffer-overflow` | T3, #368 | `warn` | `callId`, `counts` (`dropped`) | `requestId`, `traceId`, `spanId` | — |
| `app.*` | `ctx.diagnose`, Ж2 | від застосунку | `callId` | `requestId`, `traceId`, `spanId`, `attempt`, `object`, `operation`, `phase`, `attributes` | — |
| `data.request` | обробник даних, Ж3 | `info`; `failed` — `error` | `requestId`, `outcome`, `durationMs` | `traceId`, `spanId`, `code`, `reason`, `actor` | виняток (`command.internal` обробника) |
| `data.<вид>` | рантайм даних T4, Ж5 | таблиця [частини «Хост»](2026-12-18-tech-journal-host-design.md) §5.6 | таблиця [частини «Хост»](2026-12-18-tech-journal-host-design.md) §5.6 | таблиця [частини «Хост»](2026-12-18-tech-journal-host-design.md) §5.6 | таблиця [частини «Хост»](2026-12-18-tech-journal-host-design.md) §5.6 |
| `agent.call` | MCP-вхід, Ж4 | `info`; помилка — `warn` | `requestId`, `agent`, `outcome`, `durationMs`, `actor` | `code`, `counts` (`rows`) | — |
| `client.error` | канал браузера, Ж5 | `error` | `client` (`kind`, `fingerprint`) | `counts` (`count`), `http` (`route`), `requestId` і `actor` (ставить сервер) | — |
| `host.*` | шаблон хоста, Ж4 | від хоста | — | `requestId`, `traceId`, `spanId`, `http`, `code`, `attributes` | виняток |
| `journal.dropped` | приймач шаблону, Ж4 (зокрема лічильник відмов прийому Ж5) | `warn` | `counts` (`dropped`), `attributes` (`source`, `kind` — `queue` чи `intake`) | — | — |
| `journal.export-failed` | приймач шаблону, Ж4 | `warn` | — | `http` (`status`), `attributes` (`error` — ім'я помилки) | — |
| `journal.full-mode` | приймач шаблону, Ж4 | `warn` | — | — | — |

Загальні поля `schema`, `eventId`, `time`, `name`, `severity`, `source`
має кожна подія. Обов'язкові поля виробник будує лише з власних значень
(ідентифікатори, які створив чи перевірив на своїй межі, лічильники,
перелічення), тож їх перевірка не відмовляє. Поле з зовнішнього джерела (`reason`, поля `database`,
`agentClient`, `attributes` подій `app.*` і `host.*`, поля `client`)
необов'язкове: значення, що не
проходить правило свого класу чи межу довжини, виробник не включає й не
кидає — збій журналу не змінює виклику.

Схема не судить рівень за іменем і перехресні правила `runtime.call` (`attempt` лише
при `transaction` ≠ `none`, `code` і `reason` при відмові): це правила
виробника. Наявність причини для оператора за іменем схема теж не судить:
причина лежить поза Zod (`DiagnosticRecord`).

`outcome` коду помилки — закрита мапа T0 `Record<CommandErrorCode,
"refused" | "failed">`, що не компілюється без рядка: `failed` —
`command.internal`, `command.unavailable`, `command.timeout`,
`command.busy`, `command.retry-exhausted`, `command.context`,
`command.model-mismatch`, `command.privileged-login`,
`command.read-role-missing`; решта — `refused`.

**Класи полів.** Кожне поле схеми події має рядок у таблиці класів T0
поруч зі схемою (тест: ключ схеми без рядка — червоний).

| Клас | Що належить | Де може бути |
| --- | --- | --- |
| секрет | токени, cookie, заголовок `Authorization`, ключ принципала і його хеш, секрет запрошення, рядок з'єднання, claims цілком, ключ HMAC | ніде: ні в події, ні в причині для оператора |
| значення | текст помилки бази, `DETAIL`, `HINT`, `WHERE`, текст і стек винятку, вхід операції, значення рядків і ключів (`shortage`), поле `detail` помилки, повідомлення помилки браузера, email і ім'я людини | лише в причині для оператора |
| поле виробника | `attributes` подій `app.*` і `host.*`: застосунок чи хост гарантує, що там лише ідентифікатори; платформа значень не фільтрує, граматики значень немає. Платформні події `journal.*` пишуть туди лише власні значення (ім'я помилки, перелічення) | лише в подіях `app.*` і `host.*` та `journal.*` |
| ідентифікатор | UUID, коди й причини з переліків, SQLSTATE, імена схеми, таблиці, колонки й обмеження, `requestId`, `callId`, `traceId`, ім'я методу й інструмента, ключований хеш входу, лічильники, тривалість, шаблон маршруту, кадри стеку браузера | будь-де |

**Причина для оператора** — тип T0 у процесі (не Zod); платформа її не
серіалізує й через мережу не передає, браузер її не надсилає:

```text
OperatorCause =
  | { kind: "database", sqlstate?, message, detail?, hint?, where?, schema?, table?, column?, constraint?, routine? }
  | { kind: "exception", name, message, stack? }
```

`causeOf(value: unknown): OperatorCause` будує її на джерелі: читає
рядкові поля (власні чи успадковані, як `name` помилки V8) кожне в
окремому `try`, безпечний для будь-якого значення (відкликаний `Proxy`,
геттер, що кидає, не-`Error`); без рядкового `name` — `"Error"`, без
`message` — порожній рядок; `message` і кожне текстове поле ≤ 8 КіБ,
`stack` ≤ 16 КіБ — у байтах UTF-8; обрізання не розриває кодової точки
(сурогатної пари), а довгий рядок спершу обрізається до межі в кодових
одиницях, потім міряється. Кинутий рядок-примітив дає `kind: "exception"`,
`name: "Error"` і `message` — сам рядок (обрізаний); інший примітив, `null`
і `undefined` — порожній `message`. Ланцюг `cause` не читається; поля поза
білим переліком (`internalQuery`, `position`, `file`, власні поля
застосунку) — ніколи. Сирий виняток порт не передає.

Помилку бази визначає один предикат T0 `sqlstateOf(value): string |
undefined`: рядковий `code` з 5 символів `[0-9A-Z]`, чий перший символ — цифра або чий
клас (перші два символи) — один із `F0`, `HV`, `P0`, `XX` чи клас власних кодів
платформи (`PLATFORM_SQLSTATE_CLASS` — клас `errcode` сховища). Рішення за класом
SQLSTATE, без переліку мережевих кодів: `EPIPE`, `EPERM`, `ECONNRESET`,
`ERR_INVALID_URL` мають форму з 5 символів, але не клас. Той самий шаблон
(`SQLSTATE_PATTERN`) перевіряє й `database.sqlstate`. `causeOf` дає `kind: "database"` тоді й
лише тоді, коли `sqlstateOf` визначений.

**Порт:**

```text
DiagnosticRecord = { event: DiagnosticEvent, cause?: OperatorCause }
DiagnosticSink  = (records: readonly DiagnosticRecord[]) => void | Promise<void>
CallContext     = { requestId: string, traceparent?: string }
```

Приймач отримує пакет записів одного виклику: основний пакет і щонайбільше
ще один пакет `afterCommit`/`defer` (§5.2). Виробник кличе приймач
синхронно на кожен пакет і не чекає його обіцянки; виняток і відмову приймача
виробник поглинає. Приймач без власної черги не має блокувати: обмежену
чергу тримає приймач шаблону ([частина «Хост»](2026-12-18-tech-journal-host-design.md) §5.5).

**Розширення без зламу.** У межах `schema: 1` дозволено лише додати
необов'язкове поле, групу чи ім'я в перелік. Зміна сенсу чи типу поля,
вилучення поля, нове значення `severity`, `outcome`, `transaction` чи
`source` — `schema: 2` і рядок у цій спеці.

### 5.2 #368 Буфер і доставка

Оболонка транзакції (`db-transaction.ts`); тут — лише її межа з журналом
(ADR-0172). `createCommandRuntime` бере `diagnostics?: DiagnosticSink`. Designer передає свій приймач
(`runtimeDiagnostics`; абзац «Designer» у §5.4, без прапорця). Без неї — типовий приймач T3: кожна
подія рівня `warn` і `error` — `console.error` одним JSON-рядком події, без
причини для оператора.

Кожен виклик рантайму має буфер `DiagnosticRecord` і `callId`
(`crypto.randomUUID()`); `attempt` — номер спроби транзакції. Місця запису
T3 стають подіями подробиць:

| Місце | Подія |
| --- | --- |
| помилка бази, яку `logsDatabaseError` судить для журналу (Ж2 розширює правило) | `runtime.database-error` |
| виняток хука, `misuse` контексту хука | `runtime.hook-error` |
| аномалія відповіді бази: `COMMIT` відповів іншим тегом, відповідь не тієї форми, аномалія черги | `runtime.database-error` без `database.sqlstate`, причина `exception` |
| пізня дія ручки транзакції | `runtime.late-action`, щонайбільше одна на чергу |
| виняток звільнення з'єднання (після `COMMIT` чи після відкату) | `runtime.release-error` |
| виняток `afterCommit` чи відмова `defer` | `runtime.after-commit-error` |
| перевірка на створенні рантайму (`inspect`), помилки частин `readParts` | ті самі імена, `callId` виклику `start` чи `readParts` |

**Доставка:**

| Подія виникла | Куди | Коли доставлено |
| --- | --- | --- |
| усередині виклику: будь-яка спроба транзакції, черга, хук, `inspect`, частина `readParts` | буфер виклику | одним пакетом, коли визначено долю з'єднання останньої спроби, кадр команди закрито й результат виклику визначено, до повернення результату викликачеві |
| між спробами транзакції | буфер виклику | тим самим пакетом; між спробами приймач не викликається |
| пізня дія після доставки | нікуди: лише відмова викликачеві | — |
| `afterCommit` чи `defer` | окремий пакет | коли дія завершилась; щонайбільше один пакет на виклик; без `defer` він приходить раніше за основний. Пакет є областю виклику на час дії: `ctx`, зловжитий у дії, пише в нього (лише для того самого `callId`, інакше — у журнал черги); виклик рантайму з дії створює власну область. Запис після доставки пакета — нікуди (відоме обмеження, як пізня дія) |
| буфер повний | остання подія в буфері — `runtime.buffer-overflow` з `counts.dropped` | тим самим пакетом |

Буфер виклику — до 64 записів; місце для події завершення (Ж2) і
`runtime.buffer-overflow` зарезервоване. Пакет, не доставлений через
падіння процесу, губиться (ADR-0172). Виклик рантайму з приймача — нова
незалежна команда, а не `command.nested`. Страж джерел: жодного
виклику приймача всередині тіла транзакції.

Між #368 і Ж4 шаблон не передає рантайму опції `diagnostics`: діє типовий приймач.

### 5.3 Ж2 Подія завершення й стан транзакції

**Подія завершення.** Кожен метод інтерфейсу `CommandRuntime`, крім
властивості `catalog` і `withRequest`, видає рівно одну `runtime.call` на
виклик, зокрема на відмову до бази (`command.invalid`,
`command.unauthenticated`, `command.nested`). `createCommandRuntime` видає
`runtime.call` з `method: "start"` у приймач зі своїх опцій. Повноту тримає
таблиця T3 `Record<ключ методу, …>`, що не компілюється без рядка. Подія
несе лічильники виклику: `run` — `operations` (операції входу),
`phases` (`changes.length` результату), `rows` (ненульові рядки результату),
лише на успіху; `readParts` — `parts`, `partsFailed`.

**Контекст запиту.** `runtime.withRequest(context: CallContext):
CommandRuntime` повертає вид того самого рантайму, виклики якого несуть
`requestId` і батьківський контекст. Без нього T3 створює `requestId` сам
(UUID) на кожен виклик. `traceparent` T3 перевіряє за форматом W3C Trace Context
(`<версія>-<32 hex>-<16 hex>-<2 hex>`, малі hex, ідентифікатори не всі
нулі, версія не `ff`); недійсний — ігнорується, без відмови.
`requestId` поза шаблоном поля — відмова `withRequest` з `command.invalid`
`reason: "request-id"`.

`createCommandRuntime({ startRequest? })` задає `CallContext` лише для
виклику `start`; далі контекст дає `withRequest`. Опцію перевіряє той самий
розбір, що й `withRequest`.

**Атрибуція.** Поле `actor` кожної події виклику T3 будує з claims, які
прийняв серіалізатор T3 (§5.1). `systemSession(userId, { initiator? })` кладе
`initiator` у claims; недійсний `initiator` — відмова `command.invalid`
`reason: "initiator"`; поза службовою сесією поле `initiator` claims
відхиляє.

**Межа виклику.** `CommandFailure` і `FileStoreError` (оголошена відмова
файлових методів) виходять з виклику як є; `outcome` події для
`FileStoreError` — з мапи «`reason` → `refused` \| `failed`» у T3 поруч із
класом (`refused` — правило відмови, `failed` — стан середовища), `code`
події немає. Будь-яке інше кинуте значення межа перетворює на
`CommandFailure` `command.internal` і подію `runtime.internal-error` з
причиною `exception`. Валідація опцій `createCommandRuntime` до виклику
`start` кидає без події. Стан транзакції виклику (нижче) старший за клас
винятку: коли кінець оболонки не завершився після надісланого `COMMIT`
(`in-doubt`), будь-яке кинуте значення дає `command.internal` з
`fate: "unknown"`. Коли транзакція запису вже `committed`, а виняток кинуто в
межі після неї, `CommandFailure` і `FileStoreError` виходять як є, а будь-яке
інше кинуте значення дає `command.internal` з `fate: "applied"` — запис
стоїть, тож викликач не повторює його й не видаляє байтів (для агента —
`verify`). Долю кожного випадку дає модуль долі нижче. `transaction` події
при цьому — правда оболонки: `committed` лишається `committed`, а стан
«`COMMIT` запису надіслано, кінця немає» (`in-doubt`) — `unknown`.

**Доля ефекту запиту (`fate`).** Доля — це ефект запиту, а не стан
транзакції. T0 `WriteFate = "applied" | "not_applied" | "unknown"`
(`model/runtime/errors.ts`); `CommandError.fate?: WriteFate` у процесі.
Кожна помилка методу режиму `write` — `run`, `attachFile`,
`acceptInvitation`, `principalEnroll` — несе поле обов'язково: на дроті це
окрема схема помилки запису (`envelope.ts`), де `fate` обов'язкове, і схема
відповіді запису на її основі; схема помилки читання поля не приймає. Обидва
мапери (`errorToWire`, `errorFromWire`) поле зберігають. `FileAttachFailure`
немає: `attachFile` відхиляє звичайним `CommandFailure` з `fate`.

- **Один модуль долі** (T3, межа виклику) виводить `fate` і поле `transaction`
  події в одному місці, але це два різні поняття з окремими переліками:
  `transaction` — кінець останньої транзакції виклику (правила нижче),
  `fate` — чи стоїть запитаний ефект.
- **Правила долі:** відмова до `BEGIN` — `not_applied`; оголошена
  `CommandFailure` (у транзакції з відкатом чи після коміту за контрактом
  методу, нижче) — `not_applied`; неоголошений виняток до надсилання
  `COMMIT` — `not_applied`; між надсиланням `COMMIT` і його тегом виклик
  `in-doubt` — `unknown`; після тегу `COMMIT` чи після того, як метод
  повернув значення, — `applied`. `terminalOf` дає `command.unavailable` з
  `fate: "unknown"` (П4 §6.5 «Утрата з'єднання»). `FileStoreError` після
  `committed` виходить як є й несе власне поле `fate` того самого типу —
  `applied` (крок, зафіксований до неї, ідемпотентний, повтор безпечний).
- **Правило безпеки.** Небезпечне лише хибне `not_applied`: його ставить
  тільки місце, яке доводить відсутність ефекту (відмова до виклику методу,
  оголошена відмова методу з одним запитаним ефектом, неоголошений виняток
  до надсилання `COMMIT`, відмова клієнта до виклику порту). Значення за
  замовчуванням функції межі — `unknown`; кожен виробник помилки запису, який
  пише платформа, ставить поле явно, і місце без доказу ставить явне
  `unknown`, а не лишає поле порожнім. Правило «поля немає — `unknown`» —
  лише захист від чужих відповідей (проксі, обірване тіло): відповідь запису
  без `fate` не проходить схему й читається як не-конверт, агент і маршрути
  читають відсутнє поле так само.
- **Виробники помилки запису** кличуть ту саму функцію модуля долі: межа
  виклику (`boundary`, `call-scope.ts`); обробник даних `createDataHandler` —
  відмова до виклику методу (розбір конверта, звірка ядер, сесія) —
  `not_applied`, виняток після того, як `runtime.run` повернув значення
  (кодування рядків, `fitRunResult`, перевірка форми), — `applied`; агент —
  виняток після `await runtime.run` (`server/agent/core.ts`, зокрема
  `toJson`, і крок `server/agent/tools.ts`) — `applied`, відмова каталогу до
  виклику (`runtime.withRequest`, розбір входу, запобіжник `write`/`remove`)
  — `not_applied`, останній `catch` `shell/mcp/entry.ts::callCatalog` —
  явне `unknown`; маршрути шаблону — [шаблон host-а](../../architecture/host-template.md)
  «Server Function даних».
- **Обсяг моделі — методи з одним запитаним ефектом.** Контракт методів з
  відмовою після коміту: такий коміт ніколи не фіксує запитаного ефекту, тож
  відмова — `not_applied`; побічні зміни, які він фіксує, названо поіменно:
  - `acceptInvitation` — запитаний ефект — членство. Побічні зміни: облік
    спроб (рядок `failed` журналу запрошень) — повтор має сенс пізніше
    (`invitation.rate-limited`); видалене запрошення.
  - `principalEnroll` — запитаний ефект — постійний ключ. Побічна зміна:
    спожитий одноразовий ключ входу — повтор не має сенсу, потрібен новий
    ключ входу.
- **`reconcileFiles` — поза моделлю:** його помилки поля `fate` не несуть;
  помилка звірки означає, що частину могло виконано; повтор безпечний.
- **Повтор** — лише за `not_applied` і кодом з однієї таблиці повторюваних
  кодів T0 (`command.unavailable`, `command.timeout`, `command.busy`,
  `command.retry-exhausted`, `invitation.rate-limited`): той самий вхід може
  пройти пізніше без іншої дії.

Поле `outcome` події завершення — за тим, чим закінчився виклик: значення —
`ok`; `CommandFailure` — мапа коду вище. Поле `transaction` — за кінцем
останньої транзакції виклику (виклик із кількома транзакціями — `start`,
`bindFileStore`, `checkUpload` — за останньою), за першим правилом, що
підходить:

1. `BEGIN` не надсилали (відмова до бази, виклик без транзакції) — `none`;
2. `COMMIT` транзакції запису надіслано, а його результат невідомий (обрив,
   `25P03`/`25P04`, відмова без SQLSTATE) — `unknown`;
3. `COMMIT` відповів тегом `COMMIT` — `committed`; так само виклик
   `READ ONLY`, що повернув значення, хоч `COMMIT` кинув чи відповів іншим
   тегом (записів немає, значення стоїть);
4. будь-який інший кінець після `BEGIN` — `rolled_back`: `ROLLBACK`, `COMMIT`
   з іншим тегом, утрата з'єднання до надсилання `COMMIT`, виклик
   `READ ONLY`, що відмовив на `COMMIT`, `BEGIN`, надісланий і відмовлений.
   Залишковий стан «`BEGIN` надіслано, `COMMIT` ні» (кінець оболонки кинув
   усередині) — теж `rolled_back`; «`COMMIT` надіслано, кінця немає» у
   транзакції запису (режим `commitFailure: "judge"`) — `unknown`; у
   транзакції читання збій `COMMIT` без значення — `rolled_back` (правило 4).

`readParts`, що повернув значення з частинами-відмовами, — `outcome: "ok"`
і `counts.partsFailed` > 0, а `transaction` — за тим самим правилом.
Аномалія відповіді на виклику, що повернув значення, —
`runtime.database-error` без `code`.

**Невідомий `COMMIT` (#856 п. 2).** Кожен невідомий результат `COMMIT`
(`terminalOf` дав `command.unavailable` з `fate: "unknown"`) дає
`runtime.database-error` з причиною для оператора незалежно від SQLSTATE
(зокрема `25P03`/`25P04` і обрив з кодом).
Правило `logsDatabaseError`: `command.internal`, помилка без SQLSTATE або
`fate: "unknown"`.

**Результат агента — одне правило.** `AgentOutcome` має `verify` і
`refresh`; результат береться функцією від помилки, а не лише від коду:
`retry` — лише `not_applied` і код з таблиці повторюваних кодів T0;
`unknown` — `verify`; `applied` — `verify` з підказкою «запис стоїть:
прочитай об'єкти, не повторюй»; `command.stale-client` — `refresh` (`verify`
старший за `refresh`); решта — `AGENT_OUTCOMES` за кодом, побудований з
таблиці T0. Результат агента несе `fate` помилки. Підказка на `unknown` має
чотири частини правила «Messages for agents»: запис міг зберегтися чи ні;
повтор наосліп може дати дубль; прочитай об'єкти за ключем (для id, який дає
сервер, — за відмітними полями) і повтори лише відсутнє; код і `requestId`
для оператора.

**`ctx.diagnose`.** Контекст хука отримує `diagnose({ name, severity,
attributes? })` з іменем у просторі `app.`; подія йде в буфер виклику з
`callId`, `attempt`, `object` і `phase` хука й доставляється й після
відкату. До 16 подій `app.*` на виклик; понад — подія не додається,
`counts.dropped` події завершення росте. Поза своїм хуком — відмова, як
інші методи `ctx` (П4 §6.9). Поле `attributes` — клас «поле виробника»:
застосунок гарантує, що там лише ідентифікатори; платформа не фільтрує.

### 5.4 Ж3 Ідентифікатор у відповіді

**Межа хоста.** Шаблон створює `requestId` (UUID) на кожен вхідний запит,
серед них маршрути даних, MCP, сигналів і запрошень, до розбору тіла й
перевірки сесії. Маршрутам його несе внутрішній заголовок, який вхід завжди
перезаписує: значення клієнта не діє. Вхідний заголовок клієнта `requestId`
не задає, `traceparent` приймається лише як батьківський контекст. Відмова
`413`, яку будує сам вхід, теж несе `requestId`. Кожна неасетна відповідь
несе заголовок `Request-Id`. Обробник даних і MCP-вхід перевіряють `requestId`, який дав
хост, за шаблоном поля й недійсний замінюють власним UUID: обов'язкове
поле `requestId` їхніх подій — завжди їхнє власне перевірене значення.

**Відповідь на запит даних.** `dataResponseSchema` отримує
`requestId?`; кожна відповідь, яку дає сервер, — обробник даних і відмови
шаблону до нього (вартовий походження й сесії, межа розміру тіла, `catch`
функції даних) — несе `requestId` межі, і в `ok: true`, і в `ok: false`.
Без поля лишається лише відмова, яку синтезує сам клієнт, коли відповідь
сервера не є `DataResponse` (відмова походження Start у `data-transport.ts`
бачить лише `Error` без заголовків).

**Обробник даних.** `createDataHandler(runtime, { diagnostics? })`: опція
`log` зникає; без `diagnostics` — типовий приймач T3 (§5.2). Обробник
отримує `CallContext` четвертим аргументом і кличе рантайм через
`withRequest`. Обробник видає одну `data.request` на виклик; виняток, що не
`CommandFailure`, — `outcome: "failed"`, `code: "command.internal"` і
причина для оператора. Між Ж3 і Ж4 шаблон опції `diagnostics` не передає.

**MCP-вхід і каталог інструментів.** `AgentToolCatalog.call(session, name,
input, context?: CallContext)`: каталог кличе рантайм через
`withRequest(context)`. MCP-вхід отримує опцію `requestIdOf?(request) =>
string` (без неї — UUID на HTTP-запит) і передає `CallContext` у `call`.
Кожен результат інструмента — успіх і помилка — несе `requestId` у
`_meta["simetra/requestId"]`, помилка — ще й поле `requestId` в
`AgentToolError`. Подію `agent.call` і опцію `diagnostics` MCP-входу будує
Ж4. Журналу через MCP `notifications/message` немає (ADR-0172).

**Designer (ADR-0173).** Приймач designer пише в stderr
(stdout — канал протоколу MCP) по рядку JSON на подію: усі поля події й для
`runtime.hook-error` та `runtime.internal-error` — `name` і `message` причини,
коли вона — виняток (`cause.kind` `exception`); текст бази без прапорця не
друкується. Ж3 додає прапорець CLI
`--full-database-errors`: тоді й причину для оператора
`runtime.database-error` цілком. Інструмент даних
створює `requestId` на початку виклику, до перевірки політики. Помилка
інструмента даних — `data.error` і поруч `data.requestId`; це стосується
кожної `data.error`, зокрема відмови політики. Прапорець
`--full-database-errors` діє на `data-read` і `data-command`.

