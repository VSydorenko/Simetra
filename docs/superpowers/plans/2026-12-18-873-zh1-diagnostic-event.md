# План #873 Ж1: подія діагностики й порт T0

- **Статус:** прийнято `chief-architect` 18.12; Р-Ж1-5, Р-Ж1-7 і Р-Ж1-14 схвалила архітекторка 18.12.
- **Issue:** #873 (віха М2p). Гілка `issue-873-zh1`, worktree `.worktrees/873-zh1`. Бриф Ж1 — у теці брифів `866-logging` основного checkout (поза git).
- **Якорі після:** немає; блок спирається лише на `main` (4e18cb6f1).
- **Лише CI:** рівні `db`, `db-supabase`, `e2e` — блок їх не зачіпає. Локально — `run-tests unit --filter <файл>` у задачах; наприкінці блоку — `run-tests unit --changed`. Жодна задача не закінчується повним локальним прогоном.
- **Заборони:** код T3–T6 не змінюється (`server/**`, `data/**`, `ui/**`, `shell/**`, designer, шаблон); зміна там — розвилка архітекторці. Буфер і доставку будує #368, решту — Ж2…Ж5.

## Мета / Архітектура / Спека

**Мета.** T0 дає всім виробникам журналу (#368, Ж2…Ж5) одну закриту схему події, перелік імен із дозволеними групами, класи полів, причину для оператора з безпечною побудовою, порт приймача й контекст виклику. Після блоку жоден виробник не вигадує форми події чи способу читати виняток.

**Архітектура.** Новий файл `diagnostics.ts` у `packages/simetra/src/model/runtime/` (лише `zod`, без API Node), експорт через `model/runtime/index.ts` → `simetra/model`. Одна таблиця імен керує перевіркою груп; одна таблиця класів покриває кожне поле схеми. `causeOf` читає лише білий перелік полів через один безпечний читач; помилку бази визначає предикат `sqlstateOf` — той самий, на який #368 переведе `normalizeError` (`server/port.ts`). Правило `initiator` живе в `serviceClaimsRefusal` (`model/runtime/session.ts`) — одній функції для схеми claims і серіалізатора T3 `claimsText`.

**Спека.** `docs/superpowers/specs/2026-12-18-tech-journal-design.md` §3 рядок Ж1, §4, §6; частина «Сервер» `2026-12-18-tech-journal-server-design.md` §5.1 (повний зміст блоку), §5.2 (межа доставки — не цей блок); частина «Хост» `2026-12-18-tech-journal-host-design.md` §5.6 (таблиця імен `data.<вид>`). ADR-0172, ADR-0173.

## Глобальні обмеження

- T0: лише `zod`; без `Buffer`, `node:*`, `crypto`; `TextEncoder` — глобальний API, дозволений.
- Кожна об'єктна схема події — `z.strictObject` на кожному рівні, зокрема вкладені групи (типовий `z.object` мовчки відкидає невідомий ключ).
- Повідомлення відмов схеми й claims — за `AGENTS.md` «Messages for agents»: що не так, правило, виправлення, стабільний код.
- Наявні тести лишаються зеленими, зокрема `server/__tests__/transaction.test.ts` («accepts claims only from the serializer») і `model/__tests__/runtime-contracts.test.ts` (`sessionClaimsSchema`, `serviceClaimsRefusal`).
- Мутаційні перевірки безпеки — лише на закоміченому дереві, з поверненням файлу після кожної.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-Ж1-1 | Схема — один `z.strictObject` загальних полів і всіх груп (усі групи необов'язкові) плюс перевірка за експортованою таблицею імен `DIAGNOSTIC_EVENT_NAMES`: ім'я → обов'язкові й дозволені поля **і підполя груп** `counts`, `attributes`, `client`, `http`, `database` (напр. `runtime.buffer-overflow` вимагає `counts.dropped`, `agent.call` дозволяє лише `counts.rows`, `journal.dropped` вимагає `attributes.source` і `attributes.kind` ∈ `queue`/`intake`, `journal.export-failed` дозволяє лише `http.status` і `attributes.error`, `client.error` вимагає `client.kind` і `client.fingerprint`, рядки `data.<вид>` — підполя `counts` частини «Хост» §5.6). Відкриті простори `app.`/`host.` — рядки таблиці за шаблоном простору. Дискримінований союз не годиться: імена `app.*` і `host.*` — шаблон, не літерал. Відмова називає ім'я, зайву чи відсутню групу й дозволений перелік. Рядок таблиці шукається лише за власним ключем (`Object.hasOwn` чи `Map`), а перевірка за таблицею захищена від значень не того типу: у zod 4 об'єктний `superRefine` біжить і після провалу поля `name`, тож `safeParse` будь-якого входу (`name: "constructor"`, `"__proto__"`, `42`, група — не об'єкт) дає `success: false` і не кидає. | немає |
| Р-Ж1-2 | `method` — рядок граматики ідентифікатора (`^[a-z][A-Za-z0-9]{0,63}$`), не перелік методів: T0 не бачить `CommandRuntime` (T3). Повноту (кожен метод має подію) тримає `Record` Ж2 за ключами інтерфейсу. | §5.1 — речення: `method` у схемі — граматика, перелік тримає Ж2 (задача 0) |
| Р-Ж1-3 | Схема не судить рівень за іменем і перехресні правила `runtime.call` (`attempt` лише при `transaction` ≠ `none`, `code`/`reason` при відмові): це правила виробника, їх тестує Ж2. Наявність причини для оператора за іменем теж не судить схема: причина — поза Zod (`DiagnosticRecord`). | §5.1 — речення: рівень і перехресні правила `runtime.call` судить виробник, не схема (задача 0) |
| Р-Ж1-4 | Перелік Ж1 містить усі імена спеки: §5.1 і девʼять `data.<вид>` частини «Хост» §5.6 з їхніми полями. Ж5 додає лише виробника, не імена. | немає |
| Р-Ж1-5 | Помилку бази визначає один T0-предикат `sqlstateOf(value): string \| undefined` за класом Postgres: рядковий `code` із 5 символів `[0-9A-Z]`, перший — цифра, або клас `F0`/`HV`/`P0`/`XX` (`SQLSTATE_PATTERN`, той самий у `databaseSchema.sqlstate`); переліку мережевих кодів немає. Разом із ним у T0 — безпечний читач рядкового поля. `causeOf` дає `kind: "database"` тоді й лише тоді, коли `sqlstateOf` визначений. #368 переводить `normalizeError` на цей предикат; копії в designer — окремий issue (рішення архітекторки після фінального рев'ю). | §5.1 — речення про `sqlstateOf` біля `causeOf` (задача 0) |
| Р-Ж1-6 | Межі розміру (`message` і кожне текстове поле ≤ 8 КіБ, `stack` ≤ 16 КіБ) — у байтах UTF-8; обрізання не розриває кодової точки (сурогатної пари). Довгий рядок спершу обрізається до межі в кодових одиницях, потім міряється — вартість не залежить від довжини входу. | §5.1 — «КіБ UTF-8» (задача 0) |
| Р-Ж1-7 | Схвалено архітекторкою 18.12. Кинутий рядок-примітив → `kind: "exception"`, `name: "Error"`, `message` — сам рядок (обрізаний); інший примітив, `null`, `undefined` → `message: ""`. Інакше `throw "текст"` губить єдину причину. Ланцюг `cause` не читається; поля поза білим переліком (`internalQuery`, `position`, `file`, власні поля застосунку) — ніколи. | §5.1 — речення про примітив (задача 0) |
| Р-Ж1-8 | UUID у події (`eventId`, `callId`, `object`, `actor.userId`, `actor.pin`, `initiator.userId`) — `z.guid()`, як `pin` у `sessionClaimsSchema`: UUID Postgres буває без RFC-варіанта. | немає |
| Р-Ж1-9 | Правило `initiator` — у `serviceClaimsRefusal` **до** раннього повернення для сесії без `principal_key` і `system`: `initiator` без `system: true` (людина, агент, `principal_key`) — умова — `claims.system !== true`, а не наявність ключа (`present`): `system: false` чи `"true"` з `initiator` — теж відмова; форму `initiator` (хоча б одне поле, `z.guid()`, граматика `job`) функція судить тим самим `initiatorSchema` (`safeParse`), бо `claimsText(…, "service")` схеми claims не запускає. Так його судять і схема claims, і `claimsText` T3 без правки T3. Повідомлення цієї функції, яких торкається зміна, приводяться до форми «Messages for agents». `initiator` стає зарезервованим claim: провайдер, що ставить такий claim людині, отримає `command.unauthenticated` — свідомо (спека §6 «Атрибуція»). | немає |
| Р-Ж1-10 | Граматика імені інструмента агента — експортований T0-шаблон (`^[A-Za-z0-9_.-]{1,128}$`) і стала `<invalid>`; поле `agent.tool` бере їх. Копію `TOOL_NAME` у `shell/mcp/entry.ts` замінює Ж4 (він перебудовує цей вхід). | немає |
| Р-Ж1-11 | Таблиця класів `DIAGNOSTIC_FIELD_CLASSES` — ключ = шлях поля (`database.sqlstate`, `actor.initiator.job`, `client.frames[]`, `attributes.*`), значення — `identifier` чи `producer` (лише `attributes.*`, Р-Ж1-14); клас `value` і `secret` у схемі події заборонені. Тест обходить схему рекурсивно (вкладені об'єкти, масиви, записи, необов'язкові обгортки) і звіряє множини шляхів в обидва боки. | немає |
| Р-Ж1-12 | Мапа `COMMAND_ERROR_OUTCOME` — `satisfies Record<CommandErrorCode, "refused" \| "failed">` у `diagnostics.ts`; `failed` — рівно дев'ять кодів §5.1. Новий код без рядка не компілюється. | немає |
| Р-Ж1-13 | Виробник перевіряє поле із зовнішнього джерела експортованою схемою цього поля чи групи (`safeParse`) і не включає значення, що не пройшло. Окремого будівника події Ж1 не дає: перший виробник (#368) показує, чи він потрібен. | немає |
| Р-Ж1-14 | Схвалено архітекторкою 18.12 (варіант А з уточненням). `http.route` — символи шаблону `[A-Za-z0-9/_.$:{}-]` (без `%`), ≤ 128; виробник кладе id маршруту роутера, не шлях; схема відсікає кодовані символи й адреси, але не сегмент-токен. `attributes` подій `app.*`/`host.*` граматики значень не мають і в таблиці класів мають окремий клас `producer` — «поле виробника: застосунок чи хост гарантує, що там лише ідентифікатори; платформа не фільтрує». Те саме речення — у §5.1 і в JSDoc схеми `attributes`; JSDoc `ctx.diagnose` повторює його в Ж2. Платформні події `journal.*` пишуть в `attributes` лише власні значення (ім'я помилки, перелічення). | §5.1 — граматика `http.route`, клас «поле виробника» в таблиці класів (задача 0; відзначити в тілі PR) |

## Інтерфейси

- **Дає (з `simetra/model`):** `diagnosticEventSchema`, тип `DiagnosticEvent`; `DIAGNOSTIC_EVENT_NAMES`; схеми полів і груп (`actor`, `initiator`, `database`, `agent`, `http`, `client`, `counts`, `attributes`); `DIAGNOSTIC_FIELD_CLASSES`; `OperatorCause`, `causeOf`, `sqlstateOf`; `DiagnosticRecord`, `DiagnosticSink`, `CallContext`; `COMMAND_ERROR_OUTCOME`; шаблон імені інструмента агента; `initiatorSchema` і поле `initiator` у `SessionClaims`.
- **Споживачі:** #368 (`DiagnosticRecord`, `DiagnosticSink`, `causeOf`, `sqlstateOf` для `normalizeError`), Ж2 (`runtime.call`, `CallContext`, `initiator`, `COMMAND_ERROR_OUTCOME`), Ж3, Ж4 (шаблон імені інструмента), Ж5 (імена `data.*`, `client`).
- **Бере:** `COMMAND_ERROR_CODES` (`model/runtime/errors.ts`), `ObjectOperation` (`model/runtime/operation.ts`), `sessionClaimsSchema`/`serviceClaimsRefusal` (`model/runtime/session.ts`).

## Механізми блоку

| Концепт | Наявний механізм | Запит orient | Новий → задача |
| --- | --- | --- | --- |
| SQLSTATE проти мережевого коду | `normalizeError` (`server/port.ts`, T3) | `orient normalizeError` | T0 `sqlstateOf` — задача 2; T3 переходить у #368 (Р-Ж1-5) |
| безпечне читання поля винятку | локальний `text` у `normalizeError` | `orient normalizeError` | T0-читач поряд із `sqlstateOf` — задача 2; T3 — #368 |
| граматика імені інструмента | `TOOL_NAME` у `shell/mcp/entry.ts` (T6) | `orient TOOL_NAME` | T0-шаблон — задача 1; T6 — Ж4 (Р-Ж1-10) |
| правило службових claims | `serviceClaimsRefusal` (`model/runtime/session.ts`) | `orient serviceClaimsRefusal` | наявний — задача 3 |
| результат коду помилки | немає | `orient COMMAND_ERROR_CODES` | новий — задача 1 |
| подія, перелік імен, класи, порт | немає (`LogEntry` T3, `CoreLogEntry` T4 зникають у #368, Ж5) | `orient --map "журнал діагностика"` | новий — задача 1 |

## Інваріанти безпеки

| Інваріант | Тест, що червоніє | Мутація |
| --- | --- | --- |
| Кожне поле схеми має рядок класу, і жоден рядок не має класу `value`/`secret` | рекурсивний обхід схеми проти `DIAGNOSTIC_FIELD_CLASSES` | додати вкладене поле (напр. `database.message`) без рядка; додати рядок із класом `value` |
| Невідомий ключ відхиляється на кожному рівні | подія з зайвим ключем у кожній групі й у `actor.initiator` | замінити `z.strictObject` однієї вкладеної групи на `z.object` |
| Ім'я поза переліком і група, не дозволена імені, відхиляються | таблично по кожному імені: одна недозволена група → відмова; кожна обов'язкова відсутня → відмова | прибрати перевірку дозволених груп; зробити шаблон простору `^(app\|host)\.` без межі довжини; шукати рядок як `table[name]` (тест: `constructor`, `__proto__`, `toString`, нерядковий `name` — `success: false` без винятку) |
| `causeOf` копіює лише білий перелік | виняток із власними полями `authorization`, `token`, `config.headers`, `internalQuery`, `cause` → у `JSON.stringify(causeOf(…))` жодного з їхніх значень | замінити побудову розгортанням об'єкта-джерела |
| `causeOf` не кидає ні на чому | відкликаний `Proxy`, геттер, що кидає, `Symbol.toPrimitive`, що кидає, `TypeError` без власного `name` (успадкований), примітиви, `null` | прибрати `try` навколо читання одного поля |
| Межі розміру | кирилиця й емодзі на межі: результат ≤ межі байтів UTF-8, без розірваної сурогатної пари; `stack` 16 КіБ, решта 8 КіБ | поміняти межу `stack` і `message`; різати за кодовими одиницями |
| `sqlstateOf` не плутає мережевий код | `EPIPE` і кожен код мережевого переліку → `undefined`; `23505` → `23505` | прибрати перевірку мережевого переліку |
| `initiator` лише при `system: true` | схема claims і `serviceClaimsRefusal`: людина з `initiator`, `principal_key` з `initiator` → відмова з `path: "initiator"`; `system: true` з `initiator` → прийнято; `system: true` з `initiator: {}` чи з недійсним `userId` → відмова і в `serviceClaimsRefusal`; `system: false` і `system: "true"` з `initiator` → відмова в `serviceClaimsRefusal` | перенести перевірку `initiator` після раннього повернення; судити лише наявність `initiator` без форми; замінити `system !== true` перевіркою наявності ключа |

## Задачі

### Задача 0 — Якорі й поправки спеки

- **Файли:** план; частина «Сервер» §5.1
- **Готово, коли:** `orient --plan` і `doc anchors` чисті; §5.1 має речення Р-Ж1-2, Р-Ж1-3, Р-Ж1-5, Р-Ж1-6, Р-Ж1-7, Р-Ж1-14 ; `doc lint` чистий
- **Після:** —
- **Перевірка:** `doc anchors && doc lint`

### Задача 1 — Подія, імена, класи, порт, мапа результату

- **Файли:** `model/runtime/diagnostics.ts`, `model/runtime/index.ts`, тест `model/runtime/__tests__/diagnostics.test.ts`
- **Готово, коли:** інваріанти рядків 1–3 зелені й червоніють на своїх мутаціях; кожне ім'я таблиці має позитивний приклад, що проходить схему, і негативні: без обов'язкового підполя й з підполем поза дозволеним (кожен рядок `data.<вид>`, `journal.*`, `agent.call`, `client.error`, `runtime.buffer-overflow`); поля §5.1 з їхніми межами (регекси, довжини, `attributes` ≤ 16 ключів, `frames` ≤ 5 без `?`/`#`, `traceId`/`spanId` не всі нулі); `COMMAND_ERROR_OUTCOME` — дев'ять `failed`; типи порту й `CallContext` експортовано з `simetra/model` (тест імпортує з точки входу); typecheck і lint пакета зелені
- **Після:** 0
- **Перевірка:** `run-tests unit --filter diagnostics`

### Задача 2 — `sqlstateOf`, безпечний читач, `causeOf`

- **Файли:** `model/runtime/diagnostics.ts` (чи сусідній файл `operator-cause.ts`), тест
- **Готово, коли:** інваріанти рядків 4–7 зелені й червоніють на мутаціях; поля `database` — `sqlstate`, `message`, `detail`, `hint`, `where`, `schema`, `table`, `column`, `constraint`, `routine`; без рядкового `name` — `"Error"`
- **Після:** 1
- **Перевірка:** `run-tests unit --filter diagnostics`

### Задача 3 — `initiator` у claims

- **Файли:** `model/runtime/session.ts`, `model/__tests__/runtime-contracts.test.ts`
- **Готово, коли:** інваріант рядка 8 зелений і червоніє на мутації; повідомлення функції — у формі «Messages for agents»; `transaction.test.ts` зелений
- **Після:** 0
- **Перевірка:** `run-tests unit --filter runtime-contracts`, `run-tests unit --filter transaction`

### Задача 4 — Кінець блоку

- **Файли:** —
- **Готово, коли:** мутації інваріантів на закоміченому дереві, результат у тілі PR; `run-tests unit --changed` зелений; фінальне рев'ю (Opus, лінза безпеки й класифікації) без безпекової major
- **Після:** 1–3
- **Перевірка:** `run-tests unit --changed`

Push після кожної задачі через `pr-gate open --draft` (перший раз — з `Closes #873`).

## Задачі власника

немає

## Підсумок аудиту

Раунд 1 — дві лінзи паралельно: Sonnet «план проти спеки й коду» (з лінзою id рішень) і Opus «безпека й класифікація» (ризик: claims `initiator`, класи полів ADR-0173). Sonnet: 2 major на виконуваність — підполя груп за іменем (`counts.dropped`, `attributes.kind` тощо) і форма `initiator` у `serviceClaimsRefusal`, бо `claimsText(…, "service")` схеми не запускає; 1 minor — поправки §5.1 для Р-Ж1-2 і Р-Ж1-3. Усі виправлено в плані. Opus: 0 blocker, 0 security major; 3 minor — пошук рядка таблиці імен за ключем прототипу кидає з `safeParse` (перевірено на zod 4.6.7), умова `system !== true` замість наявності ключа, клас `attributes` і `http.route`; перші два внесено в Р-Ж1-1, Р-Ж1-9 та інваріанти, третій — розвилка архітекторці, схвалено варіант А з окремим класом «поле виробника» (Р-Ж1-14). Спростованих знахідок немає. Тригера раунду 2 немає (жодного blocker і безпекової major), Codex не потрібен.
