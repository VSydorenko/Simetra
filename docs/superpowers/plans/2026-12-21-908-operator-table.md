# План #908: одна таблиця «оператор × тип» і обчислювач умов у T0

**Статус:** чернетка; приймає `client-data-architect`. Незлитої роботи план не потребує.
**Спільні ресурси:** рівень `db` — лише `run-tests db` (вільний стек пулу); чужий стек не спиняти. Повні рівні — лише CI.
**Заборони:** `packages/simetra/src/compiler/**`, `packages/simetra/src/ui/**` і конфіг лінту не змінювати (UI-2, UI-12). Злиття в `main` — лише chief-architect.

## Мета, архітектура, спека

Правило «чи порівнюється тип і чи має порядок» — одна таблиця T0, обчислювач умов — чиста функція T0. Випадки без вимоги зникають, решта коду переходить на стандарт; файлу `packages/simetra/src/data/store/filter.ts` після блоку немає. Спека — [таблиця операторів](../specs/2026-12-21-filter-operator-table-design.md) §3–§6, [ADR-0183](../../adr/0183-one-string-order-of-database.md).

## Глобальні обмеження

- Без реекспорту T0 з T4: споживачі імпортують `simetra/model`.
- Тест, що стверджував знятий випадок (спека §5.2), переписується на нове правило. Зміна будь-якого іншого очікування — розвилка до архітекторки.
- `core-model.ts` ≤ 6240 рядків, `journal-model.ts` — не більше, ніж у `main` (#818).
- `packages/simetra/src/model/runtime/read.ts` не змінювати: далі його бере К6b.
- #905, #907, #589 і `BigInt`-рядки у знімку SSR — не тут.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-908-1 | Файли T0 — `filter-operators.ts` (таблиця, `reason`) і `filter-evaluator.ts` (обчислювач, `compareRows`, `nullableOf`) у `packages/simetra/src/model/runtime/`. `nullsFirstOf` — у `keyset.ts`: це правило порядку, і один із трьох споживачів уже там | немає |
| Р-908-2 | Фікстура `filter-fixture.ts` переходить у `packages/simetra/src/model/runtime/__tests__/`: T0 не імпортує вгору. Її відмови на невідоме мають форму T3, і DB-тест звіряє їх без пропуску | немає |
| Р-908-3 | Тест форми — за контрактом guard-тесту скіла `writing-tests`: символи через type checker, дозволений перелік. Словник — `LOGICAL_TYPES` і `Raw`, узятий з коду; платформні поля поза ним, це записана межа гарантії. Рахуються рядкові літерали й ключі об'єктів. Позитивний контроль — на кожен пакет: файлів > 0, а `simetra/model` з файлу `designer` веде до символів T0. Очікуваний перелік: `read-filter.ts` — `Integer` (номер рядка), `mapping.ts` — `BigInt`, `list-host.ts` — `Ref`, `filter-evaluator.ts` — типи свого порівняння; власник таблиці поза переліком | §5.5 |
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
| І3 | База й JS судять однаково | `packages/simetra/test/db/filter-equivalence.db.test.ts`, повний перебір «реквізит × оператор» | обчислювач дозволяє `lt` для пари; окремо — T3 дозволяє його |
| І4 | `full` і база дають один порядок; сторінки з `Key` останнім — без втрат і повторів | той самий файл, з рядковими реквізитами й нічиєю | порівняння байтів прибрано; `Key` у групі «рівність» |
| І5 | Друга таблиця не з'являється | новий тест форми | у `read-filter.ts` — порівняння з `Json`; окремо — `Record` з ключем `Json` |
| І6 | Невідоме ім'я в запиті T4 — `command.invalid` з точним шляхом, без мережі | `packages/simetra/src/model/runtime/__tests__/mapping.test.ts`, `packages/simetra/src/model/runtime/__tests__/mapping-register.test.ts`, `packages/simetra/src/data/store/__tests__/source.test.ts`, `packages/simetra/src/data/react/__tests__/hooks.test.ts` | шлях утрачає індекс вузла |
| І7 | Сигнал позначає лише вигляд, чий фільтр рядок проходить, — `full` і `window` | юніт-тест сигналу в `packages/simetra/src/data/store/__tests__/` | для `window` умову не судять |
| І8 | `bigint` в операнді = його цілий текст; знімок SSR вигляду з ним — JSON | `hooks.test.ts`, `packages/simetra/src/data/store/__tests__/views.test.ts`, `packages/simetra/src/data/store/__tests__/ssr.test.ts` | нормалізацію прибрано |

## Задачі

### Задача 0. Якорі

`orient --plan` цього плану, `doc anchors`, `doc adr-free` (номер 0183). Готово: якорі збігаються з кодом.

### Задача 1. Таблиця T0 і T3 на ній

Таблиця, `OPERATOR_REASONS`, тип колонки `FilterColumn` — `FilterFieldType`; `allows`, `sortable`, `FilterColumn.lazy` і його скидання в T3 прибрано. Тести T3, що сортували за `Ref`, переписано, зокрема `packages/simetra/src/server/__tests__/read-register.test.ts`.
Готово: І1, І2 зелені, мутації червоні. Команда: `run-tests unit --changed`.

### Задача 2. Обчислювач у T0, T4 без `filter.ts` (після 1)

Перенос за спекою §5.3; рівність `Ref` — за логічним значенням; один колатор, `userCollator` немає; `nullsFirstOf` у трьох місцях. T4 бере `simetra/model`; `checkFilterBudget` стає викликом `filterWithinLimits` у `forms.ts`. Код невідомого ще живий у `source.ts` і `use-rows.ts`. Тести обчислювача й фікстура — у T0.
Готово: `packages/simetra/src/data/store/filter.ts` видалено; кожна назва тесту, що зникла, відповідає рядку спеки §5.2; typecheck і lint пакета зелені. Команда: `run-tests unit --changed`.

### Задача 3. Одна відмова й `bigint` (після 2)

`readQueryToWire` — `invalid` зі шляхом на кожне невідоме ім'я; `readQueryFromWire` й операції без змін. `data.unsupported-predicate` зникає з `packages/simetra/src/data/errors.ts`, `source.ts`, `use-rows.ts` і тестів переліку кодів. `bigint` нормалізується на вході вигляду.
Готово: І6, І8 зелені, мутації червоні; `git grep unsupported-predicate -- packages` порожній. Команда: `run-tests unit --changed`.

### Задача 4. Сигнал через утриманий вигляд (після 2)

Р-908-4: `packages/simetra/src/data/store/receiver.ts`, `packages/simetra/src/data/store/writer.ts`, `ActiveView`. Повторного пошуку за `spec` на шляху сигналу немає.
Готово: І7 зелений, мутація червона; модельні тести T4 зелені без зміни суддів. Команда: `run-tests unit --changed`.

### Задача 5. Тест рівності й тест форми (після 3)

DB-тест: повний перебір — цикл, а не випадкова вибірка; порядок з рядками; keyset з `Key` останнім. Тест форми — новий файл у `packages/simetra/test/` (Р-908-3). DB-тести, що сортували за `Ref`: `packages/simetra/test/db/list-order-plan.db.test.ts`, `packages/designer/src/__tests__/register-read.db.test.ts`; решту знаходить `git grep` за `orderBy`.
Готово: І3, І4, І5 зелені, мутації червоні. Команди: `run-tests db --filter <файл>` на кожен змінений DB-файл, `run-tests unit --changed`.

### Задача 6. Документи, скіли, приклад (після 5)

Перелік — спека §5.6, крім спеки інтерфейсу: її змінює UI-2. Тексти заборон у `packages/simetra/src/model/schemas/attribute.ts` — теж тут, разом з їхніми знімками.
Готово: `doc anchors`, `doc lint`, `pnpm metadata:check` чисті; `run-tests unit --changed` зелений.

Перед фінальним рев'ю — `git merge origin/main`. Після злиття — рядок сесіям `ui2-plan` і `VISUAL-architect`.

## Задачі власника

Немає.
