# Документ і проведення

Документ пишеться спільним [ядром запису](write-core.md) й проводиться пакетом
операцій: ядро `post` пише рухи привілейованим шляхом, обмеженим документом, ставить
ознаку проведеності, і лише потім T3 запускає подію `posting`. Проведений
документ незмінний для будь-якого автора запису, рухи без проведеної шапки
не доживають до `COMMIT`. Контроль залишків — політика застосунку в подіях.
Підсумки й сигнал регістра — [Регістри накопичення](registers.md), номер —
[Нумерація](numbering.md), терміни — [глосарій](../GLOSSARY.md). Рішення й причини:

- [ADR-0155](../adr/0155-privileged-posting-bounded-by-document.md) — права судяться на документі; проведення — привілейований шлях з межами;
- [ADR-0157](../adr/0157-document-composite-operations.md) — пакет операцій, версія з попередньої операції, повторне відкриття, FK реєстратора, ознака до події;
- [ADR-0154](../adr/0154-balance-control-is-application-policy.md) — контроль залишків у подіях застосунку, читання під замками ключів;
- [ADR-0017](../adr/0017-posting-shell-numbering-first-save-and-post.md) — оболонка платформи, рухи SQL-запитом модуля (решту замінюють ADR-0156 і ADR-0157);
- [ADR-0067](../adr/0067-command-kernel-sql-function.md), [ADR-0026](../adr/0026-invariants-in-db-behavior-in-ts.md) — ядро — SQL-функція з предикатами прав; інваріанти в базі, поведінка в TS;
- [ADR-0071](../adr/0071-hooks-as-write-events.md), [ADR-0068](../adr/0068-hooks-no-raw-sql-and-roles.md) — хуки як події, без зовнішнього I/O і сирого SQL;
- [ADR-0082](../adr/0082-row-version-from-sequence-idempotent-run.md) — версія рядка з послідовності.

## Ядро документа

`<doc>_save` і `<doc>_mark_deletion` — ті самі функції, що й у довідника:
[Ядро запису](write-core.md). Ядра `delete` документ не має. Ключі шапки й рядків
ТЧ — без `DEFAULT`. `posted`, `postedAt`, `postedBy` у вхід `insert`/`update` не
входять; `mark_deletion` проведеного — відмова `posted`.

Запис у `objects` каталогу рантайму — форми довідника з `operations.post` і
`unpost` (`packages/simetra/src/model/runtime/catalog.ts`); читання —
наявними формами ([Читання даних](data-read.md)). Умовного `publicRead`
([ADR-0119](../adr/0119-conditional-public-read-published-column.md)) документ
не має: факт реєстру `conditionalPublicRead`.

## Операції й пакет

Дріт має `post` і `unpost` без значень (`operationSchema`,
`packages/simetra/src/model/runtime/operation.ts`; варіанти позиційні, новий —
лише в кінець). «Записати й провести» — пакет `[update, post]` чи `[create,
post]`; позначка проведеного — `[unpost, markDeletion]`.

**Версія в пакеті** (`packages/simetra/src/server/batch-version.ts`): один носій
на `run` — мапа «ключ → {версія, `verified`}», фази беруть версію лише через
`OpVersion`. Власний `expectedVersion` має пріоритет для першої фази операції;
без нього операція успадковує версію попередньої над ключем лише на перевіреному
ланцюгу (`chainStep`), інакше — `command.invalid` з `path` `expectedVersion` до бази. Операція за полями
(`expectedValues`, об'єкт без `beforeWrite`) ланцюг знімає; обсяг згортки —
`inChain`. `delete` і в пакеті вимагає власного `expectedVersion`; `ctx.run` має
свою мапу. Ефективну версію з того самого носія бере й сувора перевірка масивів
ТЧ (`checkTabularRows`).

**Версія «до»** (`previousVersion` відповіді, [команда сервера](server-command.md)
«Результат») — версія рядка під замком ПЕРШОЇ фази операції. На шляху
версії це версія, яку фаза передала ядру. За полями її дає відповідь `save`
([ядро запису](write-core.md) «Зміна шапки»), а для
документа — фаза замка (`runLockPhases`). Повторне відкриття «до» не змінює.
`delete`, `publish` і `unpublish` ідуть поза `OpVersion`: там «до» — версія з
дроту, яку звірило ядро.

**Повторне відкриття** (`runLockPhases`, `packages/simetra/src/server/phase.ts`):
`update` документа починається ядром `<doc>_lock` з контекстом `update`.
Проведений документ без `post` того самого ключа далі в пакеті — рання
відмова `reopen-without-post`; інакше `<doc>_reopen` під контекстом `unpost`
знімає ознаку без події, рухи лишає. Тож зміна проведеного вимагає права
`unpost`, а `posting` перепроведення бачить ключі старих і нових рухів.
Межі пакета й `ctx.run` рахують операції, а не фази замка й відкриття.
Клієнтське доповнення пакета за тими самими фактами об'єкта
(`operations.unpost.reopen`, `operations.unpost`) — `post` після `update`
проведеного рядка й `unpost` перед його `markDeletion` — будується в К6a #581
([спека пакета команди](../superpowers/specs/2026-12-20-client-command-batch-design.md)
§5.2, [ADR-0168](../adr/0168-writer-perform-by-action-name.md)): нині функція
пакета записувача T4 шле одну операцію, а `post` і `unpost` записувач
відмовляє.

## Ядра проведення

`<doc>_post`, `<doc>_unpost`, `<doc>_reopen`, `<doc>_lock` (`postingKernels`,
`packages/simetra/src/compiler/catalog-command/units.ts`) — на частинах
[ядра запису](write-core.md): контекст, замок під RLS, версія (без неї — лише `lock` операції
за полями), право тими самими предикатами. `post` бере `FOR UPDATE`,
відмовляє проведеному й позначеному, перевіряє обов'язкові при проведенні
реквізити ТЧ (шапку — CHECK), кличе `<doc>_post_movements` і одним `UPDATE`
ставить `posted`, `posted_at`, `posted_by_id`; `unpost` симетричний,
`reopen` — перехід `unpost` без рухів. Зворотного інваріанта немає: документ
з порожнім запитом рухів проводиться без рухів. Відмови — `COMMAND_CORE_ERRORS`
(`packages/simetra/src/model/runtime/core.ts`).

## Привілейований шлях

`<doc>_post_movements`, `<doc>_unpost_movements`, `<doc>_<reg>_balance_check`
(`packages/simetra/src/compiler/posting-units.ts`) — `SECURITY DEFINER`,
`search_path = ''`, `row_security = off`, `EXECUTE` лише `simetra_command`.
Кожна сама перевіряє контекст фази (дія, корінь = `p_id`), замикає шапку,
стан і право дії. Межа документа — у згенерованому SQL: `DELETE` і `INSERT`
лише з реєстратором `p_id`, носій скоупу руху — з шапки, не з рядка запиту.
Запит рухів `<doc>_<reg>_movements(p_id)` виконується один раз на `post`:
його рядки, приведені до типів таблиці рухів, читають і слот попередніх
замків, і `INSERT`. Слот і підсумки — [Регістри накопичення](registers.md) «Тригер
підсумків», `invalidate` регістра — там само «Сигнал».

Запит рухів іде від власника без RLS: зміст — відповідальність застосунку,
значення користувача — лише `p_id`. Регістр у замиканні запиту —
`posting.movements-reads-register` (`packages/simetra/src/compiler/stages/links.ts`).

## Події й читання для контролю

Ключі модуля `posting({ ctx, row })` і `undoPosting({ ctx, row })` — після
ядра `post` і `unpost` (`runPostingPhase`), контекст — як в `onWrite`. Ознаку
ставить ядро до події: відмова події відкочує рухи, а вкладений `update`
свого документа з `ctx.run` — `reopen-without-post`.

`row` подій проведення — лише шапка (`EntityHeader`,
`packages/simetra/src/model/runtime/module.ts`): читати всі ТЧ на кожне
проведення — ціна для кожного застосунку, а контролю залишків вони не
потрібні. ТЧ подія читає карткою `ctx.read({ object, id, tabularSections })`:
читання йде в транзакції команди після замка документа, тож бачить рядки, які
зберегла попередня операція того самого пакета.

`ctx.balances(register, { at? })` (`packages/simetra/src/server/hook-context.ts`):
регістр з посилань документа; `at` — `"document"` (типово, «включно»),
`"current"` чи `{ date }` з явним поясом. Контекст фази й виклик
`<doc>_<reg>_balance_check` — одна одиниця черги. Функція відмовляє поза
`READ COMMITTED`, судить право дії контексту й читає віртуальну таблицю
залишків, звужену носієм документа й кодами його зачеплених ключів; ключів
ззовні не приймає. Їхній залишок стабільний до `COMMIT` (їх замкнув тригер
підсумків); решта ключів і пізніші моменти — політика застосунку
(ADR-0154). `ctx.read` у події — не читання для контролю: воно під RLS.

**`shortage`.** `ctx.reject(code, { shortage: { register, resource, key } })`
дає `command.rejected`; T3 звіряє місце з каталогом (`shortageOf`,
`packages/simetra/src/server/hook-context.ts`): регістр рухів документа, його
ресурс, рівно колонки ключа віртуальної таблиці, інакше `command.internal`.
У формі передачі — UUID регістра й фізичні колонки (`packages/simetra/src/model/runtime/mapping.ts`).
Частину, яку клієнтський каталог не знає чи не декодує, `shortageFromWire`
відкидає цілком: лишається `command.rejected` з `reason`, без `shortage`.
Значень залишку платформа в помилку не кладе.

## Порядок замків

Порядок і сила замків у фазі, зокрема шапки й рухів, — [Ядро запису](write-core.md)
«Порядок замків». Слот `post`, `DELETE`, `INSERT` і тригер підсумків ідуть одним
порядком. Між фазами порядок задає пакет: зустрічні пакети — `40P01` і повтор
([Транзакція сервера](server-transaction.md) «Рядок режиму»). Між ядром `post` і
`COMMIT` немає походу до клієнта й I/O.

## Інваріант реєстратора

Рухи реєстратора є ⇒ шапка є й `posted = true` — відкладений складений FK
(`addRecorderInvariant`, `packages/simetra/src/compiler/stages/model.ts`):
`UNIQUE (id, posted)` шапки; на кожній таблиці рухів з колонками реєстратора
`recorder_posted` з `CHECK`, на кожну мітку `recorderTypes` генерована
`rec_<мітка>` з FK `DEFERRABLE INITIALLY DEFERRED` на `(id, posted)` і
`CHECK` міток. FK судить будь-якого автора на `COMMIT`; `23503` з ім'ям з
`recorderForeignKeys` (поле `PostingContract` у `packages/simetra/src/compiler/contracts.ts`) — `reopen-without-post`. `registerMovements` документа
й `recorderTypes` регістра — один факт в обидва боки (`posting.recorder-*`,
`register.recorder-types-empty`, `packages/simetra/src/compiler/stages/integrity.ts`).

## Незмінність проведеного

`posted` змінює лише перехід дії `post` чи `unpost` у своєму напрямку —
тригер ефектів прав за реєстром дій (`packages/simetra/src/model/kinds/actions.ts`);
колонки переходів виключено з `"all"`. Правило стану — `AFTER`-тригер
`posted` на шапці й ТЧ (`buildPostingUnits`), `SECURITY DEFINER`, повз RLS:

- проведена шапка: змінюються лише колонки механіки й копії носіїв;
- зміна `posted` — лише під контекстом `post`/`unpost` з коренем цього
  документа; `INSERT` проведеного рядка правило не зачіпає;
- `DELETE` проведеної шапки — лише каскадом від кореня скоупу;
- рядок ТЧ проведеного не змінюється, крім поширення носія й того самого
  каскаду; стан шапки читається з `FOR KEY SHARE`;
- `TRUNCATE` шапки, ТЧ і таблиць рухів відхиляє `BEFORE TRUNCATE`-тригер.

Порушення — `document.posted` → `command.invalid` `reason: "posted"`. Режиму
імпорту немає: запис повз `runCommand` пише непроведену шапку, ТЧ і рухи,
потім ставить `posted = true` під контекстом команди `post` з коренем документа.

`postedAt`, `postedBy` (`postedColumns`, `packages/simetra/src/model/kinds/standard.ts`)
пише `post`, очищає `unpost`, обидві — в ефектах переходів; журналу немає.
На `INSERT` їх закривають колонковий грант ролі команд і ключі `create` ядра, а
для обробника `beforeWrite` — компілятор
(`subscription.handler-assigns-mechanics`): грант присвоєння в тригері не судить.

## Інваріанти

- Права користувача судяться на документі: запис — право дії й видимість
  `Ref`; проведення — `post`; скасування й зміна проведеного — `unpost`.
- Привілейований шлях пише, видаляє й читає лише в межах документа (межа —
  у згенерованому SQL); значення залишку бачать лише хуки `posting` і
  `undoPosting`.
- Підробити `simetra.command` чи `simetra.number_prefix` можна лише сирим SQL
  під `simetra_command` — у домені довіри `runCommand`; це прийнята межа.
- Рухи без проведеної шапки не комітяться; проведений документ не змінюється
  жодним автором запису; підсумки веде лише тригер.

## Відомі обмеження

- **Без функцій прав** перехід `posted` відхиляється завжди (контексту
  команди немає); **без довідника користувачів** актора не записано.
- **Видалення позначених** — спільного механізму немає (#657).
- **`posting.movements-reads-register`** судить кожне перевантаження функції,
  яку кличе запит: перевантаження, що читає регістр, відмовляє запит, який
  кличе інше. Так само в поданні колонка `x.f` рахується викликом функції `f`.
  Виправлення — окреме ім'я. `CHECK` домену, до якого запит приводить значення,
  перевірка не простежує. Перепроведення в порядку моменту — #652.
- **Рухи з коду застосунку** — друге джерело (#680). **Форма рядка без
  таблиці в плані** в інших генераторах застаріває в теплій сесії (#678);
  зміна типу колонки повз деплой — поза контрактом деплою
  ([профіль `postgres`](../superpowers/specs/2026-11-08-postgres-profile-design.md) §11).
- **Прямий запис рухів власником** проти `post`/`unpost` того самого
  документа і перенос скоупу проведеного проти запису рядка ТЧ можуть дати
  `40P01`; повтор, пошкодження немає.
- **Довге ім'я таблиці** може переставити тригери ефектів і `posted`:
  відмова тоді `posted`, а не `effect`.
