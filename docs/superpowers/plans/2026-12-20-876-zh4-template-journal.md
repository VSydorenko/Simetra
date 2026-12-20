# План #876 Ж4: приймач журналу шаблону (і #896)

- **Статус:** прийнято `chief-architect` 20.12. Р-Ж4-8 і Р-Ж4-14 схвалено; Р-Ж4-9 — варіант Б архітекторки. Шлях входу MCP — тест на кожну з трьох гілок.
- **Issue:** #876 і #896 (віха М2j). Гілка `issue-876-zh4`, worktree `.worktrees/876-zh4` від `main` b3c03f195. Бриф і порядок ліній лежать у теці брифів `866-logging` основного checkout, поза git.
- **Якорі після:** немає. Ж1, #368, Ж2 і Ж3 уже в `main`: `DiagnosticEvent` з рядками `agent.call`, `host.*`, `journal.*`; `defaultSink`; `withRequest`; `requestContextOf` шаблону.
- **Межі з лініями.** `eslint.config.js` шаблону змінює й UI-12 #853 (VISUAL): хто зливається другим — `git merge origin/main` і доносить. `no-console` для коду застосунку поза серверним кодом шаблону не додаємо. `client.tsx`, гілку гідратації `router.tsx`, `host-session.ts` і `data/runtime/runtime.ts` прибирає Ж5 #877. Правку П4-F §5.1 (#725) не чіпати. `server/agent/tools.ts` блок не змінює (#673 стартує від нього).
- **Лише CI:** повні рівні `unit`, `db`, `e2e` і гейт складу збірки (`test:build` пакета `create-simetra-app`, джоб CI). Локально задачі ганяють `run-tests unit --filter <файл>`; DB — лише `run-tests db --filter <файл>` на вільному стеку пулу. Гейт складу збірки локально — один раз наприкінці задачі 4. Наприкінці блоку — `run-tests unit --changed`.
- **Спільні ресурси:** стеки postgres-пулу спільні, чужий стек не зупиняти. Нових об'єктів кластера блок не додає.
- **Push:** `pr-gate open --draft` з `Closes #876` і `Closes #896` після задачі 1, далі push після кожної задачі. Land — архітекторка.

## Мета / Архітектура / Спека

**Мета.** Шаблон пише кожну подію діагностики одним приймачем процесу: JSON-рядок за моделлю логів OpenTelemetry у stdout або OTLP/HTTP за змінними OpenTelemetry. Типово причина для оператора не серіалізується. MCP-вхід видає `agent.call` у той самий приймач. Серверний код шаблону не має `console.*`; кожне таке місце — подія `host.*`. Вкладений виклик рантайму більше не кличе приймач посеред відкритої транзакції (#896).

**Архітектура.** Один модуль шаблону `src/server/journal.ts` має `createJournal` і ледачий екземпляр процесу. Він імпортує лише `simetra/model`, тож його можуть брати й легкі модулі (`defer.ts`). Екземпляр отримують рантайм команд (`diagnostics`), обробник даних (`diagnostics`), MCP-вхід (`diagnostics`) і кожне місце `host.*`. `agent-call-log.ts` зникає: його перетворення в модель OpenTelemetry переходить у `journal.ts` і стає загальним для будь-якої події. У T3 вкладений `inCall` в області виклику доставляє свій пакет у буфер зовнішньої області, а не приймачу; виклик з дії `afterCommit`/`defer` лишається незалежною командою з власною доставкою.

**Спека.** `docs/superpowers/specs/2026-12-18-tech-journal-design.md` §3 рядок Ж4, §4, §6. Частина «Хост» `2026-12-18-tech-journal-host-design.md` §5.5 — зміст блоку. Частина «Сервер» `2026-12-18-tech-journal-server-design.md` §5.1 — таблиця імен і класи полів; §5.2 — доставка (#896). П4-F `2026-11-24-p4-f-agents-design.md` §4 і §5.4 — поправка задачі 0. ADR-0172, ADR-0173, ADR-0108. Механізми: `docs/architecture/host-template.md`, `docs/architecture/server-transaction.md`.

## Глобальні обмеження

- Повна строгість (ADR-0153) для інваріантів безпеки нижче й для #896. Кожен інваріант має тест, який названа мутація робить червоним. Мутації — лише на закоміченому дереві, файл повертати після кожної.
- Подія не несе значень (скіл `tech-journal`). Значення — лише в `DiagnosticRecord.cause`. Кожна подія `host.*` і `journal.*` проходить `diagnosticEventSchema`: тест на кожне ім'я.
- Журнал ніколи не ламає запиту й старту, крім відмови старту на недійсному рівні (§5.5). Виняток і відмова приймача й експорту поглинаються.
- Видима зміна для споживача поза §5.5 і #896 — розвилка архітекторці. Нові повідомлення — за `AGENTS.md` «Messages for agents».
- Перенос тестів `agent-call-log.test.ts` у тест журналу: порівняти набори імен тестів до й після; кожен тест старого файлу має відповідник або рядок у звіті, чому зник.
- Тести часу (раз на хвилину, черга) — на фальшивому годиннику Vitest; опції годинника `createJournal` не отримує (сигнатуру бере Ж5). Шлях OTLP тест перевіряє лише після просування годинника до експорту.
- **Негативне твердження спершу доводить наявність.** Тест «у записі немає X» спершу стверджує, що запис цієї події є (рядок stdout розібрано, тіло OTLP містить подію, `journal.export-failed` видано рівно раз), і лише тоді — відсутність X.
- **Тест місця шаблону бачить журнал процесу.** Місця пишуть у `journal()` процесу, тож тест ставить змінні через `vi.stubEnv` і `vi.resetModules` до імпорту місця й читає JSON-рядки, які `journal()` пише в `process.stdout.write`. Окремий екземпляр `createJournal` у тесті місця не доводить нічого.
- Значення полів `host.*` (`code` порту ключів, перелічення `signingKeyProblem`) тест бере з реального джерела, а не літералом: інакше подія, що не проходить схему, зникає мовчки при зеленому тесті.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-Ж4-1 | **Модуль і екземпляр.** `src/server/journal.ts`: `createJournal({ env?, write?, fetch? })` → `{ sink, host, dropped }` за §5.5 і `journal()` — один екземпляр процесу з `process.env`, створений ледачо. Модуль імпортує `simetra/model`, `emitDiagnostic` з `simetra/server` (Р-Ж4-15) і глобальні API; пулу, каталогу й рантайму не тягне. `startup-plugin.ts` (синхронно) і `server.ts` кличуть `journal()` поряд з іншими перевірками старту, як `appOrigin()`: так рівень перевірено, а `journal.full-mode` видано на старті процесу, а не з першою подією. Недійсний рівень — виняток з повідомленням за «Messages for agents» і кодом `journal.level-invalid`. Подію `journal.full-mode` екземпляр пише один раз, на створенні. Вивід stdout — `process.stdout.write`, не `console.*`, тож виняток лінту «вивід приймача» стає непотрібним. Типовий `write` один раз вішає слухача `process.stdout.on("error")`: помилка потоку (EPIPE закритого збирача логів) приходить асинхронною подією, і без слухача вона клала б процес. | §5.5: рядок «вивід приймача пише `process.stdout.write`, виняток лінту не потрібен» |
| Р-Ж4-2 | **Модель OpenTelemetry.** Одне перетворення `DiagnosticRecord` → запис для stdout і для OTLP. `Attributes` — поля події, крім полів самого запису (`time`, `name`, `severity`, `traceId`, `spanId`, `schema`); групи сплющено через крапку (`database.sqlstate`, `actor.kind`, `attributes.error`, `counts.dropped`); масив — масив (`arrayValue` в OTLP). Причина в повному режимі — `cause.<поле>` за полями `OperatorCause`. `TraceId`/`SpanId` — з події. Цілі числа OTLP — рядком `intValue`, дробові — `doubleValue`, булеві — `boolValue`. | немає |
| Р-Ж4-3 | **Рівень і повний режим.** `SIMETRA_JOURNAL_LEVEL` відсікає події нижчого рівня в обох шляхах; порожнє чи відсутнє — `info`. `journal.full-mode` фільтр рівня оминає: оператор бачить її й за `SIMETRA_JOURNAL_LEVEL=error`. Повний режим вмикає лише точне значення `SIMETRA_JOURNAL_FULL=1`; будь-яке інше — вимкнено. | немає |
| Р-Ж4-4 | **Черга OTLP.** Одна черга до 1024 записів, з них до 256 — `source: "browser"`. Переповнення відкидає новий запис і рахує його за джерелом (`dropped(source, "queue")`). Експорт пакетом до 256 записів: один експорт у польоті, наступний — за таймером, що не тримає процес (`unref`). `journal.dropped` — щонайбільше одна на пару (`source`, `kind`) за хвилину, з лічильником за проміжок; на OTLP вона йде на початку наступного пакета, поза межами частки браузера; на stdout — одразу. Збій експорту (відмова `fetch`, тайм-аут, статус не `2xx`) — `journal.export-failed` у stdout: `http.status` чи `attributes.error` = ім'я помилки, без тексту; щонайбільше одна на хвилину. Пакет зі збою не повторюється (ADR-0172: журнал губить). | §5.5: «один експорт у польоті; пакет зі збою не повторюється» |
| Р-Ж4-5 | **`host(name, severity, fields?, cause?)`.** Будує подію з основою (`schema`, `eventId`, `time`, `source: "server"`) і перевіряє її `diagnosticEventSchema`. Подія, що не пройшла, не пишеться: це дефект шаблону, його ловить тест імені. Запис іде лише через `emitDiagnostic(sink, record)` (Р-Ж4-15), не викликом `sink`. `cause` — кинуте значення; приймач будує причину `causeOf`. Поля з запиту — `requestId`, `traceId`, `spanId` з `requestContextOf(request)`. | немає |
| Р-Ж4-14 | **Ім'я помилки в `attributes.error`** (`host.invitation`, `journal.export-failed`): лише із закритого переліку журналу — вбудовані класи JS (`Error`, `TypeError`, `RangeError`, `SyntaxError`, `AggregateError`), імена `DOMException` транспорту (`AbortError`, `TimeoutError`, `NetworkError`) і класи платформи, що їх кидає шаблон (`CommandFailure`, `SignalTokenError`, `BodyTooLarge`); інше ім'я чи значення не класу `Error` — `"Error"`. `Error.name` — текст винятку, і секрет запрошення в ньому пройшов би схему `attributes`. | «Хост» §5.5: «`attributes.error` — ім'я з закритого переліку» |
| Р-Ж4-15 | **Один вхід доставки — `emitDiagnostic(sink, record)`** (рішення архітекторки 20.12 після вузької ревізії механізму доставки). Публічний експорт `simetra/server`; тіло — наявний `emitRecord`/`deliverOutside` з `call-scope.ts`, другої копії немає. Правило: жоден виробник поза `call-scope.ts` не кличе `DiagnosticSink` напряму. MCP `agent.call` і `host()` шаблону (і Ж5) доставляють лише через `emitDiagnostic`; приватний `emit` MCP-входу видаляється; поглинання збою приймача — лише в `deliverOutside`. Страж — рядок у скілі `tech-journal` і пункт у його чек-листі рев'ю; ESLint-селектора без типів немає. | «Сервер» §5.2: речення про `emitDiagnostic` і рядок відомого обмеження «`packet()` вкладеного виклику не успадковує зовнішню область» |
| Р-Ж4-6 | **Імена `host.*`.** Перелік нижче («Події шаблону»); ім'я — контракт для оператора, нове ім'я — рядок у розділі журналу `docs/architecture/host-template.md`. | немає (простір `host.` відкритий) |
| Р-Ж4-7 | **`host.data-refusal`.** Видає `data-request.ts` на відмову вартового (`code` `command.forbidden` з `attributes.reason` = `LIMIT_REASONS.origin`, чи `command.unauthenticated`) і `server.ts` на кожну відмову межі тіла (`code` `command.invalid`, `attributes.reason` = `LIMIT_REASONS.payloadTooLarge`, `http.status` 413). Рівень `info`: відмова — відповідь, а не збій. `requestId` — той самий, що у відповіді. `guardRequest` подій не видає: його ділять маршрути сигналів і запрошень. | немає |
| Р-Ж4-8 | **MCP-вхід.** `McpEntryOptions.onAgentCall` → `diagnostics?: DiagnosticSink`; без неї — `defaultSink` T3, який `simetra/server` починає експортувати. `AgentCallEvent`, `OnAgentCall` (T0 `agent-port.ts` і експорт `simetra/model`) зникають. На кожен виклик інструмента — один запис `agent.call` через `emitDiagnostic` (Р-Ж4-15); приватний `emit` входу видаляється. Поля — рівно рядок таблиці імен: `requestId` (контекст запиту), `agent.tool`, `agent.inputHash` (ключований HMAC, як нині), `outcome`, `durationMs`, `actor` (`kind: "agent"`, `userId` = `sub`, `agentClient` = `clientId`, `pin` — кожне лише коли проходить схему поля), `code`, `counts.rows`. `traceId`/`spanId` рядок не дозволяє — їх немає. `outcome`: успіх — `ok`; код `CommandError` — `COMMAND_ERROR_OUTCOME`; код каталогу — `refused`; таблиця за `AGENT_ERROR_CODES` не компілюється без рядка. Рівень: `info`; `failed` — `warn` (§5.1). Ім'я поза граматикою `AGENT_TOOL_NAME_PATTERN` чи поза каталогом — `AGENT_TOOL_INVALID`; `TOOL_NAME` входу замінює стала T0. **Шлях входу** (колбек інструмента не спрацював): ім'я поза каталогом — `code: "catalog.unknown-tool"`; помилка JSON-RPC для імені з каталогу — `catalog.invalid-input`; без помилки у відповіді — `command.internal`, `failed`. Числовий код JSON-RPC у подію не йде (схема `code` його не приймає). **Для схвалення архітекторки.** | П4-F §4, §5.4 (задача 0); «Хост» §5.5 абзац «MCP-вхід»: правило шляху входу |
| Р-Ж4-9 | **#896: вкладений виклик** (рішення архітекторки 20.12, варіант Б). `CallJournal` отримує одну явну ознаку виду області: область виклику (`inCall`) чи пакет дії (`packet()` для `afterCommit`/`defer`). Якщо на вході `inCall` активна **область виклику**, новий `CallJournal` має власний `callId`, а доставка його пакета — записами в буфер зовнішньої області через `append`: межа 64 зовнішньої, понад неї — лік `dropped` зовнішньої (`runtime.buffer-overflow` зовнішнього пакета); зовнішня вже доставлена — `append` віддає записи приймачу напряму, як нині. Якщо активний **пакет дії** — виклик з дії лишає власну область і власну доставку: це незалежна команда зі своєю транзакцією, і її події завершення не мають іти під межу пакета дії. Ознаку не виводять зі стану. | «Сервер» §5.2: «вкладений виклик в області виклику доставляє пакет у буфер цієї області; виклик з дії — власна область і власна доставка» + рядок таблиці «Доставка» |
| Р-Ж4-10 | **Лінт шаблону.** `no-console` (`error`) на `src/server/**/*`, `src/server.ts`, `src/router.tsx`. Винятки двох форм: файл `src/server/mail-dev.ts` — `ignores` блоку правила в конфігу; рядок гідратації `router.tsx` — `eslint-disable-next-line no-console` з причиною «Ж5 #877». `client.tsx`, `host-session.ts`, решта `src/` і `scripts/` під правило не потрапляють. | немає (§5.5 винятки) |
| Р-Ж4-11 | **Лінт-зона `packages/simetra/src`** (рішення архітекторки в брифі). `no-console` на `src/**/*.{ts,tsx,mts,cts}` без `__tests__`. `defaultSink` переїжджає з `call-scope.ts` у власний файл `server/default-sink.ts` (місця імпорту в T3 і публічний експорт задачі 3 ідуть за ним) — виняток зони за файлом. Другий виняток — `data/runtime/runtime.ts` з коментарем «Ж5 #877». Обидва винятки — `ignores` блоку зони в конфігу, не коментарі. Конфіг — у `eslint.tier-zones.js` поряд з іншими зонами. Негативні фікстури — лише з наявного списку `allowDefaultProject`. | немає |
| Р-Ж4-12 | **Маркери збірки.** У `SERVER_MARKERS` `"[simetra] runtime pool"` замінюється на `x-simetra-request-id` (`REQUEST_ID_HEADER`; сьогодні рядок є лише в `src/server.ts` і `src/server/request-context.ts`). Додаються два маркери коду журналу: `SIMETRA_JOURNAL_LEVEL` (живе лише в `journal.ts`) і `host.route-error` (живе лише в серверному модулі Р-Ж4-13). Негативний контроль «server-in-client» **використовує у виразі** клієнтського маршруту (як нинішні `serverHash`, `typeof verifySession`) `REQUEST_ID_HEADER` і експортовану сталу назви події з модуля Р-Ж4-13 — не обгортку `createServerOnlyFn`, тіло якої компілятор вирізає; `journal.ts` він тягне через `runtime.ts`, а якщо tree-shaking його прибирає — і `journal()` у виразі. Перевірка лишається рівністю «кожен маркер знайдено» — послаблювати її до «хоч один» заборонено. Заміна — у задачі, що прибирає `console.*` з `server/runtime.ts`. | немає |
| Р-Ж4-13 | **Журнал під SSR у `router.tsx`.** Подію `host.route-error` гілка `router.serverSsr` кличе через функцію `createServerOnlyFn` у серверному модулі (як `session.ts`), тож тіло з журналом компілятор Start прибирає з клієнта. Назва події — експортована стала того модуля, яку вживає лише вирізане тіло: у чистій клієнтській збірці вона зникає разом з ним. Страж — гейт складу збірки: маркер `host.route-error` (Р-Ж4-12) у клієнтських асетах відсутній і знайдений у серверних. | немає |

## Події шаблону

| Місце | Подія | Рівень | Поля | Причина |
| --- | --- | --- | --- | --- |
| `runtime.ts` пул | `host.runtime-pool` | `error` | — | виняток |
| `auth-db.ts` пул | `host.auth-pool` | `error` | — | виняток |
| `session.ts` | `host.session` | `error` | контекст запиту | виняток |
| `data-request.ts` `catch` | `host.data-function` | `error` | контекст запиту | виняток |
| `data-request.ts`, `server.ts` | `host.data-refusal` | `info` | Р-Ж4-7 | — |
| `signal-routes.ts` порт ключів | `host.signal-tokens-unavailable` | `warn` | `code` порту | — |
| `signal-routes.ts` решта | `host.signal-route` | `error` | контекст запиту | виняток |
| `invitation-request.ts` | `host.invitation` | `error` | контекст запиту, `attributes.error` за Р-Ж4-14 | **ніколи**, і в повному режимі |
| `agent-oauth/provider.ts` | `host.agent-oauth-revoke` | `error` | — | виняток |
| `agent-oauth/store.ts` | `host.agent-oauth-sweep` | `error` | — | виняток |
| `agent-oauth/keys.ts` | `host.agent-oauth-ephemeral-keys` | `warn` | — | — |
| `defer.ts` | `host.deferred` | `error` | — | виняток |
| `startup-plugin.ts` ключі сигналів | `host.signals-key` | `warn` | `attributes.problem` — перелічення з `signingKeyProblem` | — |
| `router.tsx` SSR | `host.route-error` | `error` | — | виняток |

`attributes.problem` — лише якщо `signingKeyProblem` повертає перелічення без значень; інакше подія без нього, а текст — у причину. Виконавиця перевіряє це на коді.

## Інтерфейси

| Дає блок | Кому | Форма |
| --- | --- | --- |
| `createJournal({ env?, write?, fetch? })` → `{ sink, host, dropped }`; `journal()` процесу | Ж5 (маршрут прийому, рантайм даних під SSR) | §5.5; `dropped(source, kind)` з `kind` `queue` чи `intake` |
| змінні `SIMETRA_JOURNAL_LEVEL`, `SIMETRA_JOURNAL_FULL` | оператор | Р-Ж4-3 |
| `McpEntryOptions.diagnostics`, подія `agent.call` | шаблон, оператор | Р-Ж4-8 |
| експорт `defaultSink` з `simetra/server` | T6 MCP-вхід | Р-Ж4-8 |
| експорт `emitDiagnostic(sink, record)` з `simetra/server` — єдиний вхід доставки поза T3 | T6 MCP-вхід, шаблон, Ж5 | Р-Ж4-15 |
| доставка вкладеного виклику в зовнішню область | усі виробники T3 | Р-Ж4-9 |

Блок бере: `DiagnosticEvent`, таблицю імен, `causeOf`, `AGENT_TOOL_NAME_PATTERN`, `AGENT_TOOL_INVALID`, `COMMAND_ERROR_OUTCOME` (T0, Ж1/Ж2); `createCommandRuntime({ diagnostics })`, `createDataHandler(runtime, { diagnostics })`, `requestContextOf` (#368, Ж3).

## Механізми блоку

| Поняття блоку | Механізм | Запит `orient` |
| --- | --- | --- |
| приймач процесу шаблону | новий: `src/server/journal.ts` (заміняє `agent-call-log.ts`) | `orient createAgentCallLog` |
| перетворення в модель OpenTelemetry | наявне в `agent-call-log.ts`, узагальнюється | `orient otlpLogsEndpoint` |
| подія `host.*` | порт T0 `DiagnosticRecord`, будова — `host()` журналу | `orient diagnosticEventSchema` |
| `requestId` межі в подіях шаблону | наявний `requestContextOf` | `orient requestContextOf` |
| подія виклику агента | порт T0 `DiagnosticSink` замість `OnAgentCall` | `orient createMcpEntry` |
| дія ↔ `outcome` | наявна `COMMAND_ERROR_OUTCOME` | `orient COMMAND_ERROR_OUTCOME` |
| `actor` агента | наявна схема `actorSchema`; правило «поле лише коли проходить схему» — як `actorOf` | `orient actorOf` |
| доставка вкладеного виклику | наявні `CallJournal.append` і `emitRecord` | `orient emitRecord` |
| `no-console` | наявні лінт-зони (`eslint.tier-zones.js`, `eslint.config.js` шаблону) | `orient --map "lint zones"` |

## Інваріанти безпеки

| # | Інваріант | Тест | Мутація, що робить тест червоним |
| --- | --- | --- | --- |
| І1 | Типово причина не серіалізується ні в stdout, ні в OTLP | запис із причиною: рядок stdout і тіло OTLP (після просування годинника до експорту) містять цю подію, але не ключі `cause.*` і не текст причини | приймач завжди серіалізує причину |
| І2 | Повний режим — лише `SIMETRA_JOURNAL_FULL=1` | `1` — `cause.*` є й `journal.full-mode` видано, зокрема за `SIMETRA_JOURNAL_LEVEL=error`; `true`, `yes`, `0`, порожньо — немає | вмикати на будь-якому непорожньому значенні; фільтр рівня для `journal.full-mode` |
| І3 | Подія маршруту запрошень без причини й у повному режимі | журнал процесу в повному режимі (`vi.stubEnv` до імпорту), виняток з секретом у тексті: подія `host.invitation` є, без `cause.*`; секрет у `message` і окремо секрет у `name` винятку — секрету в рядку немає, `attributes.error` = `"Error"` | передати `cause` у `host()`; писати `error.name` без переліку Р-Ж4-14 |
| І4 | Лист розробки ніколи не йде в журнал | журнал процесу в **повному режимі** на stdout-шпигуні; контрольна подія `host.*` через той самий `journal()` доводить, що шпигун бачить журнал; `devMailTransport.send` з кодом входу додає **нуль** записів моделі OpenTelemetry (лік записів до й після); прямий друк листа поза production лишається | `mail-dev.ts` пише через `host()` |
| І5 | `agent.call` без значень даних і тексту входу | на кожне поле: набір ключів отриманого запису (події й `cause`) — рівно рядок імені, точною рівністю ключів, не `toMatchObject`; окремо результат-помилка каталогу з маркером у `message` і `detail` — маркера в записі немає; вхід із секретним рядком і рядки результату не з'являються в серіалізованому записі; `inputHash` — HMAC: інший ключ дає інший хеш | додати поле входу чи `errorMessage` у подію; простий SHA-256 замість HMAC |
| І6 | Ім'я інструмента поза граматикою чи каталогом — `<invalid>` | граматично чисте ім'я поза каталогом і ім'я з `\n` дають `agent.tool: "<invalid>"` | передавати ім'я запиту як є |
| І7 | #896: приймач не кличеться до кінця зовнішнього виклику | хук кличе `runtime.run`: до кінця зовнішнього виклику приймач не викликався; потім — один пакет з двома `runtime.call` (різні `callId`); вкладений пакет понад межу зовнішньої — лік `dropped`; дія `afterCommit` кличе `runtime.run`: приймач отримує пакет вкладеного виклику окремо, до кінця дії | нова доставка у вкладеному `inCall` в області виклику; буфер пакета дії для виклику з дії |
| І8 | Запис браузера не витісняє серверного | 256 записів `browser` заповнюють частку: наступний `browser` — відкинуто й пораховано, `server` — у черзі | одна спільна межа 1024 без частки |
| І9 | Збій журналу не ламає запиту й процесу | `host(...)` з `write`, що кидає, не кидає (поглинання — у `deliverOutside` через `emitDiagnostic`; від `sink` контракт «не кидає» не вимагається); відмова `fetch` і статус 500 у пакеті за таймером не дають `unhandledRejection`, а дають рівно одну `journal.export-failed` без тексту помилки; подія `error` на `process.stdout` не дає необробленого винятку. Додатково — виклик рантайму й відповідь MCP без змін | `host()` кличе `sink` напряму замість `emitDiagnostic`; прибрати поглинання в експорті; прибрати слухача `error` потоку |
| І10 | Код журналу не в клієнтському бандлі | гейт складу збірки: кожен маркер `SERVER_MARKERS` (з маркерами журналу Р-Ж4-12) є в серверному бандлі й відсутній у клієнтському; негативний контроль знаходить кожен | імпорт `journal.ts` з клієнтського модуля — прогнати раз і показати червоним у звіті |

## Задачі

### Задача 0: Якорі й поправки спек

- **Вага:** стандартна.
- **Файли:** цей план; «Хост» §5.5 — речення Р-Ж4-14, речення про лінт-зону `packages/simetra/src` (Р-Ж4-11) і `journal.full-mode` поза фільтром рівня; П4-F §4 рядок інтерфейсу й §5.4 абзац «Подія виклику агента» → `agent.call` журналу (`diagnostics`, без `AgentCallEvent`, `OnAgentCall`, `onAgentCall`, `agent-call-log.ts`); «Хост» §5.5 — рядки Р-Ж4-1, Р-Ж4-4, Р-Ж4-8; «Сервер» §5.2 — Р-Ж4-9 одним реченням і рядком таблиці
- **Готово, коли:** `orient --plan` і `doc anchors` чисті; кожен рядок «Вплив на спеку» має правку; П4-F §5.1 не змінено
- **Після:** —
- **Перевірка:** `doc anchors && doc lint`

### Задача 1: #896 вкладений виклик (Opus)

- **Вага:** ризикова.
- **Файли:** `server/call-scope.ts`, тест області виклику; `docs/architecture/server-transaction.md`, якщо він описує доставку вкладеного виклику
- **Готово, коли:** І7 зелений і червоний на мутації; випадки: межа зовнішньої, вкладений після доставки зовнішньої, виклик з дії `afterCommit` — власна доставка (Р-Ж4-9); наявні тести доставки зелені
- **Після:** 0
- **Перевірка:** `run-tests unit --filter call-scope` і цільовий DB-файл доставки `run-tests db --filter <файл>`

### Задача 2: Приймач `createJournal`

- **Вага:** ризикова.
- **Файли:** `template/src/server/journal.ts`, тест журналу (переносить `agent-call-log.test.ts`); експорт `emitDiagnostic` у `packages/simetra/src/server/index.ts` з тестом експорту (Р-Ж4-15)
- **Готово, коли:** Р-Ж4-1…Р-Ж4-5: формат stdout і OTLP, рівень, повний режим, черга, `journal.dropped` раз на хвилину на пару (N утрат — одна подія; `queue` і `intake` у ту саму хвилину — дві; після просування годинника на хвилину нова утрата дає другу подію з лічильником лише за проміжок), `journal.export-failed` (те саме вікно: другий збій у хвилині — без події, після хвилини — подія); І1, І2, І8, І9; кожна подія `journal.*` проходить схему
- **Після:** 0
- **Перевірка:** `run-tests unit --filter journal`

### Задача 3: MCP-вхід і `agent.call`

- **Вага:** ризикова.
- **Файли:** `shell/mcp/entry.ts`, `model/runtime/agent-port.ts`, експорти `simetra/model` і `simetra/server` (`defaultSink` стає публічним тут), `template/src/server/agent-entry.ts`; видалити `template/src/agent-call-log.ts`; тести `entry.test.ts`, `agent-entry.test.ts`, `agent-entry.db.test.ts`, `template-tree.test.ts`, `agent-entry-wiring.test.ts`
- **Готово, коли:** Р-Ж4-8; І5, І6; `grep -rnw "AgentCallEvent\|OnAgentCall\|onAgentCall\|agent-call-log" packages docs/architecture` порожній; коментар T0 про «пізніший блок» `AGENT_TOOL_NAME_PATTERN` прибрано
- **Після:** 2
- **Перевірка:** `run-tests unit --filter entry`, `run-tests db --filter agent-entry`

### Задача 4: `console.*` шаблону → `host.*`, проводка журналу

- **Вага:** ризикова.
- **Файли:** усі місця таблиці «Події шаблону»; `runtime.ts` (`diagnostics` рантайму й обробника даних), `server.ts`, `startup-plugin.ts`, `invitation-request.ts`, `mail-dev.ts` не змінюється; `e2e/build-content.build.test.ts` (Р-Ж4-12)
- **Готово, коли:** `grep -rn "console\." template/src/server template/src/server.ts` дає лише `mail-dev.ts`; `router.tsx` — лише рядок гідратації; тест на кожну подію (ім'я, рівень, схема, `requestId` межі там, де є запит); І3, І4; недійсний рівень — відмова старту в обох місцях; гейт складу збірки зелений з рівністю «кожен маркер» у негативному контролі; мутація І10 показана червоною
- **Після:** 2, 3
- **Перевірка:** `run-tests unit --changed`; гейт складу збірки — один локальний прогін `build-content` наприкінці

### Задача 5: Лінт `no-console`

- **Вага:** стандартна.
- **Файли:** `template/eslint.config.js`, `template/test/lint-rules.test.ts`; `packages/simetra/eslint.tier-zones.js`, `eslint.config.js`, `server/default-sink.ts`, `test/tier-boundary.test.ts`
- **Готово, коли:** Р-Ж4-10, Р-Ж4-11: кожен дозволений шлях має відмову-сусіда в тій самій теці. Шаблон: `console` у `src/server/<файл>.ts` — відмова, у `src/server/mail-dev.ts` — дозволено; `src/server.ts` і `src/router.tsx` (проба без коментаря) — відмова; реальний `router.tsx` лінтується чистим, а без рядка-коментаря — ні. `packages/simetra` (фікстури лише з `allowDefaultProject`): `src/server/__fixture.ts` — відмова, `server/default-sink.ts` — дозволено; `src/data/runtime/__fixture.ts` — відмова, `data/runtime/runtime.ts` — дозволено; щонайменше одна відмова поза `server`/`data` (`ui` чи `shell`); `__tests__` — дозволено. Лінт пакетів чистий
- **Після:** 4
- **Перевірка:** `run-tests unit --filter lint-rules`, `run-tests unit --filter tier-boundary`

### Задача 6: Документ механізму

- **Вага:** стандартна.
- **Файли:** `docs/architecture/host-template.md` — розділ «Журнал»: приймач, змінні, черга, події шаблону, винятки лінту; рядок у «Лінт споживача»; скіл `tech-journal`, якщо він називає `onAgentCall`; скіл `tech-journal` — правило Р-Ж4-15 і пункт чек-листа рев'ю «виробник поза `call-scope.ts` кличе `DiagnosticSink` напряму» (замість згадки `onAgentCall`, якщо є)
- **Готово, коли:** `doc anchors && doc lint` чисті; розділ не копіює спеку, а вказує на неї
- **Після:** 5
- **Перевірка:** `doc anchors && doc lint`

Вага: 0 — стандартна; 1, 2, 3, 4 — ризикові; 5, 6 — стандартні. Моделі — за брифом: реалізація й рев'ю задач — Sonnet, задачі 1 — Opus; фінальне рев'ю безпеки й ownerless-concept — Opus.

## Задачі власника

Немає.

## Підсумок аудиту

Раунд 1 — три лінзи паралельно: Sonnet «план проти спеки й коду», Opus «безпека й старе покоління», Opus «гейт без хибної зелені». Знайдено: 1 blocker (негативний контроль збірки ставав червоним після заміни маркера), 2 security major (код журналу невидимий гейту збірки; `journal.full-mode` ховав фільтр рівня), 8 major, 4 minor. Виправлено в плані: маркери журналу й форма негативного контролю (Р-Ж4-12, Р-Ж4-13), `journal.full-mode` поза фільтром і на старті (Р-Ж4-1, Р-Ж4-3), І9 на самому журналі й слухач `error` потоку, шов журналу процесу в тестах місць, «спершу наявність» для негативних тверджень, скидання вікна хвилини, пари лінту з сусідами й формами винятків, місце публічного експорту `defaultSink`. Мінор «Р-Ж4-11 поза спекою» спростовано: зону назначила архітекторка в брифі; речення додано в задачу 0. Раунд 2 (Opus, диф правок): 1 major — тіло `createServerOnlyFn` вирізається, тож контроль мусить уживати сталу у виразі; виправлено. Codex (тригер — security major Opus; бачив план до правки раунду 2): 5 major. Прийнято й виправлено три: ім'я винятку як вільний текст (Р-Ж4-14), І4 без повного режиму й контрольної події, І5 без результату-помилки й точних ключів. Спростовано два: `agentClient` як URL CIMD з параметрами — клас «ідентифікатор» для `client_id` вирішено в спеці §5.1 (публічний ідентифікатор клієнта OAuth), рядок той самий і для `runtime.call`, тож це не дефект Ж4; доставка з пакета дії при відкритій транзакції предка вимагає, щоб власний порт бази хоста кликав рантайм зсередини запиту — код хоста там уже всередині транзакції, і гарантія ADR-0172 (платформа не кличе хоста в транзакції) не порушується. Підсумок: 0 blocker, 0 security major відкритих.
