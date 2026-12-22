# Технологічний журнал, зріз А — хост: приймач шаблону, канал помилок браузера, межа метрик

Issue: #866 — статус у GitHub (`track`), не в цьому файлі
Parent: [Технологічний журнал, зріз А](2026-12-18-tech-journal-design.md) — мета, блоки, інтерфейси, безпека · ADR: [ADR-0172](../../adr/0172-tech-journal-event-port-after-call.md), [ADR-0173](../../adr/0173-journal-safe-fields-by-default.md), [ADR-0108](../../adr/0108-agent-call-events-via-opentelemetry.md)

## 5. Блоки докладно (продовження)

### 5.5 Ж4 Приймач шаблону

`createJournal({ env?, write?, fetch? })` у шаблоні повертає
`DiagnosticSink`, `host(name, severity, fields?, cause?, request?)` — подію простору
`host.`, де `request` дає `requestId` і трасові поля, — і `dropped(source, kind)` — лічильник утрат, який приймач видає
щонайбільше однією `journal.dropped` на пару (`source`, `kind`) за хвилину. Один екземпляр на процес; його отримують рантайм, обробник даних,
MCP-вхід, серверний рантайм даних T4 (Ж5) і маршрут Ж5.

**MCP-вхід.** Опція `diagnostics?: DiagnosticSink`
(без неї — типовий приймач T3); на кожен виклик інструмента вхід видає
`agent.call` з `requestId` запиту. Ім'я інструмента поза граматикою чи поза
каталогом — `agent.tool: "<invalid>"`. Без приймача вхід користується
типовим приймачем T3, який `simetra/server` експортує. Запис `agent.call`
вхід доставляє через `emitDiagnostic`: усередині області виклику T3 він іде в
її буфер, поза нею приймач кличеться з поглинанням збою. Поля — рівно рядок
таблиці імен ([частина «Сервер»](2026-12-18-tech-journal-server-design.md)
§5.1); `outcome` успіху — `ok`, код `CommandError` — за
`COMMAND_ERROR_OUTCOME`, код каталогу агента — `refused`. Шлях входу, коли
колбек інструмента не спрацював: ім'я поза каталогом — `code:
"catalog.unknown-tool"`; помилка JSON-RPC для імені з каталогу —
`catalog.invalid-input`; відповідь без помилки — `command.internal` з
`outcome: "failed"`. Числовий код JSON-RPC у подію не йде.

**Формат.** Без змінних експортера — один JSON-рядок на подію в stdout за
моделлю даних логів OpenTelemetry: `Timestamp` і `ObservedTimestamp`
(наносекунди Unix рядком), `SeverityText`, `SeverityNumber` (`debug` 5,
`info` 9, `warn` 13, `error` 17), `EventName` = `name`, `TraceId`,
`SpanId`, `Resource` (`service.name` з `OTEL_SERVICE_NAME`, типово
`unknown_service`), `InstrumentationScope` `simetra`, `Attributes` — поля
події, вкладені групи через крапку (`database.sqlstate`, `actor.kind`).
Зі змінною `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` чи
`OTEL_EXPORTER_OTLP_ENDPOINT` — OTLP/HTTP JSON через `fetch` пакетами.
Подія виклику агента — `agent.call` цього журналу (П4-F §5.4).

**Рівень.** `SIMETRA_JOURNAL_LEVEL` (`debug` \| `info` \| `warn` \|
`error`, типово `info`) відсікає події нижчого рівня; подію `journal.full-mode`
фільтр рівня оминає. Недійсне значення —
відмова старту шаблону з повідомленням за правилом «Messages for agents».

**Повний режим (ADR-0173).** `SIMETRA_JOURNAL_FULL=1` — приймач серіалізує
причину для оператора в атрибути `cause.*`; на старті — подія
`journal.full-mode`; повний режим вмикає лише точне значення `1`. Типово причина не серіалізується ні в stdout, ні в
OTLP.

**Черга.** OTLP — обмежена черга до 1024 записів, з них не більше 256 —
записи `source: "browser"`. Переповнення відкидає нові записи й рахує їх
окремо за джерелом; запис браузера ніколи не витісняє серверного.
Лічильник іде подією `journal.dropped` (`attributes.source`, `attributes.kind: "queue"`) у наступному
успішному пакеті чи в stdout, щонайбільше раз на хвилину на пару (`source`, `kind`). Збій експорту — подія
`journal.export-failed` у stdout, щонайбільше раз на хвилину, без тексту помилки; виклики не
чекають експорту. Експорт іде пакетами по 256 записів: один експорт у польоті, пакет зі збою не
повторюється (ADR-0172). Шлях stdout не має черги.

**`console.*`.** Кожен серверний `console.*` шаблону стає подією `host.*`
з причиною для оператора замість сирого винятку: пул бази, пул
автентифікації, сесія, функція даних, маршрут сигналів, OAuth агента,
відкладені дії, старт, помилка маршруту під SSR (`router.tsx`, гілка
`router.serverSsr` перед `dehydrate()`). Відмова шаблону до обробника
даних (вартовий походження й сесії, межа розміру тіла) — подія
`host.data-refusal` з `requestId` межі й `code`. Маршрут запрошень — виняток:
його подія `host.*` не має причини для оператора навіть у повному режимі,
лише `attributes.error` — ім'я з закритого переліку журналу (вбудовані класи
JS, імена `DOMException` транспорту й класи платформи, що їх кидає шаблон; інше
ім'я чи значення — `Error`), бо `Error.name` — текст винятку й може нести
секрет запрошення. Те саме правило — для `attributes.error` події
`journal.export-failed`. Події `host.*` запиту несуть `requestId` і, за дійсним
`traceparent`, `traceId` та `spanId` — з `contextFieldsOf` T3, того самого розбору,
що дає трасові поля подіям рантайму. Правило лінту `no-console` на коді шаблону з винятками лише
для (вивід приймача виняткової ділянки не потребує: він пише
`process.stdout.write`):

- транспорту листа розробки (`mail-dev.ts`): він друкує лист із кодом
  входу (і будь-який інший лист застосунку через `MailTransport`), тож у
  журнал не йде ніколи, лише прямий stdout поза production;
- місць, які прибирає Ж5: браузерні (`client.tsx`, гілка гідратації
  `router.tsx`) і журнал рантайму даних T4 (`host-session.ts`), що працює і
  в браузері, і під SSR.

Те саме правило `no-console` діє в лінт-зоні `packages/simetra/src` (поза
`__tests__`); винятки зони — файл `server/default-sink.ts` (типовий приймач T3)
і `data/runtime/runtime.ts` (прибирає Ж5), обидва — `ignores` блоку зони.

Документ механізму [Шаблон хоста](../../architecture/host-template.md)
отримує розділ журналу.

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
| `transport-failed` | `data.transport-failed` | `warn` | — | виняток або відповідь поза конвертом |
| `full-truncated` | `data.full-truncated` | `warn` | `object`, `counts.limit` | — |
| `late-response` | `data.late-response` | `debug` | `reason` — значення закритого переліку T4 замість вільного `what`: одне значення на кожне місце виклику `commit` з `what`, ім'я об'єкта — у `object`; `object` необов'язкове | — |
| `listener-failed` | `data.listener-failed` | `error` | — | виняток |
| `removed-restored` | `data.removed-restored` | `info` | `object`, `counts.count` | — |
| `horizon-hidden` | `data.horizon-hidden` | `info` | `object`, `counts.count` | — |
| `rights-failed` | `data.rights-failed` | `warn` | — | — |
| `stale-age` | `data.stale-age` | `debug` | `counts.ageMs`, `object` | — |
| `revalidate-burst` | `data.revalidate-burst` | `debug` | `counts.objects`, `counts.views` | — |

Поля рядка обов'язкові, крім позначених необов'язковими; інших груп подія T4 не має, крім `requestId` і
`actor`, які ставить сервер прийому. Повноту тримає `Record` за видом T4,
що не компілюється без рядка. Причину для оператора (`transport-failed`,
`listener-failed`) несе лише серверний рантайм даних; збирач браузера
причин не надсилає.

**Збирач браузера шаблону:** `window` `error` і `unhandledrejection`,
`onCaughtError`, `onUncaughtError` і `onRecoverableError` React, помилка
маршруту роутера в браузері, відмова знімка, події T4 рівня `warn` і вище.
Подія `client.error` несе `errorName`, `fingerprint` (SHA-256 від імені й
верхнього кадру), до 5 кадрів стеку без `?` і `#`, шаблон маршруту,
`build`, `clientTime` і `lastResponseId`, якщо є. Текст повідомлення — клас
«значення»: збирач його не надсилає; у збірці розробки збирач друкує
помилку в консоль браузера сам (обробники React заступають типовий друк) —
єдиний виняток лінту `no-console` у браузерному коді шаблону.
Межі
клієнта: однаковий `fingerprint` — один запис із лічильником
`counts.count`; до 20 подій на хвилину на сторінку; пакет до 8 КіБ;
відправка `fetch` з `keepalive` після паузи чи на `pagehide`.

**Маршрут прийому хоста.** `POST` маршрут шаблону приймає пакет
`DiagnosticEvent[]` без причин. Адреса клієнта — лише `x-simetra-client-ip`,
який ставить серверний entry шаблону за `SIMETRA_CLIENT_IP_SOURCE`, ніколи
сирий `X-Forwarded-For`; запит без цього заголовка належить одній спільній
адресі `unknown` з тими самими межами.

| Правило | Відповідь |
| --- | --- |
| запит не проходить правило походження ([Читання даних](../../architecture/data-read.md) «Конверт і обробник», `checkRequestOrigin`) | `403` |
| тіло понад 16 КіБ чи понад 20 подій | `413` |
| понад 30 запитів чи 60 подій на хвилину з однієї адреси (зокрема спільної `unknown`) (кожен запит, зокрема порожній, `400` чи `413`); понад 60 подій з однієї сесії, коли вона є (обидві межі разом); понад 600 подій на хвилину на процес | `429` |
| подія не проходить `DiagnosticEvent`; ім'я не `client.error` і не ім'я таблиці T4 вище (`data.request` — ні); група поза дозволеними для браузера; кадр із `?` чи `#`; `lastResponseId` поза шаблоном; елемент пакета з причиною | `400`, пакет відхилено цілком |
| прийнято | `204` |

Дозволені групи браузера: `client.error` — `client`, `counts.count` (не
більше межі клієнта), `http.route`; `data.<вид>` — поля свого рядка
таблиці T4. Решта груп (`callId`, `attempt`, `traceId`, `spanId`, `method`,
`outcome`, `transaction`, `database`, `agent`, `attributes`, `code`,
`requestId`, `actor`) — відмова `400`. Сервер ставить `source: "browser"`,
`eventId`, `time` (мить прийому), `requestId` (запиту прийому), `severity`
за таблицями цієї спеки (таблиця імен T0 рівня не несе), `actor` з перевіреної сесії (без сесії — відсутній).
Сесія не обов'язкова: помилка буває до входу. Кожна відмова прийому лише
збільшує лічильник `dropped("browser", "intake")` приймача Ж4 — окремої
події на відмову немає, зокрема `host.route-refusal` і, коли тіло понад межу
відхилив серверний entry, `host.data-refusal`: подію на кожну відмову задавав би
браузер, і вона сама заливала б журнал. Відповідь, яку дає сам маршрут, має форму
решти сирих маршрутів (`routeRefusal`); `413` серверного entry має власну. Прийняті події йдуть у приймач Ж4.

### 5.7 Межа метрик

Метрики й траси — похідні подій діагностики; їх видає адаптер хоста, не
платформа. Лічильники — за `source`, `name`, `method`, `code`, `outcome`,
`transaction`; гістограма — `durationMs`. Події `source: "browser"` не
входять у метрики серверних викликів. Мітка метрики ніколи не несе
`requestId`, `callId`, `eventId`, `userId` чи інших UUID. Реалізація
адаптера й метрики транспорту сигналу (#268) — окремі issue.

