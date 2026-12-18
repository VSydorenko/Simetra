# Технологічний журнал, зріз А: подія T0, доставка після виклику, ідентифікатор у відповіді, приймач шаблону, канал браузера

Issue: #866 — статус у GitHub (`track`), не в цьому файлі
Glossary: [технологічний журнал](../../GLOSSARY.md), [подія діагностики](../../GLOSSARY.md), [виклик рантайму](../../GLOSSARY.md), [подія завершення](../../GLOSSARY.md), [спроба транзакції](../../GLOSSARY.md), [ідентифікатор запиту](../../GLOSSARY.md), [приймач журналу](../../GLOSSARY.md), [причина для оператора](../../GLOSSARY.md), [повний режим журналу](../../GLOSSARY.md), [ініціатор](../../GLOSSARY.md), [стан транзакції](../../GLOSSARY.md), [канал помилок браузера](../../GLOSSARY.md) · ADR: [ADR-0172](../../adr/0172-tech-journal-event-port-after-call.md), [ADR-0173](../../adr/0173-journal-safe-fields-by-default.md), [ADR-0108](../../adr/0108-agent-call-events-via-opentelemetry.md) · Parent: [П4](2026-10-26-p4-runtime-design.md) §6.5, §6.10; [П4-F](2026-11-24-p4-f-agents-design.md) §5.4
Mechanisms touched: оболонка транзакції T3 (`packages/simetra/src/server/transaction.ts`, блок #368); помилки T3 (`server/errors.ts`, `server/agent/errors.ts`); обробник даних (`server/data-handler.ts`, [Читання даних](../../architecture/data-read.md) «Конверт і обробник»); MCP-вхід (`shell/mcp/entry.ts`); діагностика ядра даних T4 (`data/store/types.ts` `CoreLogEntry`); designer (`packages/designer/src/tools/data-tools.ts`); шаблон хоста ([Шаблон хоста](../../architecture/host-template.md))

## 1. Мета

Агент-розробник за ідентифікатором запиту з будь-якої відповіді знаходить
у журналі хоста причину збою: який виклик рантайму, яка спроба транзакції,
який код і стан транзакції, хто діяв і від чийого імені. Сьогодні платформа
не має ні ідентифікатора випадку, ні структурованого запису: відмови не
лишають сліду, хост отримує сирий виняток синхронно всередині транзакції, а
шаблон друкує рядки `console.*`, зокрема значення рядків із `DETAIL` бази.
Після зрізу А кожна подія — закрита типізована структура T0 без значень
даних; хост отримує пакет подій виклику лише після його кінця; кожна
відповідь несе `requestId`; шаблон пише події JSON за моделлю логів
OpenTelemetry, а помилки браузера доходять до того самого журналу. Подію
розширюють додаванням поля чи імені, не ламаючи контракту.

## 2. Поза обсягом

- Історія версій об'єкта («хто, коли й що змінив», платформна спека Р28) —
  окремий механізм у транзакції, окрема спека й рішення власника; строки її
  зберігання — там само.
- Журнал підтверджених бізнес-подій у транзакції (`ctx.audit`) — не
  будується: «хто що змінив» належить історії версій; предметні журнали —
  каталоги застосунку.
- Надійні побічні дії й outbox бізнес-подій — #458.
- Ліміти дій застосунку («N дій на добу») — транзакційний стан застосунку,
  не технологічний журнал.
- Колонка `act` у журналі прав — #388.
- Метрики й траси — лише межа (§5.7); реалізація адаптера — окремий issue.
- Довговічний облік невдалих спроб (власна транзакція чи стійка черга) —
  технологічний журнал губить пакет при падінні процесу (ADR-0172).
- Строк зберігання й ротація журналу — система логів хоста (ADR-0108).
- Квитанції `run` (#111): з ними стан `unknown` розв'язується запитом
  квитанції; до них — правило агентові §5.3.
- Звіт методу `reconcileFiles` (`ReconcileLogEntry`) — результат службової
  операції для її викликача, не подія діагностики; метод лише видає подію
  завершення.
- Клас `53` на відкритті транзакції (#856 п. 1) — окремо.
- Показ `requestId` користувачеві на екрані помилки (T5) — окремий issue.

## 3. Блоки

Порядок: Ж1 → #368 → Ж2 → Ж3 → Ж4 → Ж5. Блок #368 — оболонка транзакції з
власним планом; тут — лише його межа з журналом (§5.2).

| Блок | Обсяг | Готово, коли | Залежить від |
| --- | --- | --- | --- |
| Ж1 Подія й порт T0 | `DiagnosticEvent` (Zod, закрита, версія `1`), перелік імен подій із дозволеними групами, класи полів, `OperatorCause`, `causeOf`, схема причини браузера, `DiagnosticRecord`, `DiagnosticSink`, `CallContext`, схема `initiator` у claims; експорт із `simetra/model` | тести схеми: кожне поле має рядок класу, поле класу «значення» в схемі події відсутнє, невідоме поле, ім'я поза переліком і група, не дозволена імені, відхиляються; `causeOf` повертає причину для будь-якого значення (зокрема відкликаного `Proxy` і `TypeError` без власного `name`) і обрізає розміри; claims з `initiator` без `system: true` відхиляються | — |
| #368 Буфер і доставка | буфер `DiagnosticRecord` на виклик рантайму, основна доставка в `DiagnosticSink` після долі з'єднання й поза кадром команди; `callId`, `attempt`; наявні місця `log` T3 стають подіями подробиць §5.2; тип `LogEntry` і опція `log` T3 зникають; приймач designer замість `logRuntimeEntry` (§5.4, без прапорця) | оракул #368 зелений за таблицею доставки §5.2; страж джерел: жодного виклику приймача всередині тіла транзакції; `grep -rnw "LogEntry" packages/simetra/src packages/designer/src` порожній | Ж1 (`DiagnosticSink`, `DiagnosticRecord`, `causeOf`) |
| Ж2 Подія завершення й стан транзакції | `runtime.call` на кожен виклик рантайму; `withRequest`; `requestId` і `traceparent` у подіях; атрибуція; `commitUnknown` у `CommandError` замість `FileAttachFailure`; подія невідомого `COMMIT` (#856 п. 2); результат агента `verify`; `initiator` у `systemSession`; `ctx.diagnose` | тест на кожен метод `CommandRuntime`: одна `runtime.call` на виклик, зокрема на відмову до бази; повнота — таблиця `Record` за ключами інтерфейсу, що не компілюється без рядка; DB-тест: обрив на `COMMIT` дає `commitUnknown: true`, `transaction: "unknown"` і причину для оператора; агент на `commitUnknown` отримує `verify`; `ctx.diagnose` понад межу — `counts.dropped`, подія хука доставлена й після відкату, поза хуком — відмова; `withRequest` з недійсним `requestId` — `command.invalid` `request-id`, недійсний `traceparent` — подія без `traceId` | Ж1, #368 |
| Ж3 Ідентифікатор у відповіді | `requestId` на межі хоста (шаблон: маршрути даних, MCP, сигналів, запрошень; вартовий, межа тіла й `catch` функції даних); `CallContext` обробника даних і каталогу інструментів агента; поле `requestId` у кожній відповіді сервера на запит даних і в кожному результаті інструмента MCP; подія `data.request` і приймач обробника даних замість `log`; прапорець designer `--full-database-errors` | тест: відповідь `ok: true` і `ok: false`, зокрема відмова вартового й межі тіла шаблону, несе той самий `requestId`, що й події запиту; результат MCP несе `requestId` в успіху й помилці; designer типово друкує текст винятку хука й не друкує `DETAIL`, з прапорцем — друкує | Ж1, #368, Ж2 (`withRequest`) |
| Ж4 Приймач шаблону | `createJournal` шаблону: JSON-рядок за моделлю логів OpenTelemetry у stdout, OTLP за змінними OpenTelemetry, рівень, повний режим, обмежена черга з окремою часткою браузера й лічильник втрат; опція `diagnostics` MCP-входу й подія `agent.call`, `onAgentCall` і `agent-call-log.ts` зникають; кожен серверний `console.*` шаблону — подія `host.*` | тести: типово причина для оператора не серіалізується, у повному режимі — так; переповнення черги дає `journal.dropped` з лічильником, запис браузера не витісняє серверного; збій експорту не ламає запиту; `agent.call` з невідомим інструментом несе `agent.tool` `<invalid>`; лінт `no-console` на коді шаблону з винятками лише з §5.5 | Ж1, #368, Ж2, Ж3 |
| Ж5 Канал помилок браузера | рантайм даних T4 видає `DiagnosticRecord` замість `DataLogEntry` і `CoreLogEntry`; збирач браузера шаблону; маршрут прийому хоста з межами розміру й частоти й переліком полів за іменем; джерело `browser` | тести маршруту: тіло понад межу — `413`, понад частоту — `429`, ім'я поза дозволеним (зокрема `data.request`) чи заборонена група — `400`; сервер перезаписує поля §5.6; T4 під SSR видає `source: "server"` прямо в журнал; e2e: необроблений виняток у браузері дає подію `client.error` у stdout сервера з тим самим `fingerprint` | Ж1, Ж4 (`createJournal`) |

## 4. Інтерфейси

| Інтерфейс | Вид | Блок-власник | Споживачі | Визначено |
| --- | --- | --- | --- | --- |
| `DiagnosticEvent`, перелік імен і дозволених груп, класи полів | тип T0 (Zod) | Ж1 | #368, Ж2, Ж3, Ж4, Ж5 | §5.1 |
| `OperatorCause`, `causeOf`, схема причини браузера | тип, функція й схема T0 | Ж1 | #368, Ж2, Ж3, Ж4, Ж5 | §5.1 |
| `DiagnosticRecord`, `DiagnosticSink` | порт T0 | Ж1 | #368, Ж2, Ж3, Ж4, Ж5 | §5.1 |
| `CallContext` | тип T0 | Ж1 | Ж2, Ж3 | §5.1 |
| схема `initiator` у claims | тип T0 | Ж1 | Ж2 | §5.1 |
| опція `diagnostics` `createCommandRuntime`; типовий приймач; буфер виклику; `callId`, `attempt` | API T3 | #368 | Ж2, Ж3, Ж4 | §5.2 |
| приймач designer | CLI | #368 | Ж3 | §5.4 |
| подія `runtime.call`; `CommandRuntime.withRequest` | подія й API T3 | Ж2 | Ж3, Ж4 | §5.3 |
| `CommandError.commitUnknown` (у процесі й у формі передачі) | тип T0 | Ж2 | Ж3, T4 | §5.3 |
| результат агента `verify` | тип T3 | Ж2 | Ж3 | §5.3 |
| `systemSession(userId, { initiator })` | API T3 | Ж2 | код хоста й застосунку | §5.3 |
| `ctx.diagnose` | API хука | Ж2 | застосунок | §5.3 |
| поле `requestId` у `DataResponse` і в результаті MCP | конверт T0 / результат T6 | Ж3 | T4, агент | §5.4 |
| `CallContext` і опція `diagnostics` обробника даних; `CallContext` у `AgentToolCatalog.call`; `requestIdOf` MCP-входу | API T3 / T6 | Ж3 | Ж4 | §5.4 |
| подія `data.request` | подія T3 | Ж3 | Ж4 | §5.4 |
| прапорець designer `--full-database-errors` | CLI | Ж3 | розробник | §5.4 |
| опція `diagnostics` MCP-входу; подія `agent.call` | API і подія T6 | Ж4 | шаблон | §5.5 |
| `createJournal`, змінні `SIMETRA_JOURNAL_LEVEL`, `SIMETRA_JOURNAL_FULL` | API і env шаблону | Ж4 | Ж5 | §5.5 |
| опція `diagnostics` рантайму даних T4; події `data.<вид>` | API і подія T4 | Ж5 | шаблон | §5.6 |
| маршрут прийому помилок браузера | HTTP шаблону | Ж5 | збирач браузера | §5.6 |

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
група, якої рядок імені не називає, — відмова схеми. Кожне поле всередині
групи `database`, `client`, `http` і `agent` необов'язкове, крім названих
у таблиці імен.

| Поле | Тип | Сенс |
| --- | --- | --- |
| `method` | ім'я методу `CommandRuntime` чи `start` | який виклик рантайму |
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
| `agent` | `tool` — ім'я інструмента каталогу за граматикою `^[A-Za-z0-9_.-]{1,64}$`, інакше сталий `<invalid>` (текст абонента в журнал не йде); `inputHash` (64 hex) | виклик інструмента агента |
| `http` | `route` (шаблон маршруту хоста, ≤ 128), `status` (ціле) | межа хоста |
| `client` | `kind` (`error` \| `unhandled-rejection` \| `render` \| `router` \| `snapshot`), `errorName` (≤ 64), `fingerprint` (64 hex), `frames` (до 5 рядків `<файл>:<рядок>:<колонка>`, ≤ 256, без query), `build` (≤ 64), `clientTime` (ISO), `requestId` (останньої відповіді сервера, яку бачив браузер; шаблон як у `requestId`) | помилка браузера |
| `attributes` | до 16 ключів `^[a-z][a-z0-9_.]{0,63}$` → рядок ≤ 256 \| скінченне число \| булеве | поля подій `app.*`, `host.*` і `journal.*` |

**Атрибуція** `actor`: `kind` (`human` \| `agent` \| `machine` \| `system`
\| `anonymous`), `userId?` (UUID — `sub` claims), `agentClient?` (`act.sub`,
≤ 512), `pin?` (UUID — закріплення скоупу), `initiator?`. Вид виробник
виводить із claims: `system: true` — `system`; `principal_key` —
`machine`; `act` — `agent`; claim аноніма профілю — `anonymous`; інакше —
`human`. `actor` є лише в події виклику з сесією, яку рантайм прийняв
(claims пройшли `sessionClaimsSchema`); виклик без сесії (`start`, методи
сховища файлів, `principalEnroll`, `principalSession`, `systemSession`) чи
з відхиленою сесією — без `actor`. Ефективного користувача судить база (`current_user_id()`), тож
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
| `runtime.database-error` | T3, #368 | `error` | `callId`, `database`, `code` | `requestId`, `traceId`, `spanId`, `attempt`, `object`, `operation`, `phase` | помилка бази чи виняток (аномалія відповіді) |
| `runtime.hook-error` | T3, #368 | `error` | `callId`, `attempt`, `object`, `phase` | `requestId`, `traceId`, `spanId`, `operation` | виняток |
| `runtime.late-action` | T3, #368 | `warn` | `callId` | `requestId`, `traceId`, `spanId`, `attempt` | — |
| `runtime.release-error` | T3, #368 | `warn` | `callId` | `requestId`, `traceId`, `spanId`, `attempt` | виняток |
| `runtime.after-commit-error` | T3, #368 | `error` | `callId` | `requestId`, `traceId`, `spanId` | виняток |
| `runtime.buffer-overflow` | T3, #368 | `warn` | `callId`, `counts` (`dropped`) | `requestId`, `traceId`, `spanId` | — |
| `app.*` | `ctx.diagnose`, Ж2 | від застосунку | `callId` | `requestId`, `traceId`, `spanId`, `attempt`, `object`, `operation`, `phase`, `attributes` | — |
| `data.request` | обробник даних, Ж3 | `info`; `failed` — `error` | `requestId`, `outcome`, `durationMs` | `traceId`, `spanId`, `code`, `reason`, `actor` | виняток (`command.internal` обробника) |
| `data.<вид>` | рантайм даних T4, Ж5 | таблиця §5.6 | таблиця §5.6 | таблиця §5.6 | таблиця §5.6 |
| `agent.call` | MCP-вхід, Ж4 | `info`; помилка — `warn` | `requestId`, `agent`, `outcome`, `durationMs`, `actor` | `code`, `counts` (`rows`) | — |
| `client.error` | канал браузера, Ж5 | `error` | `client` (`kind`, `fingerprint`) | `counts` (`count`), `http` (`route`) | лише коли сервер зібрано в режимі розробки (§5.6) |
| `host.*` | шаблон хоста, Ж4 | від хоста | — | `requestId`, `traceId`, `spanId`, `http`, `code`, `attributes` | виняток |
| `journal.dropped` | приймач шаблону, Ж4 | `warn` | `counts` (`dropped`) | `attributes` (`source`) | — |
| `journal.export-failed` | приймач шаблону, Ж4 | `warn` | — | `http` (`status`), `attributes` (`error` — ім'я помилки) | — |
| `journal.full-mode` | приймач шаблону, Ж4 | `warn` | — | — | — |

Загальні поля `schema`, `eventId`, `time`, `name`, `severity`, `source`
має кожна подія. Обов'язкові поля виробник будує лише з власних значень
(ідентифікатори, які створив сам, лічильники, перелічення), тож їх перевірка
не відмовляє. Поле з зовнішнього джерела (`reason`, поля `database`,
`agentClient`, `attributes`, поля `client`) необов'язкове: значення, що не
проходить правило свого класу чи межу довжини, виробник не включає й не
кидає — збій журналу не змінює виклику.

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
| ідентифікатор | UUID, коди й причини з переліків, SQLSTATE, імена схеми, таблиці, колонки й обмеження, `requestId`, `callId`, `traceId`, ім'я методу й інструмента, ключований хеш входу, лічильники, тривалість, шаблон маршруту, кадри стеку браузера | будь-де |

**Причина для оператора** — тип T0 у процесі; платформа її не серіалізує,
крім каналу браузера, коли сервер зібрано в режимі розробки (§5.6):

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
`stack` ≤ 16 КіБ. Сирий виняток порт не передає.

**Причина браузера** — схема T0 `browserCauseSchema` (Zod, закрита):
`{ kind: "exception", name: ≤ 64, message: ≤ 8 КіБ, stack?: ≤ 16 КіБ }`,
лише рядки. Сервер приймає її лише в режимі розробки й будує причину
наново через `causeOf` з прийнятого значення.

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
чергу тримає приймач шаблону (§5.5).

**Розширення без зламу.** У межах `schema: 1` дозволено лише додати
необов'язкове поле, групу чи ім'я в перелік. Зміна сенсу чи типу поля,
вилучення поля, нове значення `severity`, `outcome`, `transaction` чи
`source` — `schema: 2` і рядок у цій спеці.

### 5.2 #368 Буфер і доставка

Блок #368 будує оболонку транзакції; тут — лише її межа з журналом
(ADR-0172). Опція `log` і тип `LogEntry` зникають; `createCommandRuntime`
отримує `diagnostics?: DiagnosticSink`. Designer, який сьогодні передає
`log: logRuntimeEntry`, у тому самому блоці отримує свій приймач (§5.4, без
прапорця). Без неї — типовий приймач T3: кожна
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
| пізня дія ручки транзакції — місце, яке створює #368 | `runtime.late-action`, щонайбільше одна на чергу |
| виняток звільнення з'єднання після `COMMIT` | `runtime.release-error` |
| виняток `afterCommit` чи відмова `defer` | `runtime.after-commit-error` |
| перевірка на створенні рантайму (`inspect`), помилки частин `readParts` | ті самі імена, `callId` виклику `start` чи `readParts` |

**Доставка:**

| Подія виникла | Куди | Коли доставлено |
| --- | --- | --- |
| усередині виклику: будь-яка спроба транзакції, черга, хук, `inspect`, частина `readParts` | буфер виклику | одним пакетом, коли визначено долю з'єднання останньої спроби, кадр команди закрито й результат виклику визначено, до повернення результату викликачеві |
| між спробами транзакції | буфер виклику | тим самим пакетом; між спробами приймач не викликається |
| пізня дія після доставки | нікуди: лише відмова викликачеві | — |
| `afterCommit` чи `defer` | окремий пакет | коли дія завершилась; щонайбільше один пакет на виклик |
| буфер повний | остання подія в буфері — `runtime.buffer-overflow` з `counts.dropped` | тим самим пакетом |

Буфер виклику — до 64 записів; місце для події завершення (Ж2) і
`runtime.buffer-overflow` зарезервоване. Пакет, не доставлений через
падіння процесу, губиться (ADR-0172). Виклик рантайму з приймача — нова
незалежна команда, а не `command.nested`. Страж джерел #368: жодного
виклику приймача всередині тіла транзакції.

Між #368 і Ж4 шаблон не передає рантайму опції `diagnostics`: діє типовий приймач.

### 5.3 Ж2 Подія завершення й стан транзакції

**Подія завершення.** Кожен метод інтерфейсу `CommandRuntime`, крім
властивості `catalog` і `withRequest`, видає рівно одну `runtime.call` на
виклик, зокрема на відмову до бази (`command.invalid`,
`command.unauthenticated`, `command.nested`). `createCommandRuntime` видає
`runtime.call` з `method: "start"` у приймач зі своїх опцій. Повноту тримає
таблиця T3 `Record<ключ методу, …>`, що не компілюється без рядка. Подія
несе лічильники виклику: `run` — `operations`, `phases`, `rows`;
`readParts` — `parts`, `partsFailed`.

**Контекст запиту.** `runtime.withRequest(context: CallContext):
CommandRuntime` повертає вид того самого рантайму, виклики якого несуть
`requestId` і батьківський контекст. Без нього T3 створює `requestId` сам
(UUID) на кожен виклик. `traceparent` T3 перевіряє за W3C (версія `00`,
ненульові ідентифікатори); недійсний — ігнорується, без відмови.
`requestId` поза шаблоном поля — відмова `withRequest` з `command.invalid`
`reason: "request-id"`.

**Атрибуція.** Поле `actor` кожної події виклику T3 будує з claims сесії
(§5.1). `systemSession(userId, { initiator? })` кладе `initiator` у claims;
поза службовою сесією поле `initiator` claims відхиляє.

**Стан транзакції в результаті (#862).** `CommandError` отримує
`commitUnknown?: true`: T3 ставить його, коли надіслав `COMMIT`, а відповідь
загублено (П4 §6.5 «Утрата з'єднання»). Поле йде у формі передачі
(`wireCommandErrorSchema`). `FileAttachFailure` зникає: `attachFile`
відхиляє звичайним `CommandFailure`, і викликач читає `commitUnknown`
помилки.

Поле `outcome` події завершення — за тим, чим закінчився виклик: значення —
`ok`; `CommandFailure` — мапа коду вище. Поле `transaction` — за кінцем
останньої транзакції виклику:

| Кінець | `transaction` |
| --- | --- |
| `COMMIT` відповів тегом `COMMIT` — запис і читання `READ ONLY` | `committed` |
| `commitUnknown` | `unknown` |
| `ROLLBACK` після `BEGIN`, зокрема `readParts` з частинами, що відмовили, і повтор, що вичерпав спроби | `rolled_back` |
| відмова до `BEGIN`; виклик без транзакції (`systemSession`, `principalSession` до бази) | `none` |

`readParts`, що повернув значення з частинами-відмовами, — `outcome: "ok"`
і `counts.partsFailed` > 0.

**Невідомий `COMMIT` (#856 п. 2).** Кожен `commitUnknown` дає
`runtime.database-error` з причиною для оператора незалежно від SQLSTATE.
Правило `logsDatabaseError`: `command.internal`, помилка без SQLSTATE або
`commitUnknown`.

**Агентові на `unknown`.** `AgentOutcome` отримує `verify`. Помилка з
`commitUnknown` дає агентові `outcome: "verify"` (а не `retry` коду
`command.unavailable`) і підказку з чотирма частинами правила «Messages for
agents»: запис міг зберегтися чи ні; повтор наосліп може дати дубль;
прочитай об'єкти за ключем (для id, який дає сервер, — за відмітними
полями) і повтори лише відсутнє; код `command.unavailable` і `requestId` для
оператора. Результат агента береться функцією від помилки, а не лише від
коду.

**`ctx.diagnose`.** Контекст хука отримує `diagnose({ name, severity,
attributes? })` з іменем у просторі `app.`; подія йде в буфер виклику з
`callId`, `attempt`, `object` і `phase` хука й доставляється й після
відкату. До 16 подій `app.*` на виклик; понад — подія не додається,
`counts.dropped` події завершення росте. Поза своїм хуком — відмова, як
інші методи `ctx` (П4 §6.9). Поле `attributes` — клас «ідентифікатор»:
застосунок відповідає, щоб значень даних там не було.

### 5.4 Ж3 Ідентифікатор у відповіді

**Межа хоста.** Шаблон створює `requestId` (UUID) на кожен вхідний запит
маршрутів даних, MCP, сигналів і запрошень, до розбору тіла й перевірки
сесії; вхідний заголовок клієнта `requestId` не задає, `traceparent`
приймається лише як батьківський контекст. Відповідь несе заголовок
`Request-Id`.

**Відповідь на запит даних.** `dataResponseSchema` отримує
`requestId?`; кожна відповідь, яку дає сервер, — обробник даних і відмови
шаблону до нього (вартовий походження й сесії, межа розміру тіла, `catch`
функції даних) — несе `requestId` межі, і в `ok: true`, і в `ok: false`.
Без поля лишається лише відмова, яку синтезує сам клієнт, коли відповіді
сервера немає (відмова походження Start у `data-transport.ts`); тоді
транспорт бере `requestId` із заголовка `Request-Id`, якщо той є.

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

**Designer (ADR-0173).** Приймач designer (будує #368) пише в stderr
(stdout — канал протоколу MCP) по рядку JSON на подію: усі поля події й для
`runtime.hook-error` — `name` і `message` причини. Ж3 додає прапорець CLI
`--full-database-errors`: тоді й причину для оператора
`runtime.database-error` цілком. Помилка інструмента даних designer несе
`requestId`.

### 5.5 Ж4 Приймач шаблону

`createJournal({ env?, write?, fetch? })` у шаблоні повертає
`DiagnosticSink` і `host(name, severity, fields?, cause?)` — подію простору
`host.`. Один екземпляр на процес; його отримують рантайм, обробник даних,
MCP-вхід, серверний рантайм даних T4 (Ж5) і маршрут Ж5.

**MCP-вхід.** Опція `onAgentCall` стає `diagnostics?: DiagnosticSink`
(без неї — типовий приймач T3); на кожен виклик інструмента вхід видає
`agent.call` з `requestId` запиту. Ім'я інструмента поза граматикою —
`agent.tool: "<invalid>"`.

**Формат.** Без змінних експортера — один JSON-рядок на подію в stdout за
моделлю даних логів OpenTelemetry: `Timestamp` і `ObservedTimestamp`
(наносекунди Unix рядком), `SeverityText`, `SeverityNumber` (`debug` 5,
`info` 9, `warn` 13, `error` 17), `EventName` = `name`, `TraceId`,
`SpanId`, `Resource` (`service.name` з `OTEL_SERVICE_NAME`, типово
`unknown_service`), `InstrumentationScope` `simetra`, `Attributes` — поля
події, вкладені групи через крапку (`database.sqlstate`, `actor.kind`).
Зі змінною `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` чи
`OTEL_EXPORTER_OTLP_ENDPOINT` — OTLP/HTTP JSON через `fetch` пакетами.
Зразок перетворення — нинішній `agent-call-log.ts`; він зникає разом з
`AgentCallEvent`, `OnAgentCall` і опцією `onAgentCall` MCP-входу: подія
виклику агента — `agent.call` цього журналу (поправка П4-F §5.4 — задача 0
плану Ж4).

**Рівень.** `SIMETRA_JOURNAL_LEVEL` (`debug` \| `info` \| `warn` \|
`error`, типово `info`) відсікає події нижчого рівня. Недійсне значення —
відмова старту шаблону з повідомленням за правилом «Messages for agents».

**Повний режим (ADR-0173).** `SIMETRA_JOURNAL_FULL=1` — приймач серіалізує
причину для оператора в атрибути `cause.*`; на старті — подія
`journal.full-mode`. Типово причина не серіалізується ні в stdout, ні в
OTLP.

**Черга.** OTLP — обмежена черга до 1024 записів, з них не більше 256 —
записи `source: "browser"`. Переповнення відкидає нові записи й рахує їх
окремо за джерелом; запис браузера ніколи не витісняє серверного.
Лічильник іде подією `journal.dropped` (`attributes.source`) у наступному
успішному пакеті чи в stdout. Збій експорту — подія
`journal.export-failed` у stdout, без тексту помилки; виклики не
чекають експорту. Шлях stdout не має черги.

**`console.*`.** Кожен серверний `console.*` шаблону стає подією `host.*`
з причиною для оператора замість сирого винятку: пул бази, пул
автентифікації, сесія, функція даних, маршрути сигналів і запрошень,
OAuth агента, відкладені дії, старт, помилка маршруту під SSR
(`router.tsx`, гілка `router.serverSsr` перед `dehydrate()`). Правило лінту
`no-console` на коді шаблону з винятками лише для: виводу приймача;
транспорту листа розробки (`mail-dev.ts`) — він друкує лист із кодом входу
чи посиланням запрошення (клас «секрет»), тож у журнал не йде ніколи, лише
прямий stdout поза production; браузерних місць, які Ж5 переводить на
збирач (`client.tsx`, гілка гідратації `router.tsx`). Документ механізму
[Шаблон хоста](../../architecture/host-template.md) отримує розділ журналу.

### 5.6 Ж5 Канал помилок браузера

**T4.** Рантайм даних (`createRuntime` застосунку, `DataRuntimeOptions`)
отримує `diagnostics?: DiagnosticSink` замість `log`; `DataLogEntry` і
`CoreLogEntry` зникають; без опції — `console.warn` подій рівня `warn` і
вище, без причини. `source` події — де працює рантайм: `server` під SSR
(`establishServerSession` шаблону), `browser` у клієнті. Серверний рантайм
даних шаблону отримує приймач Ж4 прямо; клієнтський — збирач браузера.
Об'єкт події — UUID з каталогу T4.

| Вид | Ім'я | Рівень | Поля | Причина |
| --- | --- | --- | --- | --- |
| `transport-failed` | `data.transport-failed` | `warn` | — | виняток |
| `full-truncated` | `data.full-truncated` | `warn` | `object`, `counts.limit` | — |
| `late-response` | `data.late-response` | `debug` | `reason` (`what`) | — |
| `listener-failed` | `data.listener-failed` | `error` | — | виняток |
| `removed-restored` | `data.removed-restored` | `info` | `object`, `counts.count` | — |
| `horizon-hidden` | `data.horizon-hidden` | `info` | `object`, `counts.count` | — |
| `rights-failed` | `data.rights-failed` | `warn` | — | — |
| `stale-age` | `data.stale-age` | `debug` | `counts.ageMs`, `object` | — |
| `revalidate-burst` | `data.revalidate-burst` | `debug` | `counts.objects`, `counts.views` | — |

Повноту тримає `Record` за видом T4, що не компілюється без рядка.

**Збирач браузера шаблону:** `window` `error` і `unhandledrejection`,
`onCaughtError`, `onUncaughtError` і `onRecoverableError` React, помилка
маршруту роутера в браузері, відмова знімка, події T4 рівня `warn` і вище.
Подія `client.error` несе `errorName`, `fingerprint` (SHA-256 від імені й
верхнього кадру), до 5 кадрів стеку без query, шаблон маршруту, `build`,
`clientTime` і `client.requestId` — ідентифікатор останньої відповіді
сервера, якщо є. Текст повідомлення — клас «значення»: збирач додає
причину браузера (`browserCauseSchema`) лише в збірці розробки. Межі
клієнта: однаковий `fingerprint` — один запис із лічильником
`counts.count`; до 20 подій на хвилину на сторінку; пакет до 8 КіБ;
відправка `fetch` з `keepalive` після паузи чи на `pagehide`.

**Маршрут прийому хоста.** `POST` маршрут шаблону приймає пакет
`{ event, cause? }[]`:

| Правило | Відповідь |
| --- | --- |
| запит не проходить правило походження ([Читання даних](../../architecture/data-read.md) «Конверт і обробник», `checkRequestOrigin`) | `403` |
| тіло понад 16 КіБ чи понад 20 подій | `413` |
| понад 60 подій на хвилину з однієї адреси; понад 60 з однієї сесії, коли вона є (обидві межі разом); понад 600 подій на хвилину на процес | `429` |
| подія не проходить `DiagnosticEvent`; ім'я не `client.error` і не ім'я таблиці T4 вище (`data.request` — ні); група поза дозволеними для браузера | `400`, пакет відхилено цілком |
| прийнято | `204` |

Дозволені групи браузера: `client.error` — `client`, `counts.count` (не
більше межі клієнта), `http.route`; `data.<вид>` — поля свого рядка
таблиці T4. Решта груп (`callId`, `attempt`, `traceId`, `spanId`, `method`,
`outcome`, `transaction`, `database`, `agent`, `attributes`, `code`,
`requestId`, `actor`) — відмова `400`. Сервер ставить `source: "browser"`,
`eventId`, `time` (мить прийому), `requestId` (запиту прийому), `severity`
з таблиці імен, `actor` з перевіреної сесії (без сесії — відсутній).
Причину браузера сервер приймає лише коли сам зібраний у режимі розробки
(власний режим сервера, а не ознака пакета): перевіряє
`browserCauseSchema` і будує причину через `causeOf`; інакше — відкидає.
Сесія не обов'язкова: помилка буває до входу. Відмови прийому рахує
подія `journal.dropped` (`attributes.source: "browser"`). Прийняті події
йдуть у приймач Ж4.

### 5.7 Межа метрик

Метрики й траси — похідні подій діагностики; їх видає адаптер хоста, не
платформа. Лічильники — за `source`, `name`, `method`, `code`, `outcome`,
`transaction`; гістограма — `durationMs`. Події `source: "browser"` не
входять у метрики серверних викликів. Мітка метрики ніколи не несе
`requestId`, `callId`, `eventId`, `userId` чи інших UUID. Реалізація
адаптера й метрики транспорту сигналу (#268) — окремі issue.

## 6. Безпека й цілісність даних

- **Класифікація на джерелі.** Подія не має поля класу «значення»; значення
  живуть лише в причині для оператора в процесі; секрети — ніде (§5.1).
  Типовий вивід шаблону й OTLP причини не несуть (ADR-0173).
- **Ідентифікатор у кожній відповіді.** `requestId` іде і в успіху, і у
  відмові, тож його наявність не розрізняє `no-right` і відсутній рядок
  (П4 §6.10). `requestId` — серверний; вхідний заголовок його не задає.
- **Ізоляція збою.** Приймач кличеться поза транзакцією й кадром команди;
  його виняток і відмова поглинаються; результат виклику не залежить від
  журналу (ADR-0172).
- **Недовірене джерело.** Подія браузера може бути підробленою, зокрема
  скриптом із підробленим `Origin`: сервер приймає лише імена й групи
  браузера, ставить ідентичність, час і рівень сам, обмежує розмір і
  частоту за адресою й сесією, тримає окрему частку черги, а метрики
  серверних викликів подій браузера не рахують; рядки йдуть у журнал лише
  як рядки JSON, тож перенос рядка в полі не підробляє запис.
- **Лист розробки** з кодом входу чи посиланням запрошення в журнал не йде
  (§5.5).
- **Атрибуція.** `userId` події — `sub` сесії; доказ ефективного
  користувача — база. `initiator` приймається лише в службовій сесії.
- **Повний режим** розкриває значення рядків у журналі хостингу — свідомий
  вибір оператора з подією `journal.full-mode` на старті.
- **Агент і `unknown`.** Агент не повторює запис наосліп після
  невідомого `COMMIT`: результат `verify` замість `retry` (#862).

## 7. Відкриті питання

Немає: дизайн технологічного журналу доручено архітекторці; рішення
власника — ADR-0173.
