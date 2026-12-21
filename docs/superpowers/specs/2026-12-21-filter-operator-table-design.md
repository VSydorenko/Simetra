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

`data/store/filter.ts` стану ядра не тримає: колатор приходить параметром, `CoreLimits` не читається. До T4 його прив'язують лише код `DataError` і дві мемоїзації.

| Частина `data/store/filter.ts` | Де живе | Причина |
| --- | --- | --- |
| `fieldInfoOf`, `filterCollator` | T0 | вхід обчислювача |
| `kindOf`, `canonical`, `compareText`, `compareDecimal`, `compareValues`, `operand`, `condition`, `compileNode` | T0, не експортуються | чисті функції |
| `compileFilter` | T0, без мемоїзації | викликач сам тримає скомпільовану умову |
| `compareRows` | T0 | ділить з умовою `canonical` і `compareValues`; інакше публічними стали б вони |
| `allows`, `sortable` | прибрано | таблиця §5.1 |
| `WeakMap` `infos` | прибрано | ядро вже тримає `ObjectState.info`; `receiver.ts` бере його |
| `checkKnown` і `data.unsupported-predicate` | T4 | код каналу T4 |
| `WeakMap` `compiled` | T4 | сигнали судять той самий фільтр на кожен рядок |
| `checkFilterBudget`, `nullableOf` | T4 | потрібні лише keyset-умові вікна |

T0 відмовляє на невідоме поле, оператор чи вузол так само, як будівник T3: `command.invalid` зі шляхом. T4 перевіряє невідоме раніше й дає `data.unsupported-predicate`. Реекспорту T0 з `data/store/filter.ts` немає.

T0 лишається без залежностей: `Intl` і `TextEncoder` — глобалі стандарту, а не Node API чи пакети.

### 5.3 Вхід для UI-3

```ts
const info = fieldInfoOf(entry) // запис клієнтського каталогу, раз на об'єкт
const visible = compileFilter(visibleWhen, info, filterCollator()) // раз на умову
visible(values) // на кожному малюванні
```

- **Лист.** `VisibleWhen` — підмножина `Filter`: логічне ім'я реквізиту й скаляр JSON.
- **Рядок.** Значення — у логічній формі рядка картки, як їх дає кодек поля. Текст, якого кодек не прийняв, у рядок не потрапляє.
- **`NULL`.** Логіка тризначна, як у SQL. Невизначений результат — `false`, тобто елемент сховано. Відсутнє поле — `NULL`.
- **Відмови.** Усі — при компіляції, `CommandFailure` `command.invalid` з `path` від `where`; виклик на рядку в логічній формі не відмовляє. Дозвіл оператора й тип літерала раніше перевіряє UI-2.
- **Лінивий реквізит.** Умова за ним — відмова `reason: "lazy"`, як у будівника. Для `visibleWhen` ту саму межу ставить діагностика UI-2 — зразок `rights.carrier-lazy`. До дочитування значення невідоме, і елемент блимав би.

### 5.4 Тести

| Інваріант | Тест | Мутація, що робить його червоним |
| --- | --- | --- |
| База й JS обирають ті самі рядки й однаково відмовляють | тест рівності; до генерованих фільтрів додано повний перебір «реквізит фікстури × оператор» | споживач оминає таблицю: T3 чи обчислювач дозволяє `lt` для пари |
| Таблиця відповідає §5.1 | юніт-тест T0 з буквальними очікуваннями для кожного `FilterFieldType`, пари й масиву | клітинка таблиці змінена; тест рівності цього не бачить, бо змінюються обидві сторони |
| Другої таблиці немає | тест за формою коду: поза власником жоден production-файл `simetra` і `@simetrajs/designer`, що бере з T0 `Filter`, `FilterCondition`, `FilterOperator`, `FILTER_OPERATORS` чи `OrderBy`, не містить літералів `"Json"`, `"RichText"`, `"Bytes"`, `"Raw"` | у `read-filter.ts` повернено перевірку типу |
| T4 дає `data.unsupported-predicate` на невідоме | наявні `errors-properties.test.ts`, `data-error-what.test.ts` | прибрано `checkKnown` |

Тест форми — не лінт: конфіг лінту змінює UI-12 (#853).

### 5.5 Документи

- `docs/architecture/data-read.md` «Запит читання» — правило операторів за типом і власник таблиці.
- `docs/architecture/client-data.md` «Предикати» — обчислювач у T0, у T4 лише код невідомого й мемоїзація.
- [Модель інтерфейсу](2026-11-26-ui-model-design.md) — поправка лінії інтерфейсу. У §5.1 «Умова видимості» замість «де його бере UI-3, вирішують UI-3 і лінія даних клієнта» — «його дає `simetra/model` (`compileFilter`)». У §5.2 додається діагностика: `visibleWhen` називає реквізит з `load: "lazy"`.

## 6. Безпека й цілісність даних

Обчислювач — не межа безпеки: рядки обирає база під RLS, `visibleWhen` нічого не закриває. Будівник T3 і далі перевіряє дозвіл оператора до SQL; імена — лише з каталогу, значення — зв'язані параметри. Запису блок не торкається.

## 7. Відкриті питання

Немає.
