# План #908: одна таблиця «оператор × тип» і обчислювач умов у T0

**Статус:** прийнято `client-data-architect`. Незлитої роботи план не потребує.
**Спільні ресурси:** рівень `db` — лише `run-tests db` (вільний стек пулу); чужий стек не спиняти. Повні рівні — лише CI.
**Заборони:** `packages/simetra/src/compiler/**`, `packages/simetra/src/ui/**` і конфіг лінту не змінювати (UI-2, UI-12). Виняток, погоджений архітекторкою: два тексти в `packages/simetra/src/compiler/messages.ts` — `attribute.load-not-allowed` і `attribute.max-bytes-not-allowed`. Злиття в `main` — лише chief-architect.

## Мета, архітектура, спека

Правило «чи порівнюється тип і чи має порядок» — одна таблиця T0, обчислювач умов — чиста функція T0. Випадки без вимоги зникають, решта коду переходить на стандарт; файлу `packages/simetra/src/data/store/filter.ts` після блоку немає. Спека — [таблиця операторів](../specs/2026-12-21-filter-operator-table-design.md) §3–§6, [ADR-0183](../../adr/0183-one-string-order-of-database.md).

## Глобальні обмеження

- Без реекспорту T0 з T4: споживачі імпортують `simetra/model`.
- Кожне змінене чи вилучене очікування, рядок таблиці випадків і вхід сортування чи фільтра в тестах відповідає рядку спеки §5.2. Заміна зберігає властивість, яку тест мав: нічия, `NULL`, напрям, поле сортування, відмінне від поля фільтра. Звіт задачі дає цей перелік; усе інше — розвилка до архітекторки.
- `core-model.ts` ≤ 6240 рядків, `journal-model.ts` — не більше, ніж у `main` (#818).
- `packages/simetra/src/model/runtime/read.ts` не змінювати: далі його бере К6b.
- #905, #907, #589 і `BigInt`-рядки у знімку SSR — не тут.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-908-1 | Файли T0 — `filter-operators.ts` (таблиця, `reason`) і `filter-evaluator.ts` (обчислювач, `compareRows`, `nullableOf`) у `packages/simetra/src/model/runtime/`. `nullsFirstOf` — у `keyset.ts`: це правило порядку, і один із трьох споживачів уже там | немає |
| Р-908-2 | Фікстура `filter-fixture.ts` переходить у `packages/simetra/src/model/runtime/__tests__/`: T0 не імпортує вгору. Її відмови на невідоме мають форму T3, і DB-тест звіряє їх без пропуску | немає |
| Р-908-3 | Тест форми — за контрактом guard-тесту скіла `writing-tests`: символи через type checker, дозволений перелік. Словник — `LOGICAL_TYPES` і `Raw`, узятий з коду; платформні поля поза ним, це записана межа гарантії. Рахуються рядкові літерали й ключі об'єктів. Позитивний контроль — на кожен пакет: файлів > 0, а `simetra/model` з файлу `designer` веде до символів T0. Очікуваний перелік: `read-filter.ts` — `Integer` (номер рядка), `mapping.ts` — `BigInt`, `list-host.ts` — `Ref`, `filter-evaluator.ts` — `String`, `Text`, `Integer`, `SmallInt`, `BigInt`, `Numeric`, `Boolean`, `DateTime` (спосіб порівняння), без групи «наявність»; власник таблиці поза переліком | §5.5 |
| Р-908-4 | Утриманий вигляд іде в сигнал через `ActiveView`: він несе свою форму, а `markViews` приймає вигляд, а не `spec` | §5.2 |

## Інтерфейси

Дає (`simetra/model`) — спека §4. Бере без змін: `filterSchema`, `filterWithinLimits`, `encodeItemValue`, `encodePair`.

## Механізми блоку

| Концепт | Наявний механізм | Запит `orient` | Новий |
| --- | --- | --- | --- |
| Порівнянність і порядок типу | копії `allows` і `sortable`: `packages/simetra/src/server/read-filter.ts`, `packages/simetra/src/server/read.ts`, `packages/simetra/src/data/store/filter.ts` | `orient allows`, `orient sortable` | власник → задача 1; копії зникають у задачах 1 і 2 |
| Обчислювач умови | `compileFilter` у `packages/simetra/src/data/store/filter.ts` | `orient compileFilter` | ні, переноситься в задачі 2 |
| `reason` відмови | `VALUE_REASONS` у `packages/simetra/src/model/runtime/errors.ts` | `orient VALUE_REASONS` | ні, сталі за тим самим зразком, задача 1 |
| Типове місце `NULL` | три копії: `compareRows`, `packages/simetra/src/model/runtime/keyset.ts`, `packages/simetra/src/data/store/window.ts` | `orient keysetFilter` | ні, одна функція в `keyset.ts`, задача 2 |

## Інваріанти

Перевірка T3 до SQL — бар'єр, що мусить лишитися; таблиця його лише звужує.

| # | Інваріант | Тест | Мутація → червоний |
| --- | --- | --- | --- |
| І1 | T3 відмовляє на оператор не для типу до SQL, з `reason` | `packages/simetra/src/server/__tests__/read-filter.test.ts` | прибрано виклик таблиці в `condition` |
| І2 | Клітинки таблиці й `reason` = спека §5.1 | новий юніт-тест таблиці, буквальні очікування для кожного `FilterFieldType` і масиву | `Ref` отримує `lt`; `Bytes` отримує `eq` |
| І3 | База й JS судять однаково | `packages/simetra/test/db/filter-equivalence.db.test.ts`, повний перебір «реквізит × оператор». Дозволені клітинки — буквальний перелік тесту, не таблиця T0; кожна дає ключі, а не відмову, і хоч одне її значення обирає непорожню множину | обчислювач дозволяє `lt` для пари; окремо — T3 дозволяє його |
| І4 | `full` і база дають один порядок, рядки теж | той самий файл; рядковий реквізит за зростанням з нічиєю колатора | порівняння байтів прибрано |
| І9 | Типова сторінка й keyset-сторінка з `Key` останнім — без втрат і повторів | окремий випадок у тому самому файлі; очікуваний порядок — з одного нерозбитого читання сервера, не з `compareRows` | `Key` у групі «рівність» |
| І5 | Друга таблиця не з'являється | новий тест форми | у `read-filter.ts` — порівняння з `Json`; окремо — там же `Record` з ключем `Json`; окремо — порівняння з `Json` у `filter-evaluator.ts` |
| І6 | Невідоме ім'я в запиті T4 — `command.invalid` з точним шляхом, без мережі | `packages/simetra/src/model/runtime/__tests__/mapping.test.ts`, `packages/simetra/src/model/runtime/__tests__/mapping-register.test.ts`, `packages/simetra/src/data/store/__tests__/source.test.ts`, `packages/simetra/src/data/react/__tests__/hooks.test.ts` | мапер утрачає індекс вузла — тести мапера й `source.test.ts`; обчислювач чи `compareRows` утрачає його — `hooks.test.ts`. Невідоме ім'я стоїть на ненульовому місці і в `where`, і в `orderBy` |
| І7 | Сигнал позначає лише вигляд, чий фільтр рядок проходить, — `full` і `window` | `packages/simetra/src/data/store/__tests__/receiver-signals.test.ts`: для кожного режиму один вигляд, що пропускає рядок, і один, що ні | `window` не судять і пропускають; окремо — `window` позначають завжди |
| І8 | `bigint` в операнді = його цілий текст; знімок SSR вигляду з ним — JSON | `hooks.test.ts`, `packages/simetra/src/data/store/__tests__/views.test.ts`, `packages/simetra/src/data/store/__tests__/ssr.test.ts` | нормалізацію прибрано |

## Задачі

### Задача 0. Якорі

`orient --plan` цього плану, `doc anchors`, `doc adr-free` (номер 0183). Готово: якорі збігаються з кодом.

### Задача 1. Таблиця T0 і T3 на ній

Таблиця, `OPERATOR_REASONS`, тип колонки `FilterColumn` — `FilterFieldType`; `allows`, `sortable`, `FilterColumn.lazy` і його скидання в T3 прибрано. Тести T3, що сортували за `Ref`, переписано, зокрема `packages/simetra/src/server/__tests__/read-register.test.ts`. DB-тести порядку за `Ref` — теж тут: `packages/simetra/test/db/list-order-plan.db.test.ts` (рівність за `Ref`, порядок за ключем) і `packages/designer/src/__tests__/register-read.db.test.ts`; решту знаходить `git grep` за `orderBy`.
Готово: І1, І2 зелені, мутації червоні; змінені DB-тести зелені. Команди: `run-tests unit --changed`, `run-tests db --filter <файл>`. `filter-equivalence.db.test.ts` між задачами 1 і 2 очікувано червоний: T4 ще на старому правилі.

### Задача 2. Обчислювач у T0, T4 без `filter.ts` (після 1)

Перенос за спекою §5.3; рівність `Ref` — за логічним значенням; один колатор, `userCollator` немає; `nullsFirstOf` у трьох місцях. T4 бере `simetra/model`; `checkFilterBudget` стає викликом `filterWithinLimits` у `forms.ts`. Код невідомого ще живий у `source.ts` і `use-rows.ts`. Тести обчислювача й фікстура — у T0.
Тести, що сортують за перерахуванням `status`: `packages/simetra/src/data/store/__tests__/window.test.ts`, `packages/simetra/src/data/store/__tests__/full.test.ts` і модель T4. У моделі `STATUS_FULL` і `WIDE_WINDOW` (`core-model-steps.ts`), початкові рядки й `sortEdit` (`core-model.ts`) разом переходять на нове nullable-поле `Integer` з кількома значеннями в об'єкті моделі. Заміна на `title` не годиться: `sortEdit` перестав би рухати порядок, а тест лишився б зеленим. Судді й нижні межі покриття не змінюються; закріплені зерна перевірено наново. Умови архітекторки: (1) у моделі лишається вигляд, відсортований за рядковим реквізитом; (2) самотести дефектів, які ловились через ці вигляди, ловляться тим самим шляхом, регекс `CAUGHT_BY` не розширюється, інакше розвилка; (3) сид `1282580125` з #1008 перевірено до і після зміни; якщо він більше не відтворюється, у #1008 іде коментар з останнім комітом, де він діє.
Стоп: час понад 55 хв агента або потреба змінити суддю моделі — рядок архітекторці. Коміти задачі 1 окремо від задачі 2 не пушити.
Готово: `packages/simetra/src/data/store/filter.ts` видалено; модельні тести T4 зелені; перелік змінених очікувань подано; typecheck і lint пакета зелені; чотири DB-тести, що імпортували `filter.ts` (`filter-equivalence`, `list-order-plan`, `search-starts-with`, `translations-index-proof` у `packages/simetra/test/db/`), зелені. Команди: `run-tests unit --changed`, `run-tests db --filter <файл>`.

### Задача 3. Одна відмова й `bigint` (після 2)

`readQueryToWire` — `invalid` зі шляхом на кожне невідоме ім'я; `readQueryFromWire` й операції без змін. `data.unsupported-predicate` зникає з `packages/simetra/src/data/errors.ts`, `source.ts`, `use-rows.ts` і тестів переліку кодів. `bigint` нормалізується на вході вигляду.
Готово: І6, І8 зелені, мутації червоні; `git grep unsupported-predicate -- packages` порожній. Команда: `run-tests unit --changed`.

### Задача 4. Сигнал через утриманий вигляд (після 2)

Р-908-4: `packages/simetra/src/data/store/receiver.ts`, `packages/simetra/src/data/store/writer.ts`, `ActiveView`. Повторного пошуку за `spec` на шляху сигналу немає. Позначка для вигляду, якого не утримують, лишається порожньою дією, а не позначає всі; крок `markViews` моделі — теж.
Готово: І7 зелений, мутація червона; модельні тести T4 зелені без зміни суддів. Команда: `run-tests unit --changed`.

### Задача 5. Тест рівності й тест форми (після 3)

DB-тест: повний перебір — цикл, а не випадкова вибірка; порядок з рядками; keyset з `Key` останнім. Тест форми — новий файл у `packages/simetra/test/` (Р-908-3).
Готово: І3, І4, І5, І9 зелені, мутації червоні. Команди: `run-tests db --filter <файл>` на кожен змінений DB-файл, `run-tests unit --changed`.

### Задача 6. Документи, скіли, приклад (після 5)

Перелік — спека §5.6, крім спеки інтерфейсу: її змінює UI-2. Тексти заборон `load` і `maxBytes` у регістрі — теж тут: `packages/simetra/src/model/schemas/attribute.ts` і підказки двох правил у `packages/simetra/src/compiler/messages.ts`, бо користувач бачить саме їх. Підказки в `messages.ts` — останній коміт блоку, одразу після `git merge origin/main` і рядка сесії `ui2-plan`.
Готово: `doc anchors`, `doc lint`, `pnpm metadata:check` чисті; `run-tests unit --changed` зелений.

Перед фінальним рев'ю — `git merge origin/main`. Після злиття — рядок сесіям `ui2-plan` і `VISUAL-architect`.

## Задачі власника

Немає.

## Підсумок аудиту

Чернетку до ревізії механізму перевірено окремо; її зауваження перенесено. Цей план — один раунд: «план проти спеки й коду» (Sonnet) і «ворота без хибного зеленого» (Opus). Blocker 0, security major 0; 4 major і 5 minor, усі внесено, спростованих немає. Другого раунду немає: тригера не було. Головне: модель T4 сортувала за перерахуванням, а заміна на рядкове поле мовчки послабила б її.
