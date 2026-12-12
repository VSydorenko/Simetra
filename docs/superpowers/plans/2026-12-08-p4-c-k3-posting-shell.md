# План К3 «Оболонка проведення» (#577)

## 1. Заголовок

- Статус: чернетка на приймання архітекторкою `m6-architect`. Гілка
  `issue-577-k3-plan`; виконавця призначає архітекторка. Розвилки «мапінг
  для `ctx.balances`» (Р-К3-6) і «версія в пакеті» (Р-К3-9, варіант Б)
  вирішила архітекторка 08.12. На затвердження при прийманні: Р-К3-2, -3, -4,
  -7, -8, -10, -12, -16 і дві частини Р-К3-6, яких немає в рішенні
  архітекторки (посилання документа на `balance_check` — нове поле запису
  документа; розширення `kernelHash`).
- Якорі — `main` 6abe343e. К1 (#591), К2 (#659), К4 (#588), К5a (#660) і
  запис долі #661 (#664) злито: позначок «після X» план не має. Бриф ще
  називав К5a й #661 незлитими — застаріло.
- Правила серії — бриф m6-common (тека briefs основного checkout, поза git;
  читати першим). Строгість повна (ADR-0153): кожен DB-кейс червоніє від
  названої мутації; мутацію виконавець робить руками на закоміченому дереві й
  називає в звіті задачі.
- Спільні ресурси: DB-рівень — лише `run-tests db --filter <файл>` (вільний
  стек пулу); не більше 4 DB-важких сесій на машині; чужих стеків не
  зупиняти, чужих об'єктів не чіпати. Об'єкти стека — run-tag-хелперами
  (`packages/simetra/test/db/connection.ts`); тест прибирає за собою.
- Лише CI: повні рівні `unit`, `db`, `db-supabase`, `e2e` (`ci: true` у
  `.agents/kit.profile.json`). Жодна задача не закінчується повним локальним
  прогоном. Профіль `supabase` заморожено (ADR-0117): нових
  `*.supabase.db.test.ts` немає.
- DB-фікстури, що не тестують нумерацію, — об'єкти з `autonumber: false`.
- Сусідні зони не редагувати: T4 `src/data/**`, `src/ui/card` — m4-sk-architect;
  designer `src/tools` — tooling-architect (Р-К3-17).

## 2. Мета / Архітектура / Спека

**Мета.** Документ проводиться й скасовується через `runCommand`: пакети
`[post]`, `[unpost]`, `[create, post]`, `[update, post]` і `[unpost,
markDeletion]`. Рухи пише привілейований шлях, обмежений документом. Події
`posting` і `undoPosting` читають залишки зачеплених ключів під замками й
відмовляють `ctx.reject` зі `shortage`. Інваріант «рухи ⇒ проведена шапка» і
незмінність проведеного тримає база для будь-якого автора запису.

**Архітектура.** Три шари на наявних механізмах. Схема (T0 реєстр видів, T1
стадія 3 `addRegisterKeys`, `packages/simetra/src/compiler/stages/model.ts`):
`UNIQUE (id, posted)`, колонки FK реєстратора, `postedAt`/`postedBy`, ефекти
`postAction` (`packages/simetra/src/model/kinds/actions.ts`), сім'я `posted` у
`platformTriggers` (`packages/simetra/src/compiler/platform-triggers.ts`).
Ядра — генератор `catalogCommand` на `coreParts`
(`packages/simetra/src/compiler/catalog-command/units.ts`); привілейовані
функції — новий генератор `posting` у формі `definerTrigger`
(`packages/simetra/src/compiler/rights/definer.ts`), як `buildHierarchyUnits`;
слот — будівник К4 (`upsert`, `transitionRows`,
`packages/simetra/src/compiler/totals-units.ts`). Рантайм — `operationSchema`
(`packages/simetra/src/model/runtime/operation.ts`), `runPhase`
(`packages/simetra/src/server/phase.ts`), `ObjectModule`
(`packages/simetra/src/model/runtime/module.ts`), `callHook`
(`packages/simetra/src/server/hook-context.ts`), `mapDatabaseError`
(`packages/simetra/src/server/errors.ts`).

**Спека.** `docs/superpowers/specs/2026-12-05-p4-c-posting-design.md` §3
(рядок К3), §4; `docs/superpowers/specs/2026-12-05-p4-c-document-design.md`
§5.2–§5.9, §5.11 (рядки К3), §6; `docs/superpowers/specs/2026-12-05-p4-c-registers-design.md`
§5.1 (тригер підсумків, зачеплені ключі, порядок), §5.2 (`<reg>_balance`),
§5.3 (запис регістра — частина К3); ADR-0154, ADR-0155, ADR-0157; спека П4
§6.4–§6.10; спека прав §5.3.

## 3. Глобальні обмеження

- Ізоляція — лише `READ COMMITTED` (`BEGIN` у
  `packages/simetra/src/server/transaction.ts`); `SERIALIZABLE` відхилено
  (ADR-0154, примітка в задачі 0).
- Одна точка запису — `runCommand`. Жодного другого шляху з T3 у базу.
- Кожна гілка за видом читає реєстр видів чи факти контракту; назву виду в
  генераторах не порівнювати (AGENTS.md).
- Без шару сумісності (принцип 5): залишки оболонки ADR-0017 у
  `PostingContract` (`post`, `unpost`, `immutability` з міткою `immutable`,
  `packages/simetra/src/compiler/contracts.ts`) замінюються формою К3 в тій
  самій зміні; `ctx.reject(code, path)` замінюється формою спеки.
- Генерований SQL перевіряють тести генератора й DB-тести, не застосування
  до живої бази агентом.
- Наявні тести лишаються зеленими; знімки компілятора, що змінюються від
  нових колонок і функцій, оновлюються в задачі, що їх змінила, з поясненням.

## 4. Рішення

| # | Рішення | Правка спеки |
| --- | --- | --- |
| Р-К3-1 | **Три частини послідовно: А → Б → В** (§7). Кожна лишає `main` зеленим; зливаються окремими PR з `Refs #577`. | немає |
| Р-К3-2 | **Слот попередніх замків — у `<doc>_post_movements`, після замка шапки й до видалення рухів.** Загальна черговість замків ключів: регістри за іменем таблиці рухів; у кожному — `<reg>_turnovers_month` за `(ключ, місяць)`, потім `<reg>_totals` за ключем, відсортовано. Слот бере її для множини «ключі рухів `p_id`» ∪ «ключі нових рядків» upsert-ом з нульовою дельтою, який рендерить той самий будівник К4, що й кроки 2–3 тригера (той самий вираз місяця, арбітр, `ORDER BY`); нової SQL-функції й другого автора підсумків немає, нульові рядки прибирає крок 4 тригера. Оборотний регістр — лише `turnovers_month`; підпорядкований регістр відомостей — нічого. `unpost` слоту не має: один `DELETE` на регістр у тому самому порядку. Черговість повна для шляхів `runCommand`; прямий запис рухів власником бере `FOR KEY SHARE` шапки лише на `COMMIT` (FK відкладений), тож проти `post`/`unpost` того самого документа на спільному ключі можливий `40P01` — відоме обмеження, без пошкодження. Префікси М10 (#652) стануть перед повними ключами в тому самому слоті. | Документ §5.4, §5.6; Регістри §5.1 «Порядок» |
| Р-К3-3 | **Запит рухів виконується один раз на `post`**: його рядки — змінна plpgsql, масив типу рядка таблиці рухів, уже приведений до типів колонок (з typmod) і з колонками оболонки; слот і `INSERT` (явний перелік колонок без генерованих) читають її; тимчасової таблиці немає. Без приведення два сирі значення `numeric(p,s)` дали б один ключ арбітра (`21000`); друге виконання під `READ COMMITTED` — ключ поза замкненими. Одне виконання достатнє, бо запит не читає регістрів (Р-К3-4): інакше множина ключів залежала б від незамкнених залишків. | Документ §5.4 |
| Р-К3-4 | **Помилка компілятора `posting.movements-reads-register`** у `checkMovementQueries` (`packages/simetra/src/compiler/stages/links.ts`): запит читає таблицю рухів, `_totals` чи `_turnovers_month` регістра накопичення або кличе функцію віртуальної таблиці чи іншу згенеровану функцію регістра. Замикання — по `queryTree` (`unitRelations`, `unitCalls`, `packages/simetra/src/compiler/sql/dependencies.ts`) і транзитивно через подання й SQL-функції моделі; функції поза моделлю й динамічний SQL — відоме обмеження. Знімається в М10 (#652). | Документ §5.4 «Межі шляху»; П2 §7; промоція §10 |
| Р-К3-5 | **Сім'я тригерів `posted` — одна:** правило стану (`AFTER … FOR EACH ROW`, `SECURITY DEFINER`, `search_path = ''`) на шапці й таблицях ТЧ документа і `BEFORE TRUNCATE` на шапці, ТЧ і кожній таблиці рухів з колонками реєстратора (регістр накопичення й підпорядкований регістр відомостей). Форма `TRUNCATE` — як `addTruncate` (`packages/simetra/src/compiler/rights/guard-units.ts`). Генератор — новий `posting`. Список «колонки механіки й копії носіїв», які можуть змінитися на проведеному рядку, обчислює компілятор з реєстру видів і контракту носіїв (`packages/simetra/src/compiler/copy-columns.ts`), не перелічує вручну; до колонок механіки належать і ті, що платформні `BEFORE`-тригери пишуть на будь-якому `UPDATE` (`updated_at`, `updated_by_id` при `trackAuthor`). | немає (Документ §5.7) |
| Р-К3-6 | **Запис регістра в серверному каталозі рантайму — частина К3** (рішення архітекторки 08.12, варіант Б). Розділ `registers` каталогу рантайму отримує запис регістра лише з полями, які споживає К3: id, `kind`, логічне ім'я, функція `balance`, колонки результату — описи реквізитів каталогу (логічне ім'я, колонка, тип моделі, перерахування, ціль посилання; рядок декодує спільний `decodeValues`) — і `key` = `VirtualTableContract.key`. Запис є лише за фактами контракту «є `balance` + є `keyCode`», не за видом регістра. Запис документа (поля `registerMovements` у ньому сьогодні немає — нове поле, на підтвердження) посилається на регістри: на кожен регістр — id і функція `<doc>_<reg>_balance_check`, коли запис регістра є; це входить у `kernelHash` документа. К5b додає свої поля до того самого запису адитивно. Клієнтський каталог К3 не змінює. | П4-C §4; Документ §5.5; Регістри §5.3 (запис регістра: частина К3, частина К5b) |
| Р-К3-7 | **Читання для контролю** `<doc>_<reg>_balance_check(p_id, p_moment, p_at)`: `document` → `<reg>_balance(<date шапки>, <мітка>, p_id, true)`; `current` → `p_at` = `NULL`; `date` → `(p_at, NULL, NULL)`. Звуження — разом: носій = носій документа (за `p_id`; для кореня свого виду — його `id`) і `<keyCode>(b.<key…>) = ANY(<коди>)` з `simetra.touched_keys` за `<registerId>:<мітка>:<p_id>`. Поза `READ COMMITTED` — відмова (як `hierarchyBody`): знімок транзакції не бачив би закоміченого до замка. Рядки — у колонках і формі ключа віртуальної таблиці. | Документ §5.5 |
| Р-К3-8 | **`shortage = { register, resource, key }`**: `key` — `{ <логічне ім'я колонки ключа віртуальної таблиці>: значення }` замість `dimensions` (r12, акаунтний регістр М11). `ctx.reject(code, { path?, shortage? })` замінює `reject(code, path?)` без шару сумісності. До К5b `shortage` лише в процесі. | Документ §5.5 |
| Р-К3-9 | **Версія в пакеті — один носій** (ревізія механізму архітекторки 09.12, вердикт mr-batch-version у теці briefs основного checkout). (1) **Вид звірки** операції обчислює `prepareInput`, який отримує факт `beforeWrite` об'єкта явно: `fields` — є `expectedValues` і немає `beforeWrite`; інакше `version`. Параметр `byFields` у `callOf` і його обчислення в `runPhase` (`packages/simetra/src/server/phase.ts`) замінює цей факт. (2) **Ефективна версія фази** — мапа запуску «ключ (об'єкт + `id` з нормалізацією регістру, як `rowIdOf`) → {version, verified}»; оновлюють її лише результати фаз того самого запуску, зокрема `lock` і `reopen`; один помічник, яким користуються всі фази (`save`, `markDeletion`, `post`, `unpost`, `lock`, `reopen`, `checkTabularRows`, згодом `customAction`); прямих читань `op.expectedVersion` у фазах немає. `verified` ставить `create` чи власний `expectedVersion` виду `version`, знімає операція виду `fields`. Власний `expectedVersion` має пріоритет: його отримує перша фаза операції (замок чи ядро), мапу ставить її результат; з мапи версію бере лише операція без власної. (3) **Правило успадкування одне**: операція без `expectedVersion` успадковує лише на перевіреному ланцюгу (біт `verified` ключа, за (2)); єдиний виняток — власна дія без ефектів (значень не пише). `markDeletion` (абсолютний запис `SET mark = p_mark`), `post`, `unpost` після операції за полями — `command.invalid`; К6 «записати й провести» йде шляхом версії. `delete`, `publish`, `unpublish` — поза згорткою: дріт вимагає власної версії (§5.2). (4) Статична згортка в `prepareInput` — лише рання відмова до бази й читає той самий біт; без попередньої операції над ключем і `expectedValues` без власної версії — теж `command.invalid`. (5) `ctx.run` — окремий запуск і зовнішнього ланцюга не живить. | Документ §5.3, §5.10; ADR-0157 |
| Р-К3-10 | **Фаза замка й повторного відкриття — у T3**, за полями каталогу `operations.update.lock` і `operations.unpost.reopen`. Порядок для `update` документа: контекст `update` + `<doc>_lock` → якщо рядок проведений і далі в пакеті немає `post` того самого ключа — `reopen-without-post` до повторного відкриття; інакше контекст `unpost` + `<doc>_reopen` → `checkTabularRows` з версією результату `reopen` (без `reopen` — з версією `lock`) → `beforeWrite` → `save`. Версії фази беруть з носія Р-К3-9. Фаза замка не звіряє версії лише для операції виду `fields`. `checkTabularRows` без версії — відмова, не мовчазний вихід. Кожен контекст — наявним `contextOf` (префікс скидається в тому самому операторі). | Документ §5.3 |
| Р-К3-11 | **Перемикання контексту в SQL T1 К3 не додає** (за принципом #668): привілейовані функції контекст лише перевіряють, перемикає його T3 через `contextOf`. Помічник #668 не потрібен. | немає |
| Р-К3-12 | **`rec_<мітка>` — чиста функція `kindLabel`**: ім'я колонки, FK, часткового індексу й `CHECK` виводить алгоритм імен з мітки (мітка — `ASSIGNED_ONCE`), без суфікса-лічильника. Збіг з наявною колонкою таблиці рухів — помилка компілятора, не перейменування. Вираз генерованої колонки, предикат часткового індексу й `CHECK` у знімку — канонічний друк, який дає витяг каталогу designer (як вираз індексу коду К4). Корпус round-trip отримує таблицю рухів з цими об'єктами. | немає |
| Р-К3-13 | **Доля прийому** (`GENERATOR_FATE`, `PLATFORM_FAMILY_FATE`, `packages/simetra/src/compiler/adoption-fate.ts`): ядра `post`/`unpost`/`lock`/`reopen` — наявний `catalogCommand`; новий генератор `posting` і сім'я `posted` — `kindBound`. `UNIQUE (id, posted)`, `recorder_posted`, `rec_<мітка>`, FK, індекс — обмеження канонічних таблиць стадії 3, доля таблиці виду (`kindBound`, `introspect.simetra-managed`). Літерал корпусу designer і тест повноти оновлюються. | немає |
| Р-К3-14 | **`postedBy` пише ядро `post`** функцією актора тригера автора (`simetra.current_user_id()`, `packages/simetra/src/compiler/author-units.ts`), `postedAt` — `now()`. Без довідника користувачів колонки немає: стандартна колонка з `ref: "users"` має в реєстрі ознаку «лише коли ціль є», стадія 3 пропускає її (`usersCatalogOf`), контракти прав зводять `effects.header` до наявних колонок; помилки `users.catalog-missing` немає. | немає |
| Р-К3-15 | **Фікстури.** `registersK4` (`packages/simetra/src/compiler/__tests__/fixtures/registers-k4.ts`) отримує `registerMovements` і блоки рухів `Sale`, `Payout` — інакше `posting.recorder-movements-undeclared` ламає К4 і К5a. DB-кейси К3 — на новій фікстурі поверх фікстури прав документа К2 (`document-command.db.test.ts`): документ з ТЧ і обов'язковим при проведенні реквізитом ТЧ, регістри залишків і оборотний, підпорядкований регістр відомостей, довідник користувачів, роль з `update` без `unpost`, документ — корінь свого виду скоупу. | немає |
| Р-К3-16 | **Рання відмова й `23503` на `COMMIT`.** Запис документа несе імена FK реєстратора в `operations.post.recorderForeignKeys`; T3 мапить `23503` з таким іменем у `command.invalid` `reopen-without-post` з `object` документа — і на `COMMIT`, і всередині фази. Нові пари ядра (`not-posted`, `deletion-marked`) — у `COMMAND_CORE_ERRORS` (`packages/simetra/src/model/runtime/core.ts`) поряд з `posted`. | немає |
| Р-К3-17 | **Каталог агента.** `OPERATION_VERBS` (`packages/simetra/src/server/agent/verbs.ts`): `post`, `unpost` → `"write"` (правило серії). Опис інструмента даних designer (`packages/designer/src/tools/data-tools.ts`) про обов'язковий `expectedVersion` К3 не редагує — рядок для tooling-architect іде через архітекторку з формою привілейованого шляху. | немає |

## 5. Інтерфейси

| Інтерфейс | Бере / дає | Форма |
| --- | --- | --- |
| `<doc>_save`, `<doc>_mark_deletion`, `contextOf` з префіксом | бере з К2 | наявні |
| тригер підсумків, `simetra.touched_keys`, будівник upsert (`upsert`, `transitionRows`), функція коду ключа | бере з К4 | `totals-units.ts`; К3 виносить спільний рендер слоту поруч, не копіює |
| `<reg>_balance(p_at, p_recorder_type, p_recorder_id, p_inclusive)`, `VirtualTableContract.key`, `RegisterContract.keyCode` | бере з К5a | `packages/simetra/src/compiler/contracts.ts` |
| `GENERATOR_FATE`, `PLATFORM_FAMILY_FATE`, літерал корпусу | бере з #661 | доповнює записами Р-К3-13 |
| операції `post`, `unpost` (кінець `operationSchema`, `OBJECT_OPERATIONS`, `OPERATION_EVENTS`); `expectedVersion?` у `update`, `markDeletion`, `post`, `unpost` і конверті | дає К6, К7 | К7 дописує `customAction` після `unpost` і бере правило версії в пакеті як є |
| `operations.post`, `operations.unpost`, `operations.update.lock`, `operations.unpost.reopen`, `operations.post.recorderForeignKeys` | дає К6 | запис документа каталогу рантайму |
| розділ `registers` каталогу рантайму (частина К3 за Р-К3-6) | дає К5b | К5b додає поля адитивно |
| `<doc>_post_movements`, `<doc>_unpost_movements` | дає К5b | К5b додає виклик сигналу `invalidate` у ці функції |
| ключі модуля `posting`, `undoPosting`; `ctx.balances`; `ctx.reject(code, { path?, shortage? })` | дає застосунку, К6 | `module.ts`, `hook-context.ts` |
| `OPERATION_VERBS` `post`/`unpost`; остаточна форма привілейованого шляху | дає tooling-architect (F2 #388) | через архітекторку |

## 6. Інваріанти безпеки

Повний перелік DB-кейсів з мутаціями — Документ §5.11, рядки К3-1…К3-43
(ідентифікатори й нові рядки К3-39…К3-43 вносить задача 0). Тут — інваріанти,
що тримають межу довіри, з кейсом-доказом.

| # | Інваріант | Кейс | Мутація |
| --- | --- | --- | --- |
| І1 | Привілейовані функції пишуть, видаляють і читають лише в межах документа `p_id`; скоуп руху — скоуп документа | К3-1 (і для `unpost_movements`), К3-2, К3-14 | прибрати `recorder_id = p_id` з `DELETE` кожної з двох функцій; брати скоуп з рядка запиту; прибрати звуження |
| І2 | Вхід у привілейований шлях — лише під контекстом своєї дії з коренем `p_id` і з повторним судом права над рядком | К3-3, К3-17, К3-33 і К3-43 (`unpost_movements`: інша дія, інший корінь, без права `unpost`, непроведений документ) | у кожній функції окремо: прибрати повторну перевірку права; прибрати перевірку контексту; судити `post` у фазі `unpost` |
| І3 | Читання для контролю не виходить за носій документа: код ключа чужого скоупу під тим самим реєстратором (прямий рух власника) не читається | К3-40 | прибрати умову носія, лишивши звуження кодами |
| І4 | Читання для контролю — лише під `READ COMMITTED` і в тій самій транзакції, без походу до клієнта між замком і `COMMIT` | К3-41, К3-42; unit T3 «`BEGIN` — `READ COMMITTED`» | прибрати перевірку ізоляції; читати окремим з'єднанням; `SERIALIZABLE` у `BEGIN` |
| І5 | Рухи реєстратора ⇒ шапка є й проведена — для будь-якого автора запису, на `COMMIT` | К3-24, К3-25, К3-27, К3-28 | прибрати FK; FK `NOT DEFERRABLE`; FK лише на `(id)`; FK лише на регістрах накопичення |
| І6 | Проведений документ незмінний для будь-якого автора; `posted` змінюють лише `post`/`unpost` під своїм контекстом | К3-5, К3-7, К3-10, К3-11, К3-12, К3-30…К3-32 | прибрати правило стану чи гілку «без контексту»; правило в `BEFORE`; читати шапку без `FOR KEY SHARE` (К3-10 — `UPDATE`/`DELETE` рядка ТЧ); дати `update` перехід `posted` |
| І7 | Зміна проведеного вимагає права `unpost` | К3-35 | судити право `unpost` у фазі замка |
| І8 | Функції шляху не мають `EXECUTE` у `PUBLIC`, ролей запиту й `authenticated` | К3-38 | прибрати `REVOKE … FROM PUBLIC` |
| І9 | Підсумки = сума рухів після паралельних проведень; перепроведення з переставленими ключами не дає `40P01` | К3-36, К3-39 | upsert без сортування; прибрати слот попередніх замків |
| І10 | Префікс номера не перетікає між фазами | unit T3: оператор контексту фаз замка, повторного відкриття, `post`, `unpost` і читання для контролю ставить `simetra.number_prefix` = `''` | передати префікс чернетки в контекст фази `post` |

## 7. Частини

| Частина | Зміст | Готово, коли | Після |
| --- | --- | --- | --- |
| **А. Схема й незмінність** | Р-К3-5, -12, -13 (сім'я `posted`), -14 (колонки), -15 (`registersK4`); `UNIQUE (id, posted)`, `recorder_posted`, `rec_<мітка>`, FK, `CHECK`; `postedAt`/`postedBy`; ефекти й виключення з `"all"`; помилки `posting.recorder-movements-undeclared`, `register.recorder-types-empty` | К3-5…К3-9, К3-11, К3-12 (тригер застосунку), К3-25…К3-27, К3-29…К3-32 зелені з мутаціями; unit «проєкт без довідника користувачів — без `postedBy`»; `pnpm metadata:check` зелений; тести К4 і К5a зелені | 0 |
| **Б. Ядра й привілейований шлях** | Р-К3-2, -3, -4, -6 (компілятор), -7, -13 (`posting`), -16 (пари); ядра `post`, `unpost`, `lock`, `reopen`; функції рухів; читання для контролю; поля каталогу | К3-1…К3-4, К3-10, К3-13, К3-14, К3-17, К3-19, К3-24 (`23503` з ім'ям FK), К3-28, К3-33, К3-36…К3-41, К3-43 зелені з мутаціями; unit T1 генераторів зелений | А |
| **В. Рантайм** | Р-К3-8…К3-10, -16 (мапінг), -17; дріт, конверт, версія в пакеті, фази замка й повторного відкриття, події, `ctx.balances`, `shortage` | К3-12 (`ctx.run`), К3-15, К3-16, К3-18, К3-20…К3-23, К3-24 (`reopen-without-post` через T3), К3-34, К3-35, К3-42 зелені з мутаціями; unit T3 зелений; #577 «Done when» виконано | Б |

## 8. Задачі

| # | Задача | Файли | Готово, коли | Після | Перевірка |
| --- | --- | --- | --- | --- | --- |
| 0 | Якорі й правки спек | план; спеки й ADR з колонки «Правка спеки» §4 | `orient --plan` і `doc anchors` без зламаних якорів; правки одним комітом (§9); `doc lint` чистий | — | `doc anchors && doc lint` |
| А1 | Факти реєстру видів | `model/kinds/document.ts`, `standard.ts`, `actions.ts`, `compiler/stages/model.ts`, `compiler/rights/contracts.ts` | `postedAt`, `postedBy` у стандартних колонках документа (`postedBy` — `ref: "users"` з ознакою «лише коли ціль є», без умови `trackAuthor`, Р-К3-14); ефекти `post`/`unpost` з цими колонками; unit: проєкт без довідника користувачів — колонки й ефекту `postedBy` немає, компіляція чиста (мутація — колонка безумовна) | 0 | `run-tests unit --filter kinds` |
| А2 | Виключення колонок переходів з `"all"` | `compiler/rights/contracts.ts` | `expandAll` виключає колонки `effects.header` дій з переходом; unit: `update` з `"all"` не має `posted_at`, `posted_by_id` | А1 | `run-tests unit --filter rights` |
| А3 | Помилки реєстратора | `compiler/stages/integrity.ts`, `compiler/messages.ts`, `compiler/diagnostics.ts` | `posting.recorder-movements-undeclared` і `register.recorder-types-empty` з unit-кейсами; повідомлення англійською | 0 | `run-tests unit --filter integrity` |
| А4 | Міграція фікстур | `compiler/__tests__/fixtures/registers-k4.ts`, `kitchen-sink.ts`, `examples/reference/metadata` (за потреби) | усі фікстури компілюються без нових помилок; `pnpm metadata:check` зелений; `run-tests db --filter register-totals` і `--filter register-virtual-tables` зелені | А3 | `run-tests unit --changed`; DB-фільтри з колонки «Готово» |
| А5 | Схема інваріанта реєстратора (Р-К3-12) | `compiler/stages/model.ts` (`addRegisterKeys`, `assignNames`), `compiler/movement-functions.ts` (колонки результату без нових) | `UNIQUE (id, posted)`; `recorder_posted`, `rec_<мітка>`, FK `DEFERRABLE INITIALLY DEFERRED`, частковий індекс; збіг імені — помилка; знімок у канонічному друку; кейс корпусу round-trip; генеровані колонки стоять після пари реєстратора (порядок колонок плану designer) | А4 | `run-tests unit --filter model` і `--filter round-trip` |
| А6 | Сім'я `posted` (Р-К3-5, -13) | `compiler/platform-triggers.ts`, `compiler/sql/units.ts`, `compiler/adoption-fate.ts`, новий модуль генератора `posting`, літерал корпусу designer | правило стану й `TRUNCATE`; запис долі й тест повноти зелені; `platform-triggers.test.ts` знає сім'ю | А5 | `run-tests unit --filter platform-triggers` і `--filter adoption-fate` |
| А7 | DB-кейси частини А | новий `test/db/posting-schema.db.test.ts`, фікстура К3 (Р-К3-15) | кейси частини А §7 зелені; мутація кожного названа в звіті | А6 | `run-tests db --filter posting-schema` |
| Б1 | Імена й контракт проведення | `compiler/contracts.ts` (`POSTING_LABELS`, `derivedFunctionLabels`, `PostingContract`), `catalog-command/contracts.ts` | зарезервовано `lock`, `reopen`, `post_movements`, `unpost_movements`, `<doc>_<reg>_balance_check`; `PostingContract` у формі К3 без полів ADR-0017 | А | `run-tests unit --filter contracts` |
| Б2 | `posting.movements-reads-register` (Р-К3-4) | `compiler/stages/links.ts`, `compiler/sql/dependencies.ts`, `compiler/messages.ts` | unit: прямі таблиці трьох видів, функція віртуальної таблиці, подання й функція застосунку транзитивно — помилка; запит без регістрів — чисто | Б1 | `run-tests unit --filter links` |
| Б3 | Ядра `post`, `unpost`, `lock`, `reopen` | `catalog-command/units.ts` | форма §5.4 спеки на `coreParts`; ТЧ `requiredOnPost.sections` у `post`; нові пари в `core.ts` (Р-К3-16); unit генератора | Б1 | `run-tests unit --filter catalog-command` |
| Б4 | Функції рухів зі слотом (Р-К3-2, -3) | модуль генератора `posting`, `totals-units.ts` (спільний рендер слоту) | `<doc>_post_movements`, `<doc>_unpost_movements` у формі §5.4; слот рендерить будівник К4; unit генератора | Б3 | `run-tests unit --filter posting` |
| Б5 | Читання для контролю й запис регістра (Р-К3-6, -7) | модуль `posting`, `compiler/runtime-catalog.ts`, `model/runtime/catalog.ts` | `<doc>_<reg>_balance_check`; розділ `registers` і посилання документа; `operations.post`/`unpost`, `update.lock`, `unpost.reopen`, `post.recorderForeignKeys`; `kernelHash`; згенеровані файли шаблону свіжі | Б4 | `run-tests unit --filter runtime-catalog` |
| Б6 | DB-кейси частини Б | новий `test/db/posting-kernels.db.test.ts`, `posting-concurrency.db.test.ts` | кейси частини Б §7 зелені з мутаціями; К3-39 — на рівні функцій під `simetra_command` двома з'єднаннями, не через T3 (T3 повторює `40P01`); бар'єр — третя сесія тримає рядки `turnovers_month` нових `(ключ, місяць)` обох документів (місяці нових рухів відмінні від старих), тест підтверджує граф очікувань (`pg_blocking_pids`, як «upserts in key order» у `register-totals-concurrency.db.test.ts`) і лише тоді відпускає; бар'єра всередині запиту рухів немає (запит виконується до слоту). К3-36 — так само з графом очікувань; К3-39 — на регістрі залишків (з `totals`): на самому оборотному кейс не червоніє | Б5 | `run-tests db --filter posting-kernels` і `--filter posting-concurrency` |
| В1 | Дріт | `model/runtime/operation.ts`, `envelope.ts`, `module.ts`, `server/agent/verbs.ts` | `post`, `unpost` у кінці; `expectedVersion?` за §5.2; `OPERATION_EVENTS` з `posting`/`undoPosting`; ключі модуля; unit T0 | Б | `run-tests unit --filter operation` |
| В2 | Версія в пакеті й фази (Р-К3-9, -10) | `server/phase.ts`, `server/transaction.ts` | unit T3 §5.11: статична перевірка, ефективна версія до `checkTabularRows`, відмова без версії, фаза замка, повторне відкриття лише проведеного, рання відмова, І10, `BEGIN` — `READ COMMITTED`; об'єкт з `beforeWrite`, `expectedValues` і застарілою версією — `command.conflict` (мутація — пропуск звірки за самим `expectedValues`); unit перебору (вимога архітекторки): усі пакети до 3 операцій над одним ключем з алфавіту {create, update з версією, update за полями, update без версії, post, unpost, markDeletion, дія без ефектів, дія з ефектами} і вкладений `ctx.run`; оракул — жодна операція, що пише (зокрема абсолютні записи: `markDeletion`, перехід `posted`), не виконується на версії, не звіреній у цьому ланцюгу; окремий кейс `[update за полями, markDeletion]` — `command.invalid`; `[update v5, post v5]` — `command.conflict` (пріоритет власної версії); мутації — успадкування після операції за полями, читання `op.expectedVersion` повз носій, значення мапи замість власного `expectedVersion`, `ctx.run` живить зовнішній ланцюг | В1 | `run-tests unit --filter phase` |
| В3 | Події, `ctx.balances`, `ctx.reject` (Р-К3-8) | `server/hook-context.ts`, `server/phase.ts` | `ctx.balances` лише в `posting`/`undoPosting` (тип і рантайм); пара «контекст + виклик» після `ctx.run`; `shortage` у `command.rejected` у процесі | В2 | `run-tests unit --filter hooks` |
| В4 | Мапінг помилок (Р-К3-16) | `server/errors.ts` | `not-posted`, `deletion-marked`, `posted`, `reopen-without-post` (і `23503` на `COMMIT`), `command.constraint` рядка ТЧ; unit T3 | В2 | `run-tests unit --filter errors` |
| В5 | DB-кейси рантайму | новий `posting-runtime.db.test.ts` у `packages/designer/src/__tests__/` (поруч із `document-runtime.db.test.ts`) | кейси частини В §7 зелені з мутаціями | В3, В4 | `run-tests db --filter posting-runtime` |
| В6 | Закриття | тіло #577 | «Done when» #577 звірено з §7; PR з `Refs #577` | В5 | `run-tests unit --changed` |

Виконавцю: `orient --plan` перед кожною частиною. Наявні DB-тести документа
(`document-command`, `document-runtime`) мусять лишитися зеленими після А і В.

## 9. Задача 0

Перевірити якорі (`orient --plan`, `doc anchors`) і внести одним комітом
правки з колонки «Правка спеки» §4, а також:

- Документ §5.11: ідентифікатори К3-1…К3-38 рядків К3 за порядком і нові
  рядки — К3-39 (два перепроведення з переставленими ключами без `40P01`;
  мутація — без слоту), К3-40 (код чужого носія під тим самим реєстратором не
  читається; мутація — без умови носія), К3-41 (`balance_check` під
  `REPEATABLE READ` — відмова), К3-42 (`posting` бачить власні незакомічені
  рухи; мутація — читання іншим з'єднанням), К3-43 (охоронці
  `unpost_movements`: інша дія, інший корінь, без права `unpost`,
  непроведений документ; мутація — кожна перевірка окремо); К3-1 — і для
  `unpost`; К3-10 — `UPDATE` і `DELETE` наявного рядка ТЧ чекають `post` і
  отримують `posted` (`INSERT` лишається поведінковим: негайний FK рядка ТЧ
  маскує мутацію); К3-28 — ключ поза рухами документа; unit T1 і T3 — нові
  пункти §8 (В2).
- Документ §5.4 або §5.6 — відоме обмеження `40P01` прямого запису рухів
  власником (Р-К3-2).
- ADR-0157 і Документ §5.3, §5.10 — правило версії в пакеті за Р-К3-9
  (один носій, правило успадкування одне; ревізія mr-batch-version).
- Промоція §10, рядок порядку перепроведення: до М10 запит рухів не читає
  регістрів, тож порядок не важливий; з М10 (#652) — у порядку моменту.
- ADR-0154 — примітка: `SERIALIZABLE` відхилено (писач того самого рядка
  `totals` отримує `40001` і без читання — лавина на гарячих ключах).

## 10. Задачі власника

Немає.

## 11. Підсумок аудиту

Раунд 1 (Sonnet «план проти спеки й коду», Opus «безпека», Opus «шар даних»):
6 major (2 безпекові), 2 minor, усі виправлено. Codex на e5adf3b0: 0 знахідок
(остаточної моделі Р-К3-9 не бачив). Раунди 2 і 3 (Opus, вузько) — по major у
зоні версії пакета; третя знахідка однієї зони → модель змінено (Р-К3-9: факти
підготовленої операції, згортка ознаки ключа; варіант Б архітекторки); раунд
після зміни — 0. Підсумок: 0 blocker, 0 безпекових major. Розмір понад ціль:
три частини з DB-кейсами повної строгості.
