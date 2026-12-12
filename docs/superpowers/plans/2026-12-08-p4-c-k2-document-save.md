# План К2 «Ядро `save` документа й каталог» (#576)

## 1. Заголовок

- Статус: чернетка на приймання архітекторкою `m6-architect`. Гілка
  `issue-576-k2-plan`; виконавця призначає архітекторка. Розвилки плану
  затверджено архітекторкою (08.12): Р-К2-1, Р-К2-4…Р-К2-6, Р-К2-9. На
  затвердження архітекторки при прийманні плану: Р-К2-2, Р-К2-3, Р-К2-7,
  Р-К2-8, Р-К2-10.
- Якорі — `main` f0ac1a00. К1 (#591) і К4 злито; незлитої роботи план не
  потребує. К3 іде після К2 і бере інтерфейси §5.
- Правила серії — бриф архітекторки m6-common (тека briefs основного
  checkout, поза git; читати першим). Строгість
  повна (ADR-0153): кожен DB-кейс червоніє від названої мутації; мутацію
  виконавець виконує руками на закоміченому дереві й називає в звіті задачі.
- Спільні ресурси: DB-рівень — лише `run-tests db --filter <файл>` (вільний
  стек пулу); не більше 4 DB-важких сесій на машині; чужих стеків не
  зупиняти, чужих об'єктів не чіпати. Об'єкти стека — run-tag-хелперами
  (`packages/simetra/test/db/connection.ts`, `runTag`, `testRoleName`,
  `testDatabaseName`), тест прибирає за собою.
- Лише CI: повні рівні `unit`, `db`, `db-supabase`, `e2e` (усі `ci: true` у
  `.agents/kit.profile.json`). Жодна задача не закінчується повним локальним
  прогоном. Профіль `supabase` заморожено (ADR-0117): нових
  `*.supabase.db.test.ts` немає, наявні мусять лишитися зеленими в CI.
- DB-фікстури, що не тестують нумерацію, — об'єкти з `autonumber: false`
  (правило серії).

## 2. Мета / Архітектура / Спека

**Мета.** Документ пишеться `runCommand` тим самим згенерованим SQL-ядром, що
й довідник: `create` з `id` клієнта, `update` з `expectedVersion` клієнта,
CAS за полями, повна заміна ТЧ, перевірка права й видимості `Ref` під RLS
користувача; позначка видалення проведеного документа відмовляє `posted`;
префікс номера з чернетки `beforeWrite` доходить до тригера нумерації К1.
Документ стоїть в `objects` каталогу рантайму й читається наявними формами
`runtime.read`.

**Архітектура.** Один перемикач — факт реєстру видів `commandWrites` на
`Document` (`packages/simetra/src/model/kinds/document.ts`). З нього вже
йдуть: гранти ролі команд (`commandColumns`,
`packages/simetra/src/compiler/access-units.ts`), контракт ядра
(`catalogCommandContracts`,
`packages/simetra/src/compiler/catalog-command/contracts.ts`), одиниці ядра
(`packages/simetra/src/compiler/catalog-command/units.ts`), резерв імен
(`derivedFunctionLabels`, `packages/simetra/src/compiler/contracts.ts`) і
запис каталогу (`buildRuntimeCatalog`,
`packages/simetra/src/compiler/runtime-catalog.ts`: об'єкт входить в
`objects`, коли для нього є контракт ядра). Гілок за назвою виду в цих
генераторах немає: `as Catalog` читають `attributes` і `tabularSections`, які
є й у схемі документа (`packages/simetra/src/model/schemas/document.ts`);
ієрархія, предвизначені, власники, публікація й `createRoot` вмикаються
фактами моделі, а не видом. T3 від виду не залежить: `targetOf` і `callOf`
(`packages/simetra/src/server/phase.ts`) читають `operations` запису
каталогу; `id` на `create` уже обов'язковий поза коренем скоупу
(`rootInput`). Мапінг помилок (`mapDatabaseError`,
`packages/simetra/src/server/errors.ts`) теж загальний; відмову
унікальності номера він знаходить за записом `constraints`, який К1 уже
дає з контракту нумерації (`constraints` у `runtime-catalog.ts`).

**Спека.** `docs/superpowers/specs/2026-12-05-p4-c-posting-design.md` §3
(рядок К2), §4; `docs/superpowers/specs/2026-12-05-p4-c-document-design.md`
§5.1, §5.9, §5.11 (рядки К2), §6;
`docs/superpowers/specs/2026-12-05-p4-c-numbering-design.md` §5.2, §5.3;
`docs/superpowers/specs/2026-10-26-p4-runtime-design.md` §6.2, §6.5–§6.7
(форма ядра, контекст фази, видимість `Ref`); ADR-0157, ADR-0119 (примітка в
Consequences); П4-B §4.1 (серверне читання), §8.1 (сигнал).

## 3. Глобальні обмеження

- Межа К2/К3 — за спекою (Р-К2-1): ядро `<doc>_lock`,
  `operations.update.lock`, версія в пакеті, ефективна версія, повторне
  відкриття, колонки `posted_at`/`posted_by_id`, тригер незмінності, `post`
  і `unpost` — К3, у К2 їх немає навіть заготовкою.
- Ядро `save` не пише `posted` (колонка переходу, вже виключена з ключів
  ядра через `rights.transitions`).
- Кожна гілка за видом читає реєстр видів (AGENTS.md); назву виду в
  генераторах не порівнювати.
- Генерований SQL перевіряють тести генератора й DB-тести, не застосування
  до живої бази агентом.
- Наявні тести лишаються зеленими; знімки компілятора, що змінюються від
  перемикача, оновлюються в тій самій задачі з поясненням у звіті.
- Без шимів сумісності (принцип 5): старий шлях видаляється в тій самій
  зміні.

## 4. Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-К2-1 | Межа К2/К3 за П4-C §3–§4: `lock`, версія в пакеті й реквізити «хто й коли провів» — К3 (затверджено архітекторкою 08.12; бриф помилявся). | немає |
| Р-К2-2 | `Document` отримує `commandWrites: true`, ключ шапки `keyColumn(false)` і рядків ТЧ `tabularRowColumns(false)`: вставка без `id` падає `NOT NULL`. Коментар «Серверний патерн: ключ призначає база» зникає. Факт `writePattern: "server"` поза тестом `kind-registry.test.ts` ніхто не читає — К2 його не чіпає (мертвий факт — у звіт архітекторці). Тип `CatalogCommandContract` не перейменовується. | немає (П2 §5 уже має «ключ документа без `DEFAULT`») |
| Р-К2-3 | Правило шапки кастомної дії на документі стає правилом виду з `commandWrites` (`immutableIds` у `packages/simetra/src/compiler/rights/checks.ts` → `outsideCommandUpdate`): незмінні — колонки поза колонками зміни ролі команд. Це наслідок факту, не нова гілка; фікстури з `customActions` документа, що пишуть таку колонку, виправляються. | немає (спека прав уже описує вид з `commandWrites`) |
| Р-К2-4 | У М6 жодного `<doc>_delete`: ядро `delete` вмикає лише `deletable` (`commandColumns`, резерв у `derivedFunctionLabels`) — «Призначення ролей» і членство із запрошеннями; код `deletable` не змінюється. Контракт прав документа (як і довідника) має дію `delete` (`recordActions`), але ядра для неї немає: видалення документа командою — як у довідника, лише позначка; спільний механізм видалення позначених — #657. `operations.delete` у записі документа немає; відмова `posted` — лише в `markDeletion` (затверджено архітекторкою 08.12). | Документ §5.1, §5.9 (рядок `posted`), §5.11 (кейс К2 «`markDeletion` і `delete` проведеного» → лише `markDeletion`; кейс К3 «`[reopen, delete]`» прибрати), П4-C §4 (рядок `<doc>_delete`) — прибрати `<doc>_delete` і `operations.delete` документа; рядок відомого обмеження «видалення документа командою — як у довідника: лише позначка; ядро `delete` — за `deletable`; спільний механізм видалення позначених — #657» (задача 0) |
| Р-К2-5 | Причину `posted` вводить К2: пара помилки ядра в `COMMAND_CORE_ERRORS` (`packages/simetra/src/model/runtime/core.ts`) і гілка `mapDatabaseError` → `command.invalid` `reason: "posted"` без `path`. Ядро `mark_deletion` після замка рядка й звірки версії відмовляє цією парою на рядку з `posted = true` до DML. К3 використовує ту саму пару в `post`, привілейованих функціях і тригері незмінності; решта причин §5.9 — К3 (затверджено 08.12). | П4-C §4, рядок «нові причини помилок»: «К3 (причина `posted` — К2)» (задача 0) |
| Р-К2-6 | `POSTING_LABELS.save` і поле `PostingContract.save` (`packages/simetra/src/compiler/contracts.ts`) видаляються: це залишок оболонки ADR-0017, SQL з нього ніхто не генерує (читає лише `explain.ts`), а ім'я `<doc>_save` тепер резервує ядро команд. `post`/`unpost` контракту лишаються для К3 (затверджено 08.12). | немає (ADR-0157 уже замінив оболонку) |
| Р-К2-7 | Факт реєстру видів `conditionalPublicRead: boolean` — обов'язковий у `KindDefinition` (без `?` і без значення за замовчуванням): `true` — `Catalog`, `false` — решта видів (Документ §5.1). `checkPublishedPublicRead`: `!commandWrites` → `rights.public-read-published-kind`; інакше `conditionalPublicRead === false` → `rights.public-read-published-immutable`; далі наявні гілки `-rights` і `-read`. Фільтр винятку ратчета полів у `packages/simetra/test/field-ratchet.test.ts` — `!commandWrites \|\| conditionalPublicRead === false`; коментар про М5d і ядро документа там прибирається. | немає |
| Р-К2-8 | Префікс номера (правила серії, К1 acceptance). `checkDraft` приймає ключ `numberPrefix` лише в чернетці `create`/`update` об'єкта з `numbering` у записі каталогу; на об'єкті без нумерації ключ — та сама структурна відмова, що й невідомий ключ чернетки (гучно). `checkNumberPrefix` (`packages/simetra/src/server/number-prefix.ts`): довжина префікса `>=` довжини номера — відмова (лишає місце хоч для однієї цифри; зараз `>`). Оператор контексту фази ставить обидва налаштування одним `SELECT` — `simetra.command` і `simetra.number_prefix` (`NUMBER_PREFIX_SETTING`, `packages/simetra/src/model/schemas/project.ts`), без префікса — порожній рядок; так у кожному операторі контексту (фаза запису, фаза кореня, перевірка ТЧ), тож префікс фази не протікає в наступну. Розбір контексту (три ключі) не змінюється. | Нумерація §5.3 (абзац «Префікс»; правила серії помилково кажуть §5.4): «довший за довжину номера» → «не коротший за довжину номера»; додати речення про гучну відмову `numberPrefix` на об'єкті без нумерації. Нумерація §5.2: рядок відомого обмеження #599 з брифу m6-common (задача 0) |
| Р-К2-9 | Проміжний стан К2→К3: тригера незмінності ще немає (`PostingContract.immutability` — лише контракт), `post` на дроті немає, тож `posted = true` ставить лише власник SQL; ядро `save` (`update`) такого рядка не відмовляє. Без тесту й без перевірки в `save`; рядок у PR (затверджено 08.12). | немає |
| Р-К2-10 | Оракул першого кейсу К2 — за П4 §6.6, як у DB-кейсах довідника (`packages/simetra/test/db/catalog-command.db.test.ts`, кейси `ref: …`): невидимий рядок — `command.forbidden` `no-right`; невидимий чи випадковий `Ref` — `command.invalid` з колонкою. | Документ §5.11, рядок К2 «`save` під RLS»: «невидимий рядок — `no-right`, невидимий `Ref` — `command.invalid` з колонкою (спека П4 §6.6)» (задача 0) |

Відкинуто з розвідки: виключити колонки переходів і з гранту `UPDATE` ролі
команд (`commandColumns`). Ядро `<doc>_post` К3 — `SECURITY INVOKER` під
`simetra_command` і потребує цього гранту; сторож переходів — тригер ефектів
(`rights/effects-units.ts`). Інваріант К2 — ключ `posted` у `p_item`
відхиляється (§6, І4).

## 5. Інтерфейси

| Дає К2 | Кому | Форма |
| --- | --- | --- |
| `<doc>_save(p_item jsonb, p_expected_version bigint, p_expected_values jsonb)`, `<doc>_mark_deletion(p_id uuid, p_expected_version bigint)`; `<doc>_delete` немає (Р-К2-4) | К3 (фази пакета) | форма ядра довідника, спека П4 §6.6 |
| запис документа в `objects` каталогу рантайму: `operations.create`, `operations.update`, `operations.markDeletion` (без `delete`, Р-К2-4), `constraints` (зокрема запис унікальності номера К1), `numbering`, `kernelHash`, `maxBytes` реквізитів шапки й ТЧ | К3 (додає `post`, `unpost`, `update.lock`), К6, К7, П4-B | `runtimeObjectSchema` (`packages/simetra/src/model/runtime/catalog.ts`) без змін форми |
| пара помилки `posted` у `COMMAND_CORE_ERRORS` і мапінг у `command.invalid` `reason: "posted"` | К3 | Р-К2-5 |
| факт `conditionalPublicRead`; код `rights.public-read-published-immutable` | К3, П4-B | Р-К2-7 |
| ключ `numberPrefix` чернетки прийнято; оператор контексту ставить `simetra.number_prefix` | застосунок, К3 (фази `post` теж ставлять порожній префікс тим самим оператором) | Р-К2-8 |

| Бере К2 | Від кого |
| --- | --- |
| `Draft.numberPrefix` (`packages/simetra/src/model/runtime/module.ts`), `checkNumberPrefix`, `NUMBER_PREFIX_SETTING`, `NUMBERING_ERRORS`, поле `numbering` запису каталогу, запис унікальності номера в `constraints`, тип колонки номера | К1 (злито) |

## 6. Інваріанти безпеки

Кожен — тест, що червоніє від названої мутації. Рівень: DB, коли судить
Postgres (RLS, гранти, `NOT NULL`, тригер); unit — для правил компілятора й T3.

| # | Інваріант | Тест | Мутація |
| --- | --- | --- | --- |
| І1 | `save` документа під RLS користувача: `update` невидимого рядка — `no-right`; новий чи змінений `Ref` (шапки й рядка ТЧ) на невидимий рядок свого тенанта чи випадковий id — `command.invalid` з колонкою; незмінений невидимий `Ref` проходить | DB | прибрати перевірку видимості `Ref` з ядра документа; судити видимість власником |
| І2 | CAS за полями: розбіжність поля — `command.conflict` `fields` з поточною версією, лише після права над станом «до»; без `expectedValues` — звірка версії | DB | звіряти версію замість полів; звіряти поля до перевірки права |
| І3 | повна заміна ТЧ: рядок, відсутній у масиві й названий у `deleteIds`, видалено; рядки ТЧ іншого документа свого тенанта, на який користувач має `update`, цілі (форма кейсу довідника «rows of another owner stay intact»: рядок чужого тенанта стереже RLS, а не фільтр, тож він мутації не ловить) | DB | видаляти рядки ТЧ без фільтра за власником-шапкою |
| І4 | ядро не пише `posted`: ключ `posted` у `p_item` (`create` і `update`) — `command.invalid` з ключем | DB | `update`: прибрати колонки переходів з `excluded` контракту ядра; `create`: прибрати фільтр переходів і з `commandColumns.insert`, і з `excluded` (тоді вставку з `posted = true` відмовляє тригер ефектів `command.forbidden`) |
| І5 | `markDeletion` проведеного (`posted = true`, поставлено власником SQL) — `command.invalid` `reason: "posted"`, рядок без змін | DB | прибрати перевірку `posted` з ядра `mark_deletion` |
| І6 | `create` документа без `id` через `runtime.run` — `command.invalid` з `keyName` (правило `rootInput`, T3); `<doc>_save` з `id` — рядок із цим id; прямий `INSERT` шапки чи рядка ТЧ без id власником — `NOT NULL` | DB (T3-половина — задача 8, бо харнес `test/db` кличе ядро сирим SQL повз T3) | генерувати id у T3 (`rootInput`); повернути `DEFAULT gen_random_uuid()` ключа шапки чи рядка ТЧ |
| І7 | префікс не протікає між фазами: пакет із двох `create` двох документів, хук першого повертає `numberPrefix`, другого — ні; номер другого без префікса | DB (designer, `runtime.run`) | ставити `simetra.number_prefix` лише коли префікс є |
| І8 | `numberPrefix` довжиною, рівною довжині номера, — `command.invalid` `number-prefix` до бази; `numberPrefix` на документі без нумерації — структурна відмова з ключем | unit T3 | `>` замість `>=`; у `checkDraft` приймати ключ `numberPrefix` незалежно від `numbering` запису каталогу |
| І9 | умовний `publicRead` на документі — `rights.public-read-published-immutable`; на регістрі накопичення — `rights.public-read-published-kind`; на довіднику — дозволено | unit T1 | прибрати гілку `conditionalPublicRead === false` |
| І10 | дубль номера документа через `runtime.run` — `command.constraint` `unique` з реквізитом номера (мапінг К1 діє для документа) | DB (designer) | прибрати запис унікальності номера з `constraints` запису каталогу |

## 7. Частини

Немає: блок — одна підсистема (ядро команд і його вхід у T3).

## 8. Задачі

Порядок тримає дерево зеленим після кожної задачі. Кожна задача — свій
коміт; цільові форми `run-tests` — у рядку «Доказ».

### Задача 1. Факт `conditionalPublicRead` (Р-К2-7)

- Файли / модулі: `model/kinds/standard.ts` (`KindDefinition`), кожен файл виду в `model/kinds/`, `compiler/rights/checks.ts` (`checkPublishedPublicRead`), `compiler/diagnostics.ts` і `compiler/messages.ts` (новий код `rights.public-read-published-immutable`), `test/field-ratchet.test.ts` (фільтр винятку `publicRead`), `compiler/__tests__/public-read-published.test.ts`, `model/__tests__/kind-registry.test.ts`
- Готово, коли: поле обов'язкове в типі (вид без нього не компілюється); значення — за Документ §5.1; гілка `-immutable` у `checkPublishedPublicRead` (до задачі 3 вона недосяжна для документа: `!commandWrites` іде першою); ратчет зелений
- Після: 0
- Доказ: `run-tests unit --filter public-read-published`; `run-tests unit --filter kind-registry`; `run-tests unit --filter field-ratchet`

### Задача 2. Прибрати `save` оболонки ADR-0017 (Р-К2-6)

- Файли / модулі: `compiler/contracts.ts` (`POSTING_LABELS`, `postingFunctions`, `PostingContract`), споживачі (`compiler/explain.ts`), їхні тести й знімки
- Готово, коли: `PostingContract` без `save`; резерв імен документа з проведенням не дає мітки `save` двічі
- Після: 0
- Доказ: `run-tests unit --changed`

### Задача 3. Перемикач документа (Р-К2-2, Р-К2-3)

- Файли / модулі: `model/kinds/document.ts` (`commandWrites: true`, `keyColumn(false)`, `tabularRowColumns(false)`); тести й знімки компілятора, що міняються (`compiler/__tests__/catalog-command-*.test.ts`, `runtime-catalog.test.ts`, `access-units`, `rights`); фікстури з `customActions` документа; DB-тести, що вставляють документ без id: `src/schema/__tests__/deploy.db.test.ts` (`app.sale`, `app.sale_goods`), `src/schema/__tests__/reference-domain.db.test.ts` (`app.service_accrual` і дві ТЧ), `test/db/register-totals.support.ts`, `test/db/register-totals.db.test.ts` (вставки `sale`) — виконавець повторює пошук вставок у таблиці документів і в багаторядкових формах; паперовий тест `src/schema/__tests__/paper-test.db.test.ts` з еталоном `examples/reference/accepted/service-accrual.sql` (`DEFAULT gen_random_uuid()` ключа шапки й двох ТЧ) і `examples/reference/accepted/expected-diff.json` — різниця «прийнята → скомпільована» тепер знімає `DEFAULT` ключа; виконавець вирішує за змістом тесту (еталон — прийнята таблиця споживача, тож очікувано — нова зміна в `expected-diff.json`) і пише вибір у звіт
- Готово, коли: unit-тести генератора доводять для документа з ТЧ і `Ref`: одиниці `<doc>_save` і `<doc>_mark_deletion`, ключі `p_item` без `posted`, перевірки видимості `Ref` шапки й ТЧ, гранти ролі команд; `<doc>_delete` немає (Р-К2-4); запис каталогу документа має `operations` `create`/`update`/`markDeletion`, `constraints` із записом унікальності номера, `numbering`, `signal`, `maxBytes` реквізитів; DDL ключа шапки й ТЧ без `DEFAULT`; І9 зелений і червоніє від мутації (наявний кейс `-kind` у `public-read-published.test.ts` на документі переходить на регістр накопичення); `pnpm metadata:check` зелений; перелічені DB-файли зелені
- Після: 1, 2
- Доказ: `run-tests unit --changed`; `run-tests unit --filter public-read-published`; `run-tests db --filter src/schema/__tests__/deploy.db.test.ts`; `run-tests db --filter src/schema/__tests__/reference-domain.db.test.ts`; `run-tests db --filter test/db/register-totals.db.test.ts`; `run-tests db --filter src/schema/__tests__/paper-test.db.test.ts`; DB-тести, що компілюють документ: `run-tests db --filter test/db/container-chain.db.test.ts`, `run-tests db --filter test/db/numbering.db.test.ts`, `run-tests db --filter test/db/function-declarations.db.test.ts`, `run-tests db --filter numbering-steps.db.test.ts`, `run-tests db --filter apply-lifecycle.db.test.ts`, `run-tests db --filter fix-default-privileges.db.test.ts`, `run-tests db --filter round-trip.db.test.ts`

### Задача 4. Відмова `posted` у `mark_deletion` (Р-К2-5)

- Файли / модулі: `model/runtime/core.ts` (пара помилки), `compiler/catalog-command/units.ts` (гілка, коли таблиця має колонку переходу дії `post` — факт з `rights.transitions`, не вид), `server/errors.ts`, unit-тести генератора й мапінгу
- Готово, коли: ядро `mark_deletion` документа рендерить перевірку після замка й версії до DML; ядро довідника не змінилося (знімок); мапінг дає `command.invalid` `reason: "posted"` без `path`; чужий `MESSAGE` під тим самим `errcode` лишається `command.internal`
- Після: 3
- Доказ: `run-tests unit --filter catalog-command-mark`; `run-tests unit --filter src/server/__tests__/errors.test.ts`

### Задача 5. Префікс у T3 (Р-К2-8)

- Файли / модулі: `server/phase.ts` (`checkDraft`, `CONTEXT_TEXT`, `contextOf` і кожен його виклик), `server/number-prefix.ts`, `model/runtime/module.ts` (JSDoc `numberPrefix` — без «not accepted until the document block»), unit-тести сервера (`src/server/__tests__/`)
- Готово, коли: І8 зелений і червоніє від своїх мутацій; unit доводить, що кожен оператор контексту ставить обидва налаштування одним оператором і порожній префікс без ключа; хук, що повертає префікс, на довіднику з нумерацією теж працює (правило не залежить від виду)
- Після: 3
- Доказ: `run-tests unit --filter src/server/__tests__/number-prefix.test.ts`; `run-tests unit --filter src/server/__tests__/phase.test.ts`; `run-tests unit --changed`

### Задача 6. Зняти виняток ратчета `Document.*.maxBytes` (#143)

- Файли / модулі: `test/field-ratchet.test.ts` (рядки винятку й коментар)
- Готово, коли: винятку немає; ратчет зелений, бо каталог читає `maxBytes` реквізитів документа й ТЧ
- Після: 3
- Доказ: `run-tests unit --filter field-ratchet`

### Задача 7. DB-кейси ядра документа

- Файли / модулі: новий файл `document-command.db.test.ts` у `packages/simetra/test/db/` поруч із `catalog-command.db.test.ts` (той самий будівник фікстур `compiler/__tests__/fixtures/rights.ts`, сіди `test/db/rights-seed.ts`); документ з ТЧ, одноцільовим `Ref` шапки й ТЧ, `autonumber: false`
- Готово, коли: І1–І5 і DB-половина І6 зелені; кожен червоніє від своєї мутації (виконавець прогоняє мутації й називає їх у звіті)
- Після: 4
- Доказ: `run-tests db --filter test/db/document-command.db.test.ts`

### Задача 8. Документ через рантайм

- Файли / модулі: новий файл `document-runtime.db.test.ts` у `packages/designer/src/__tests__/` поруч із `numbering-runtime.db.test.ts` (`createCommandRuntime`, `withModelTarget`, `sessionOf`)
- Готово, коли: `runtime.run` створює й змінює документ з ТЧ, `runtime.read` читає картку, список і ТЧ власника; хук `beforeWrite` з `numberPrefix` дає номер із префіксом; T3-половина І6, І7 і І10 зелені й червоніють від мутацій
- Після: 5
- Доказ: `run-tests db --filter document-runtime.db.test.ts`

### Задача 9. Закриття

- Файли / модулі: PR body: рядки Р-К2-4 (без `<doc>_delete`, #657) і Р-К2-9 (проміжний стан); `writePattern` — у звіт
- Готово, коли: `doc anchors` і `doc lint` зелені; `orient --plan` без розбіжностей
- Після: 1–8
- Доказ: `run-tests unit --changed`


## 9. Задача 0

### Задача 0. Якорі й правки спеки

- `orient --plan docs/superpowers/plans/2026-12-08-p4-c-k2-document-save.md`
  і `doc anchors` на цьому плані; розбіжність якоря з кодом — у звіт
  архітекторці до початку задачі 1.
- Правки спеки в тій самій гілці (окремий коміт `docs(spec)`):
  - Документ §5.1, §5.9, §5.11 (кейси К2 про `delete` і К3 `[reopen,
    delete]`), П4-C §4 — без `<doc>_delete` і `operations.delete`
    документа; рядок відомого обмеження з #657 (Р-К2-4);
  - Документ §5.11, рядок К2 «`save` під RLS» — оракул (Р-К2-10);
  - П4-C §4, рядок «нові причини помилок» — `posted` у К2 (Р-К2-5);
  - Нумерація §5.3 — «не коротший» і гучна відмова без нумерації (Р-К2-8);
  - Нумерація §5.2 — рядок відомого обмеження #599 (бриф m6-common).
- Після правок — `doc anchors` і `doc lint`.

## 10. Задачі власника

Немає.

## 11. Підсумок аудиту

Раунд 1 — дві лінзи паралельно: «план проти спеки й коду» (Sonnet, з
лінзою ідентифікаторів рішень) і «безпека й старе покоління» (Opus, з
питаннями гейта про діагностику й фільтр ратчета). Знайдено: major «план
проти спеки» — паперовий тест з еталоном прийнятої таблиці
(`DEFAULT` ключа) не був у задачі 3, виправлено; major безпеки — оракул І3
на рядку чужого тенанта не червонів від мутації фільтра (його стереже RLS),
виправлено на форму кейсу довідника. Minor, виправлені в плані: правки спеки
Р-К2-4 у §5.11 і П4-C §4 (після — Р-К2-4 переглянуто архітекторкою: без `<doc>_delete`, правки ширші); І9 перенесено в задачу 3 (гілка недосяжна до
перемикача); T3-половина І6 — у задачу 8 (харнес `test/db` іде повз T3);
мутація `create` в І4; мутація І8 — у `checkDraft`. Відкинуто: нічого. Раунд
2 (тригер — major безпеки) — один Opus на різницю правок: 0 знахідок. Codex
не запускався: друга major безпеки в зоні не з'явилась. Підсумок: 0 blocker,
0 відкритих major безпеки.
