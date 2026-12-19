# План #874 Ж2: подія завершення й стан транзакції

- **Статус:** чернетка на прийняття `chief-architect`. Розвилки «межа виклику проти `FileStoreError`» і «недійсний вхід `ctx.diagnose`» архітекторка закрила 19.12 (варіант А обох): Р-Ж2-6, Р-Ж2-12.
- **Issue:** #874 (віха М2j). Гілка `issue-874-zh2`, worktree `.worktrees/874-zh2`. Бриф Ж2 і порядок ліній — у теці брифів `866-logging` основного checkout (поза git). Закриває #862 і #856 п. 2.
- **Якорі після:** немає; блок стоїть на `main` після #368 (f0801ded4).
- **Лише CI:** повні рівні `unit`, `db`, `db-supabase`, `e2e`. Локально — `run-tests unit --filter <файл>` у задачах, DB — лише `run-tests db --filter <файл>` на вільному стеку пулу. Жодна задача не закінчується повним локальним прогоном; наприкінці блоку — `run-tests unit --changed`.
- **Спільні ресурси:** стеки postgres-пулу спільні — не зупиняти чужий; DB-тест не лишає об'єктів і називає їх хелперами тегу прогону. Нових об'єктів кластера (ролей, розширень) блок не додає.
- **Межі з лініями**: `src/data/**` не змінюється — відображення `commitUnknown` у стан мутації T4 робить client-data (#880, чекає на цей блок). Маршрути шаблону, `CallContext` обробника даних і MCP-входу — Ж3. Приймач шаблону — Ж4.
- **Push:** `pr-gate open --draft` з `Closes #874` після задачі 1, далі після кожної задачі. Land — архітекторка.

## Мета / Архітектура / Спека

**Мета.** Кожен виклик рантайму лишає в журналі рівно одну подію завершення: метод, результат, стан транзакції, остання спроба, тривалість, `requestId` і, коли сесію прийнято, атрибуція. Невідомий `COMMIT` бачать усі: викликач — у `commitUnknown` помилки, агент — у результаті `verify`, оператор — у події `runtime.database-error` з причиною. Жоден виняток не виходить з рантайму сирим.

**Архітектура.** Область виклику (`server/call-scope.ts`, `CallJournal`) — єдине сховище фактів виклику: контекст запиту, прийняті claims, стан останньої транзакції й номер її спроби, лічильники, лік відкинутих подій `app.*`. Кожен факт пише рівно одне місце: стан транзакції — кінець оболонки (`Transaction` у `server/db-transaction.ts`), claims — серіалізатор `claimsText` (`server/transaction.ts`), лічильники — таблиця методів. Подію завершення будує одне місце — `inCall` на межі виклику, у зарезервований слот буфера; там же межа перетворює виняток, що не `CommandFailure` і не `FileStoreError`, на `command.internal` з подією `runtime.internal-error`. `commitUnknown` живе лише в `CommandError`: ознака `Terminal.commitUnknown` і клас `FileAttachFailure` зникають.

**Спека.** `docs/superpowers/specs/2026-12-18-tech-journal-design.md` §3 рядок Ж2, §4, §6; частина «Сервер» `2026-12-18-tech-journal-server-design.md` §5.3 (зміст блоку), §5.1 (подія, `CallContext`, `initiator`, атрибуція), §5.2 (буфер і доставка). ADR-0172, ADR-0173. Механізм — `docs/architecture/server-transaction.md`.

## Глобальні обмеження

- Повна строгість (ADR-0153) для стану транзакції, `commitUnknown` і атрибуції: кожен інваріант нижче має тест, який названа мутація робить червоним. Мутації — лише на закоміченому дереві, файл повертається після кожної.
- Оракул оболонки #368 (`server/__tests__/db-transaction-oracle.test.ts` і модель `db-transaction-oracle-model.ts`) лишається зеленим. Зміна наявної клітинки очікування оракула — розвилка архітекторці, не тиха правка; нові виміри (стан транзакції, `commitUnknown` у `write`) додаються до моделі як чиста функція.
- Повідомлення — за `AGENTS.md` «Messages for agents». Діагностика — лише подіями журналу (скіл `tech-journal`), без `console.*`.
- Видима зміна для споживача поза §5.3 — розвилка архітекторці.
- Подія не несе значень: причина для оператора — лише в `DiagnosticRecord.cause`.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-Ж2-1 | **Один власник стану транзакції.** `CallJournal` тримає стан останньої транзакції виклику й номер її спроби. Пише його лише кінець оболонки (`#finish`/`#commit` `Transaction` і вхід `attempt` до `BEGIN`): `BEGIN` не надіслано (зокрема збій `connect`) — `none`; надіслано `BEGIN` — стан `begun`; надіслано `COMMIT` у рядку `commitFailure: "judge"` (запис) — `commit-sent`; у рядку читання збій `COMMIT` без значення — `rolled_back` (правило 4); тег `COMMIT` чи значення `READ ONLY` — `committed`; відомий кінець без фіксації — `rolled_back`; `commitUnknown` — `unknown`. Стан `commit-sent`, що лишився до кінця виклику (кінець кинув усередині, І-368-20), подія читає як `unknown`, а межа ставить `commitUnknown: true` на свій `command.internal`. `BEGIN`, надісланий і відмовлений, — `rolled_back` (правило 4); залишковий `begun` (кінець кинув до `COMMIT`) подія читає як `rolled_back`. Виклик із кількома транзакціями (`start`, `bindFileStore`, `checkUpload`) — за останньою. Подія не виводить `transaction` з `outcome`. | §5.3 — речення про `BEGIN` з відмовою, «за останньою» і стан після внутрішнього винятку кінця (задача 0) |
| Р-Ж2-2 | **`commitUnknown` — лише в `CommandError`.** `terminalOf` кладе `commitUnknown: true` у відмову `command.unavailable` після надісланого `COMMIT`; ознака `Terminal.commitUnknown` зникає, решта коду читає помилку. Діє для кожного режиму `write`, не лише `attachFile`: `run`, `acceptInvitation`, `principalEnroll` теж. Поле — у типі T0 `CommandError` і в `wireCommandErrorSchema` (`z.literal(true).optional()`); `errorToWire`/`errorFromWire` переносять його розгортанням `rest` — тест туди й назад. | §5.3 — «кожен `write`», П4 §6.5 «Утрата з'єднання» і профіль postgres §8.2 (рядок `attachFile`) — `commitUnknown` у помилці замість `FileAttachFailure` (задача 0) |
| Р-Ж2-3 | `FileAttachFailure` зникає разом з експортом; `attachFile` відхиляє `CommandFailure`. `grep -rnw FileAttachFailure packages docs .agents/skills` поза спекою журналу й закритими планами — порожній. | немає |
| Р-Ж2-4 | **Правило журналу помилки бази:** `logsDatabaseError` — `command.internal`, помилка без SQLSTATE або `commitUnknown` (зокрема `25P03`/`25P04` і обрив з кодом). Це змінює наявні клітинки оракула: множина журналу `LOGGED` моделі для відповідей `COMMIT`, що закривають сесію, у `write` і `write-attach` (`25P03`, `25P04`) — зміна, яку вимагає спека, а не розвилка; модель отримує нову відповідь `COMMIT` «обрив з SQLSTATE» (`57P01`). | П4 §6.5 — журнал на кожен `commitUnknown` (задача 0) |
| Р-Ж2-5 | **Подія завершення будується в `inCall`**, у зарезервований слот, останньою в основному пакеті. Побудова події не кидає й не змінює результату: кожне необов'язкове поле читається окремо й відкидається поодинці; обов'язкові (`callId`, `method`, `outcome`, `transaction`, `durationMs`) будуються з власних значень, тож подія є завжди. `outcome`: значення — `ok`; `CommandFailure` — `COMMAND_ERROR_OUTCOME` (T0); `FileStoreError` — мапа Р-Ж2-6. `severity`: `failed` — `error`, решта — `info`. `attempt` — лише коли `transaction` ≠ `none`. `code`, `reason`, `object`, `operation` — з помилки при відмові, кожне лише коли проходить свою схему. `durationMs` — `performance.now()` від входу до кінця, ціле. `counts.dropped` — лише відкинуті `app.*` (Р-Ж2-12); переповнення буфера лічить своя подія `runtime.buffer-overflow`. | немає |
| Р-Ж2-6 | **Межа виклику.** Схвалено архітекторкою 19.12 (А). `CommandFailure` і `FileStoreError` (оголошена відмова файлових методів) виходять як є. Будь-яке інше кинуте значення, класифіковане безпечно для `Proxy` (`failureOf` і така сама перевірка `FileStoreError` під `try`; виняток самої класифікації — у бік `command.internal`), — `CommandFailure` `command.internal` (з `commitUnknown: true`, коли стан останньої транзакції запису — `commit-sent` чи `committed`: викликач не знає, чи стоїть запис, тож байтів не видаляє й не повторює наосліп; `transaction` події — правда оболонки, `committed` лишається `committed` — на затвердження архітекторки) і подія `runtime.internal-error` з причиною `exception`. Мапа «`FileStoreError.reason` → `refused` \| `failed`» — `satisfies Record<…>` поряд із `FileStoreError` у T3 (`server/file-store.ts`): T0 не бачить типу причин T3 — відхилення від слова «T0» розвилки, суть та сама. `refused` — правило відмови (`too-large`, `foreign-bucket`, `binding-changed`, `no-binding`, `bad-limit`, `bad-key`), `failed` — стан середовища (`in-recovery`, `bad-listing`); виконавиця звіряє поділ із JSDoc методів. `runtime.call` для `FileStoreError` — `reason` = її причина, без `code`. Валідація опцій і каталогу `createCommandRuntime` до виклику `start` кидає як сьогодні, без події. | §5.1 — рядок імені `runtime.internal-error`; §5.3 — абзац «Межа виклику» з мапою `FileStoreError` і правилом ознаки після `committed` (задача 0) |
| Р-Ж2-7 | **`runtime.internal-error`** у переліку T0: рівень `error`, обов'язково `callId`, дозволено `requestId`, `traceId`, `spanId`, `attempt`; причина — виняток. Рядок класів полів, тест схеми. | §5.1 (задача 0) |
| Р-Ж2-8 | **Повнота.** Таблиця T3 `RUNTIME_METHODS: Record<RuntimeMethod, …>`, `RuntimeMethod` = ключі `CommandRuntime` без `catalog` і `withRequest`; рядок несе лічильники результату й ознаку «метод має сесію». Обгортка `inCalls` ітерує ключі таблиці, а не `Object.entries(methods)`. Лічильники: `run` — `operations` (операції входу), `phases` (`changes.length` результату), `rows` (ненульові рядки результату), лише на успіху; `readParts` — `parts`, `partsFailed`. Тест має власний `Record<RuntimeMethod, виклик>` і перевіряє, що множина викликаних методів дорівнює ключам таблиці й не порожня. | §5.3 — значення `phases` і `rows` (задача 0) |
| Р-Ж2-9 | **`withRequest(context)`** — синхронний: перевіряє `requestId` шаблоном T0 (відмова — `CommandFailure` `command.invalid` `reason: "request-id"`, кинута одразу), `traceparent` — за W3C (недійсний — тихо без `traceId`/`spanId`; `spanId` — `parent-id`). Повертає новий вид: ті самі методи з цим контекстом і власний `withRequest` (заміняє контекст). Без виду — новий UUID на кожен виклик. Контекст несе кожна подія виклику, зокрема пакета `afterCommit`. | немає |
| Р-Ж2-10 | **Атрибуція з тексту claims, що йде в базу.** `claimsText` (єдиний серіалізатор) після прийняття кладе в область виклику claims, розібрані з надісланого тексту, — лише коли вони проходять `sessionClaimsSchema` (для суду `service` — окремий `safeParse` лише для атрибуції: не кидає й відмов не змінює). `actor` будує одна функція з таблицею §5.1 (`system` → `system`, `principal_key` → `machine`, `act` → `agent`, claim аноніма профілю → `anonymous`, інакше `human`); `userId`, `agentClient`, `pin`, `initiator` — лише коли проходять свої схеми (`sub`, що не UUID, — законний для провайдера, але в подію не йде: `actor` без `userId`); провайдер для виду `anonymous` — з каталогу рантайму, як у `sessionKind`. Виклик, що не дійшов до `claimsText` (відмова до бази, анонім без бази), — без `actor`: §5.1 каже «лише», не «завжди». | §5.1 — речення: `actor` — з claims, які отримала база (задача 0) |
| Р-Ж2-11 | **`systemSession(userId, { initiator? })`**: `initiator` перевіряє `initiatorSchema` до будь-чого; недійсний — `command.invalid` `reason: "initiator"`. Claims — `serviceSession` з `initiator`. | §5.3 — код відмови (задача 0) |
| Р-Ж2-12 | **`ctx.diagnose({ name, severity, attributes? })`.** Схвалено архітекторкою 19.12 (А). У T0 `HookContext` (`model/runtime/module.ts`) і в `contextOf` (`server/hook-context.ts`). Поза своїм хуком — `misuse`, як інші методи. Недійсні `attributes` — подія без них; ім'я поза `app.` чи рівень поза переліком — подію не додано, `counts.dropped` події завершення росте; понад 16 `app.*` на виклик — так само. Ліміт і лік — у `CallJournal`. Подія — з `callId`, `attempt`, `object`, `phase` хука; живе в буфері виклику, тож доставлена й після відкату. JSDoc називає клас «поле виробника» і одним реченням — де шукати відкинуту подію (`counts.dropped` події `runtime.call`). | немає |
| Р-Ж2-13 | **`ctx` у дії `afterCommit`/`defer`.** Пакет `afterCommit` стає областю виклику на час дії (а не `outsideCall`); `misuse` поза активним кадром пише в область поточного виклику, коли вона є, інакше — у журнал черги. Так зловжитий `ctx` в дії потрапляє в пакет `afterCommit` і з `defer`, і без нього. Виклик рантайму з дії створює власну область (`inCall`). Запис після доставки пакета `afterCommit` — нікуди (відоме обмеження, як пізня дія §5.2). | §5.2 — рядок таблиці доставки про `ctx` у дії й відоме обмеження (задача 0) |
| Р-Ж2-14 | **Агент на `unknown`.** `AgentOutcome` отримує `verify`; `failureError` бере результат функцією від помилки: `commitUnknown` → `verify` і підказка з чотирьох частин §5.3, інакше — `AGENT_OUTCOMES` за кодом. | немає |
| Р-Ж2-15 | **Designer:** `runtimeDiagnostics` друкує `name` і `message` причини `exception` і для `runtime.internal-error` (як для `runtime.hook-error`): без цього розробник втратив би текст винятку, який раніше бачив сирим. `DETAIL` бази — ні. | §5.4 абзац «Designer» — одне слово (задача 0) |
| Р-Ж2-16 | **Minor Ж1:** відмова поля схеми події не пропонує «or omit it» полю, обов'язковому за таблицею імен для цього імені (`callId`, `counts.*`, `reason` `data.late-response`), і кореню `event`. Виконавиця обирає місце (текст поля чи доповнення правилом імені). | немає |

## Інтерфейси

- **Дає:** подію `runtime.call` і `runtime.internal-error` (Ж3, Ж4); `CommandRuntime.withRequest(context: CallContext): CommandRuntime` (Ж3); `CommandError.commitUnknown?: true` у процесі й у формі передачі (Ж3, T4 — #880); `AgentOutcome` `verify` (Ж3); `systemSession(userId, { initiator? })` (хост); `ctx.diagnose` (застосунок).
- **Бере (Ж1, #368):** `DiagnosticEvent`, `DIAGNOSTIC_EVENT_NAMES`, `COMMAND_ERROR_OUTCOME`, `CallContext`, `initiatorSchema`, `causeOf`, схеми груп (`model/runtime/diagnostics.ts`); `CallJournal`, `inCall`, `CALL_RECORDS_MAX` (`server/call-scope.ts`); `Transaction`, `terminalOf`, `attempt` (`server/db-transaction.ts`).

## Механізми блоку

| Концепт | Наявний механізм | Запит orient | Новий → задача |
| --- | --- | --- | --- |
| стан транзакції виклику | кінець оболонки `Transaction.#finish`/`#commit` | `orient Transaction` | факт у `CallJournal`, пише лише кінець — задача 2 |
| невідомий `COMMIT` | `Terminal.commitUnknown`, `FileAttachFailure` | `orient FileAttachFailure` | переноситься в `CommandError` — задача 2 |
| подія завершення, межа виклику | `inCall`, `inCalls` | `orient inCall` | наявний, розширюється — задача 3 |
| контекст запиту | немає (`CallContext` T0 без виробника) | `orient CallContext` | `withRequest` — задача 3 |
| атрибуція | серіалізатор `claimsText` | `orient claimsText` | наявний, пише в область — задача 4 |
| діагностика застосунку | `misuse` контексту хука | `orient contextOf` | `ctx.diagnose` — задача 5 |
| пакет `afterCommit` | `CallJournal.packet`, `settleOutcome` | `orient settleOutcome` | наявний — задача 5 |
| результат агента | `AGENT_OUTCOMES` за кодом | `orient failureError` | наявний, + функція від помилки — задача 6 |

## Інваріанти безпеки й цілісності

| # | Інваріант | Тест, що червоніє на дефекті (мутація словами) |
| --- | --- | --- |
| І-Ж2-1 | Обрив після надісланого `COMMIT` у кожному `write` (без SQLSTATE, `25P03`, `25P04`, обрив з SQLSTATE) дає `commitUnknown: true`, `transaction: "unknown"` і `runtime.database-error` з причиною — незалежно від SQLSTATE (`25P03`, обрив з кодом) | оракул: модель додає `commitUnknown` і `transaction` кожній клітинці; мутації — прибрати `commitUnknown` з `terminalOf`; повернути старе правило `logsDatabaseError` без `commitUnknown` |
| І-Ж2-2 | Внутрішній виняток кінця після надісланого `COMMIT` — `command.internal` з `commitUnknown: true`, `transaction: "unknown"`; до `COMMIT` — без ознаки | тест І-368-20: `write` після `COMMIT` — з ознакою; `read`/`snapshot` після `COMMIT` і будь-який режим до `COMMIT` — без ознаки, `rolled_back`; мутація — межа не читає стан `commit-sent` |
| І-Ж2-3 | `transaction` — лише з кінця оболонки: відмова після фіксації (`acceptInvitation`, `principalEnroll` з відмовою відповіді бази) — `refused` + `committed`; відмова до бази — `none`; `READ ONLY` зі значенням і збоєм `COMMIT` — `committed` | тест на кожне з чотирьох правил §5.3; мутація — вивести `transaction` з `outcome` |
| І-Ж2-4 | `commitUnknown` доживає форми передачі: `errorToWire` → `wireCommandErrorSchema.parse` → `errorFromWire` | тест туди й назад; мутація — прибрати поле зі схеми передачі (строга схема кине) |
| І-Ж2-5 | Рівно одна `runtime.call` на виклик кожного методу, зокрема на відмову до бази, і на `start` | тест за `Record<RuntimeMethod, …>`, множина методів не порожня; мутація — пропустити один метод в обгортці |
| І-Ж2-6 | `actor` — з claims, які отримала база: об'єкт сесії з геттером, що віддає інше `sub` після серіалізації, дає `userId` надісланого тексту; claims, що не пройшли `sessionClaimsSchema`, — без `actor`; прийнята сесія з `sub`, що не UUID (email), — `actor` без `userId`; `initiator` поза службовою сесією не потрапляє в подію | мутації — будувати `actor` з об'єкта; прибрати `safeParse` атрибуції; прибрати перевірку схеми `userId` |
| І-Ж2-7 | Агент на `commitUnknown` отримує `verify`, а не `retry` | мутація — `failureError` бере результат лише за кодом |
| І-Ж2-8 | Зловжитий `ctx` у дії `afterCommit` з `defer` і без нього — подія `runtime.hook-error` у пакеті `afterCommit`; `ctx.diagnose` не видає імені поза `app.` | мутація — повернути `outsideCall` для дії |
| І-Ж2-9 | Жоден виняток не виходить з методу сирим; `FileStoreError` виходить як є; виняток після `committed` (у `settleOutcome`, запуску `afterCommit`) дає `command.internal` з `commitUnknown: true` | мутації — межа пропускає будь-який `Error` (вхід «відкликаний `Proxy`»); межа ставить ознаку лише на `commit-sent` (кидок у `settleOutcome` після тегу `COMMIT`) |

## Задачі

### Задача 0 — Якорі й поправки спеки
Файли: цей план; `2026-12-18-tech-journal-server-design.md` §5.1–§5.4; `2026-10-26-p4-runtime-design.md` §6.5; `2026-11-08-postgres-profile-design.md` §8.2. Готово, коли `orient --plan` і `doc anchors <план>` чисті, а поправки за стовпцем «Вплив на спеку» внесено одним комітом `docs:`. Перевірка: `doc anchors && doc lint`.

### Задача 1 — T0: поле `commitUnknown`, ім'я `runtime.internal-error`, `ctx.diagnose` у типі, текст «omit»
Файли: `model/runtime/errors.ts`, `model/runtime/envelope.ts`, `model/runtime/diagnostics.ts`, `model/runtime/module.ts`, тести `model/__tests__`. Р-Ж2-2, Р-Ж2-7, Р-Ж2-16. Тип `ctx.diagnose` — у задачі 5 разом із реалізацією: CI робить typecheck після кожного push. Готово, коли тест туди й назад для `commitUnknown` (І-Ж2-4) і тести схеми й класів для нового імені зелені. Після задачі 0. Перевірка: `run-tests unit --filter diagnostics`, `run-tests unit --filter runtime-contracts`, `run-tests unit --filter mapping`.

### Задача 2 — Стан транзакції й `commitUnknown` в оболонці
Файли: `server/call-scope.ts`, `server/db-transaction.ts`, `server/errors.ts`, `server/transaction.ts`, `server/runtime.ts` (`attachFile`), `server/index.ts`, оракул і його модель, `file-attach.test.ts`, `db-transaction-paths.test.ts`. Р-Ж2-1…Р-Ж2-4. Готово, коли модель оракула дає `transaction` і `commitUnknown` кожній клітинці як чисту функцію правил §5.3, а оракул зелений; І-Ж2-1…І-Ж2-3 зелені й червоніють на своїх мутаціях; `FileAttachFailure` немає. Після задачі 1. Перевірка: `run-tests unit --filter db-transaction`, `run-tests unit --filter file-attach`.

### Задача 3 — Подія завершення, межа виклику, `withRequest`
Файли: `server/call-scope.ts`, `server/runtime.ts`, `server/file-store.ts` (мапа причин), тести `runtime.test.ts`/`call-scope.test.ts`. Р-Ж2-5…Р-Ж2-9. Готово, коли І-Ж2-5 і І-Ж2-9 зелені й червоніють на своїх мутаціях; `withRequest` з недійсним `requestId` — `command.invalid` `request-id`, з недійсним `traceparent` — події без `traceId`; кожна подія виклику несе `requestId`. Після задачі 2. Перевірка: `run-tests unit --filter runtime`, `run-tests unit --filter call-scope`.

### Задача 4 — Атрибуція й `initiator`
Файли: `server/transaction.ts` (`claimsText`), `server/call-scope.ts`, `server/runtime.ts` (`systemSession`, `serviceSession`), тести. Р-Ж2-10, Р-Ж2-11. Готово, коли І-Ж2-6 зелений і червоніє на обох мутаціях; `systemSession` з `initiator` дає claims, що проходять `sessionClaimsSchema`, а подія виклику з ними несе `actor.initiator`; недійсний `initiator` — `command.invalid` `initiator`. Після задачі 3. Перевірка: `run-tests unit --filter transaction`, `run-tests unit --filter principal-keys`.

### Задача 5 — `ctx.diagnose` і `ctx` у дії `afterCommit`
Файли: `model/runtime/module.ts` (`HookContext`), `server/hook-context.ts`, `server/transaction.ts` (`settleOutcome`), `server/call-scope.ts`, тести хуків. Р-Ж2-12, Р-Ж2-13. Готово, коли: понад 16 подій і недійсне ім'я — `counts.dropped`; подія хука доставлена й після відкату; поза хуком — відмова; І-Ж2-8 зелений і червоніє на мутації. Після задачі 3. Перевірка: `run-tests unit --filter hook-context`, `run-tests unit --filter transaction`.

### Задача 6 — Агент `verify`
Файли: `server/agent/errors.ts`, `agent-tools.test.ts`, `agent-core.test.ts`. Р-Ж2-14. Готово, коли І-Ж2-7 зелений і червоніє на мутації; підказка має чотири частини «Messages for agents». Після задачі 2. Перевірка: `run-tests unit --filter agent-tools`.

### Задача 7 — Designer і DB-тест обриву на `COMMIT`
Файли: `packages/designer/src/tools/data-tools.ts`, `packages/designer/src/__tests__/storage-runtime.postgres.db.test.ts` (без `FileAttachFailure`), новий DB-тест у `packages/simetra` чи designer за місцем наявних DB-тестів рантайму. Р-Ж2-15. DB-тест на справжньому стеку: обгортка порту над пулом пропускає справжній `COMMIT` і замість відповіді кидає помилку втрати з'єднання — рядок у базі є, помилка `command.unavailable` з `commitUnknown: true`, подія `runtime.call` — `transaction: "unknown"`, `runtime.database-error` з причиною; другий варіант — обгортка перехоплює останній оператор тіла (не `COMMIT`: після тіла `#commit` зазвичай шле одразу `COMMIT`, і обрив там — `commitUnknown`), робить `pg_terminate_backend` і чекає, доки `pid` зникне з `pg_stat_activity`, — рядка немає, помилка без `commitUnknown`, `transaction: "rolled_back"` (обрив до надсилання `COMMIT`). Прибирання — за будь-якого результату. Тест прибирає свої рядки й називає їх хелперами тегу. Готово, коли обидва варіанти зелені локально. Після задач 2–3. Перевірка: `run-tests db --filter <файл тесту>`, `run-tests unit --filter data-tools`.

### Задача 8 — Кінець блоку
Документ механізму `docs/architecture/server-transaction.md` («Вирок і власник кінця» — `commitUnknown` у помилці, стан транзакції в області виклику); скіл `tech-journal`, якщо його правило змінилось. `run-tests unit --changed`, `doc anchors && doc lint`, `pr-gate` з CI. Фінальне рев'ю: Opus — лінзи data-layer, безпеки й ownerless-concept. Готово, коли CI зелений, рев'ю без підтверджених major. Після задач 1–7.

## Задачі власника

Немає.

## Підсумок аудиту

Буде заповнено після аудиту.
