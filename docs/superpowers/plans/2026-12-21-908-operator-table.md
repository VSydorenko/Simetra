# План #908: одна таблиця «оператор × тип» і обчислювач умов у T0

**Статус:** чернетка; приймає `client-data-architect`. Незлитої роботи план не потребує.
**Спільні ресурси:** рівень `db` — лише `run-tests db` (бере вільний стек пулу); чужий стек не спиняти. Повні рівні — лише CI.
**Заборони:** `packages/simetra/src/compiler/**`, `packages/simetra/src/ui/**` і конфіг лінту не змінювати (UI-2, UI-12).

## Мета, архітектура, спека

Дозвіл оператора за типом — одна таблиця T0, обчислювач умов — чиста функція T0; T3 і T4 беруть їх із `simetra/model`. Поведінка не змінюється. Спека — [таблиця операторів](../specs/2026-12-21-filter-operator-table-design.md) §3–§5.

## Глобальні обмеження

- Без реекспорту T0 з `packages/simetra/src/data/store/filter.ts`: споживачі імпортують `simetra/model`.
- Коди, шляхи й порядок відмов сталі. Наявні очікування тестів не змінюються, крім Р-908-3.
- `packages/simetra/src/data/store/__tests__/core-model.ts`: рядків не додавати (#818; межа — 6242, зайві рядки прибирає інший PR).
- `packages/simetra/src/model/runtime/read.ts` не змінювати: після злиття його бере К6b.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-908-1 | Два нові файли T0: `filter-operators.ts` (таблиця) і `filter-evaluator.ts` (обчислювач і `compareRows`) у `packages/simetra/src/model/runtime/`; обидва експортує `index.ts` теки | немає |
| Р-908-2 | Вхід T4 — `compileViewFilter`; `forms.ts` і `evaluateFilter` беруть лише його | §5.2, внесено |
| Р-908-3 | Фікстура `filter-fixture.ts` переходить у `packages/simetra/src/model/runtime/__tests__/`, бо T0 не імпортує вгору. Її три відмови на невідоме (поле, оператор, вузол) мають форму T3 `command.invalid` зі шляхом; DB-тест звіряє їх без пропуску. Ті самі три випадки з `data.unsupported-predicate` лишаються в тесті T4 | немає |
| Р-908-4 | Тест форми йде за контрактом guard-тесту скіла `writing-tests`: символи через type checker, дозволений перелік. Словник — `LOGICAL_TYPES` і `Raw`, узятий з коду; платформні поля (`Key`, `Version`, `Parent`, `LineNumber`) поза ним, це записана межа гарантії. Рахуються рядкові літерали й імена властивостей об'єкта: друга таблиця може бути `Record`. Позитивний контроль — на кожен пакет: файлів > 0, а `simetra/model` з файлу `designer` веде до символів T0. Після переносу перелік: `read-filter.ts` — `Integer` (номер рядка); `mapping.ts` — `BigInt`; `list-host.ts` — `Ref`; `filter-evaluator.ts` — типи `kindOf` і `canonical` | §5.4, внесено |

## Інтерфейси

Дає (`simetra/model`): `filterOperatorAllowed`, `fieldOrderable`, `FilterFieldType` — T3, UI-2, #589, К6b; `compileFilter`, `fieldInfoOf`, `filterCollator`, `FieldInfo`, `FieldDescriptor` — T4, UI-3; `compareRows` — T4. Бере: `filterSchema`, `encodeItemValue`, `encodePair` — без змін.

## Механізми блоку

| Концепт | Наявний механізм | Запит `orient` | Новий |
| --- | --- | --- | --- |
| Дозвіл оператора за типом | дві копії `allows` і дві `sortable`: `packages/simetra/src/server/read-filter.ts`, `packages/simetra/src/server/read.ts`, `packages/simetra/src/data/store/filter.ts` | `orient allows`, `orient sortable` | новий власник → задача 1; копії прибрано в задачах 1 і 2 |
| Обчислювач умови | `packages/simetra/src/data/store/filter.ts` (`compileFilter`) | `orient compileFilter` | ні, переноситься в задачі 2 |

## Інваріанти

Нового доступу до даних блок не дає. Перевірка T3 до SQL — бар'єр, що мусить лишитися.

| # | Інваріант | Тест | Мутація → червоний |
| --- | --- | --- | --- |
| І1 | T3 відмовляє на оператор не для типу до SQL | `packages/simetra/src/server/__tests__/read-filter.test.ts` | прибрано виклик таблиці в `condition` |
| І2 | Клітинки таблиці = спека §5.1 | новий юніт-тест таблиці, буквальні очікування для кожного `FilterFieldType`, пари, масиву | `Bytes` отримує `lt`; `RichText` отримує `eq` |
| І3 | База й JS судять однаково | `packages/simetra/test/db/filter-equivalence.db.test.ts`, повний перебір «реквізит × оператор» | обчислювач дозволяє `lt` для пари; окремо — T3 дозволяє його |
| І4 | Друга таблиця не з'являється | тест форми | у `read-filter.ts` повернено порівняння з `Json`; окремо — там же `Record` з ключем `Json` |
| І5 | Межа фільтра — до `checkKnown`, невідоме — до T0 | `packages/simetra/src/data/store/__tests__/filter.test.ts` | дві перевірки переставлено (новий випадок: понад межу глибини з невідомим полем); `checkKnown` прибрано |
| І6 | Сортування T3 і T4 читає таблицю | наявні випадки `orderBy` тестів T3 і `compareRows` | `fieldOrderable` завжди `true` |

## Задачі

### Задача 0. Якорі

`orient --plan` цього плану, `doc anchors`. Поправки спеки від рішень уже внесено. Готово: якорі збігаються з кодом.

### Задача 1. Таблиця T0 і T3 на ній

Файли: `filter-operators.ts` з тестом, `index.ts` теки, `packages/simetra/src/server/read-filter.ts`, `packages/simetra/src/server/read.ts`. Тип колонки `FilterColumn` — `FilterFieldType`. `allows` і `sortable` T3 прибрано.
Готово: І1, І2 зелені, їхні мутації червоні; І6 для T3. Команди: `run-tests unit --filter read-filter`, `run-tests unit --changed`.

### Задача 2. Обчислювач у T0, оболонка в T4 (після 1)

Перенос за таблицею спеки §5.2. У T4 лишаються `compileViewFilter`, `evaluateFilter`, `checkKnown`, `checkFilterBudget`, `nullableOf`. Мемоїзації `infos` немає: `receiver.ts` бере `ObjectState.info`. `kindOf` не називає `Json`, `RichText`, `Raw`. Споживачі — `git grep -l "store/filter\|\./filter"` у `packages/simetra` (тести, `testing/fake-source.ts`, `perf.test.ts` і DB-тести теж). Тести обчислювача й `compareRows` переходять до T0 разом із фікстурою.
Готово: набір назв тестів до й після переносу збігається, різниця — лише нові; І5, І6 зелені, мутації червоні; typecheck і lint пакета зелені; `core-model.ts` не виріс. Команда: `run-tests unit --changed`.

### Задача 3. Тест рівності й тест форми (після 2)

DB-тест бере `compileFilter` з `simetra/model`, перебирає кожен реквізит фікстури з кожним оператором і звіряє відмови на невідоме (Р-908-3). Перебір — цикл, а не випадкова вибірка: інакше мутація однієї клітинки може вижити. Тест форми — `packages/simetra/test/filter-operator-table.test.ts` (Р-908-4).
Готово: І3, І4 зелені, мутації червоні. Команди: `run-tests db --filter filter-equivalence`, `run-tests unit --filter filter-operator-table`; інші DB-тести, де змінився імпорт, — `run-tests db --filter <файл>`.

### Задача 4. Документи (після 3)

`docs/architecture/data-read.md` «Запит читання» — правило операторів за типом і власник; `docs/architecture/client-data.md` «Предикати» — обчислювач у T0, вхід T4. Спеку інтерфейсу змінює UI-2, не цей блок.
Готово: `doc anchors` і `doc lint` чисті.

Перед фінальним рев'ю — `git merge origin/main`. На PR диф T3 рев'юїть chief-architect через архітекторку. Після злиття — рядок сесіям `ui2-plan` і `VISUAL-architect`.

## Задачі власника

Немає.
