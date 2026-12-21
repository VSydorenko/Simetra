# Умова над реквізитами: одна таблиця «оператор × тип» і один обчислювач

Issue: #908 — статус у GitHub (`track`), не в цьому файлі
Glossary: `docs/GLOSSARY.md` · ADR: [ADR-0174](../../adr/0174-metadata-standards-condition-reference-identity-value-name.md)
Mechanisms touched: [читання даних](../../architecture/data-read.md) «Запит читання», [дані клієнта](../../architecture/client-data.md) «Сесія й рантайм», «Предикати»

## 1. Мета

Умову над реквізитами судять будівник SQL (T3) і обчислювач у JS. Правило «який оператор дозволений для типу» у кожного своє, тож зміна в одному місці мовчки розводить базу й браузер. Після блоку правило — одна таблиця T0, а обчислювач — чиста функція T0. Його беруть ядро даних (T4) і модель інтерфейсу (UI-3, `visibleWhen`).

## 2. Поза межами

- Скалярна частина значень фільтра — #907.
- Умова джерела прав (`sourceConditionSchema`) — #905; рядковий обчислювач прав — #589.
- Перевірка оператора й типу літерала `visibleWhen` у компіляторі — UI-2 (#474); вона викликає `filterOperatorAllowed`.
- Фільтр джерел регістра в T4 — К6b (#774). Таблиця вже має типи його колонок.
- Семантика фільтра, коди й шляхи відмов: блок їх не змінює.

## 3. Блоки

| Блок | Обсяг | Готово, коли | Залежить від |
| --- | --- | --- | --- |
| Б1 Таблиця й обчислювач у T0 | `model/runtime/filter-operators.ts`, `model/runtime/filter-evaluator.ts`; переведення `server/read-filter.ts`, `server/read.ts`, `data/store/filter.ts` та їхніх споживачів; тести §5.4; поправки двох документів механізмів | тест рівності `test/db/filter-equivalence.db.test.ts` зелений; мутації §5.4 червоні; тест форми зелений | #473 (злито) |

## 4. Інтерфейси

Усі — публічний вхід `simetra/model`.

| Інтерфейс | Вид | Власник | Споживачі | Визначено |
| --- | --- | --- | --- | --- |
| `filterOperatorAllowed(field, op)`, `fieldOrderable(field)`, тип `FilterFieldType` | API | Б1 | T3, обчислювач T0, UI-2, #589, К6b | §5.1 |
| `compileFilter(filter, info, collator)`, `fieldInfoOf(entry)`, `filterCollator()`, типи `FieldInfo`, `FieldDescriptor` | API | Б1 | T4, UI-3 | §5.2, §5.3 |
| `compareRows(orderBy, info, keyName, collator)` | API | Б1 | T4 | §5.2 |

## 5. Блок докладно

### 5.1 Таблиця

Вхід — три факти про поле: `{ type, array?, pair? }`. Реквізиту каталогу вхід не потребує, бо компілятор (UI-2) каталогу ще не має. `FilterFieldType` — логічні типи T0, `Raw` і платформні поля `Key`, `Version`, `Parent`, `LineNumber`. Таблиця — `Record` за `FilterFieldType`: новий тип без рядка не компілюється.

| Поле | Оператори |
| --- | --- |
| `String`, `Text` | усі |
| `UUID`, `Integer`, `SmallInt`, `BigInt`, `Numeric`, `Boolean`, `Date`, `DateTime`, `Ref` (зокрема перерахування), `Key`, `Version`, `Parent`, `LineNumber` | `eq`, `ne`, `in`, `lt`, `lte`, `gt`, `gte`, `isNull` |
| `Bytes`; поліморфна пара | `eq`, `ne`, `in`, `isNull` |
| `Json`, `RichText`, `Raw`; масив будь-якого типу | `isNull` |

`fieldOrderable` читає ту саму таблицю: поле сортується тоді, коли дозволено `lt`. Причина — keyset-умова сторінки будує `lt`/`gt` за полями `orderBy`, тож ці два правила не можуть різнитися. Перевірки `sortable` у `server/read.ts` і `data/store/filter.ts` зникають.

`FILTER_OPERATORS` лишається в `read.ts` без зміни форми: з нього будує свій лист `visibleWhen`.

### 5.2 Межа T0 і T4

`data/store/filter.ts` стану ядра не тримає: колатор приходить параметром, `CoreLimits` не читається. До T4 його прив'язують код `DataError`, тип рядка `Values` і дві мемоїзації. T0 бере рядок як `Readonly<Record<string, unknown>>`.

| Частина `data/store/filter.ts` | Де живе | Причина |
| --- | --- | --- |
| `fieldInfoOf`, `filterCollator` | T0 | вхід обчислювача |
| `kindOf`, `canonical`, `compareText`, `compareDecimal`, `compareValues`, `operand`, `condition`, `compileNode` | T0, не експортуються | чисті функції; `kindOf` не називає `Json`, `RichText` і `Raw`: таблиця не пускає їх до порівняння |
| `compileFilter` | T0, без мемоїзації | викликач сам тримає скомпільовану умову |
| `compareRows` | T0 | ділить з умовою `canonical` і `compareValues`; інакше публічними стали б вони |
| `allows`, `sortable` | прибрано | таблиця §5.1 |
| `WeakMap` `infos` | прибрано | ядро вже тримає `ObjectState.info`; `receiver.ts` бере його |
| `checkKnown` і `data.unsupported-predicate` | T4 | код каналу T4 |
| `compileViewFilter` і `WeakMap` `compiled` | T4 | єдиний вхід T4 до обчислювача: його беруть `forms.ts` і `evaluateFilter`; мемоїзація — бо сигнали судять той самий фільтр на кожен рядок |
| `evaluateFilter` | T4 | суд одного рядка для сигналів, через `compileViewFilter` |
| `checkFilterBudget` | T4 | keyset-умова вікна; межа перед `checkKnown` |
| `nullableOf` | T4 | потрібна лише keyset-умові вікна |

T0 відмовляє на невідоме поле, оператор чи вузол так само, як будівник T3: `command.invalid` зі шляхом. Порядок у `compileViewFilter`: мемоїзована умова → `checkFilterBudget` → `checkKnown` (`data.unsupported-predicate`) → `compileFilter` T0. Межа йде першою, бо `checkKnown` рекурсивний і власної межі не має. Реекспорту T0 з `data/store/filter.ts` немає.

T0 лишається без залежностей: `Intl` і `TextEncoder` — глобалі стандарту, а не Node API чи пакети.

### 5.3 Вхід для UI-3

```ts
const info = fieldInfoOf(entry) // запис клієнтського каталогу, раз на об'єкт
const visible = compileFilter(visibleWhen, info, filterCollator()) // раз на умову
visible(values) // на кожному малюванні
```

- **Лист.** `VisibleWhen` — підмножина `Filter`: логічне ім'я реквізиту й скаляр JSON.
- **Рядок.** Значення — у логічній формі рядка картки: перерахування — ім'я, а не мітка бази. `CardDraft.values` тримає й сирий текст, який кодек відхилив. Для такого поля UI-3 передає підтверджене значення рядка; у нового запису підтвердженого рядка немає, тоді поле відсутнє, тобто `NULL`. Інакше `BigInt` кинув би виняток на малюванні, а `Integer` порівняв би `NaN`.
- **`NULL`.** Логіка тризначна, як у SQL. Невизначений результат — `false`, тобто елемент сховано. Відсутнє поле — `NULL`.
- **Відмови.** Усі — при компіляції, `CommandFailure` `command.invalid` з `path` від `where`; виклик на рядку в логічній формі не відмовляє. Дозвіл оператора й тип літерала раніше перевіряє UI-2.
- **Лінивий реквізит.** Умова за ним — відмова `reason: "lazy"`, як у будівника. Для `visibleWhen` ту саму межу ставить діагностика UI-2 — зразок `rights.carrier-lazy`. До дочитування значення невідоме, і елемент блимав би.

### 5.4 Тести

| Інваріант | Тест | Мутація, що робить його червоним |
| --- | --- | --- |
| База й JS обирають ті самі рядки й однаково відмовляють | тест рівності; до генерованих фільтрів додано повний перебір «реквізит фікстури × оператор» | споживач оминає таблицю: T3 чи обчислювач дозволяє `lt` для пари |
| Таблиця відповідає §5.1 | юніт-тест T0 з буквальними очікуваннями для кожного `FilterFieldType`, пари й масиву | клітинка таблиці змінена; тест рівності цього не бачить, бо змінюються обидві сторони |
| Другої таблиці немає | тест за формою коду: у production-файлах `simetra` і `@simetrajs/designer`, що посилаються на контракт умови T0 (`Filter`, `FilterCondition`, `FilterOperator`, `FILTER_OPERATORS`, `OrderBy`), назви логічних типів (рядкові літерали й ключі об'єктів) — рівно дозволений перелік «файл → типи» з причиною; власник таблиці `model/runtime/filter-operators.ts` поза переліком | у `read-filter.ts` повернено перевірку типу |
| T4 дає `data.unsupported-predicate` на невідоме | наявні `errors-properties.test.ts`, `data-error-what.test.ts` | прибрано `checkKnown` |
| Межа фільтра перевіряється до невідомого | юніт-тест T4: фільтр понад межу глибини з невідомим полем дає `command.invalid`, `where` | `checkKnown` стоїть перед `checkFilterBudget` |

Тест форми — не лінт: конфіг лінту змінює UI-12 (#853).

### 5.5 Документи

- `docs/architecture/data-read.md` «Запит читання» — правило операторів за типом і власник таблиці.
- `docs/architecture/client-data.md` «Предикати» — обчислювач у T0, у T4 лише код невідомого й мемоїзація.
- [Модель інтерфейсу](2026-11-26-ui-model-design.md) — поправки вносить лінія інтерфейсу:
  - §5.3 «Умова видимості»: обчислювач дає `simetra/model` (`compileFilter`); хост застосовує скомпільовану умову на кожному малюванні;
  - §5.2, дві діагностики `visibleWhen`: оператор не дозволений для типу реквізиту (`filterOperatorAllowed`); реквізит має `load: "lazy"`;
  - §3: UI-3 залежить від #908; в UI-2 від #908 залежить лише задача перевірки `visibleWhen`.

## 6. Безпека й цілісність даних

Обчислювач — не межа безпеки: рядки обирає база під RLS, `visibleWhen` нічого не закриває. Будівник T3 і далі перевіряє дозвіл оператора до SQL; імена — лише з каталогу, значення — зв'язані параметри. Запису блок не торкається.

## 7. Відкриті питання

Немає.
