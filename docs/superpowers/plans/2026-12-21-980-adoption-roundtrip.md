# План #980: прийом на postgres — три дефекти зворотного кругу

## Заголовок

- Статус: план на прийняття. Приймає `chief-architect`. Віха М2p.
- Гілка `issue-980-adoption-roundtrip`, worktree `.worktrees/980-adoption-roundtrip`.
- Якорів на незлиту роботу немає.
- Спільні ресурси: стеки пулу postgres лише через `run-tests db`. Чужий стек не зупиняти. Генерований SQL перевіряють тести генератора, не застосування до живої бази.
- Supabase заморожений (ADR-0117): нового `*.supabase.db.test.ts` немає, `db-supabase` не диспатчити. Поведінку supabase доводять unit-тести з параметром профілю.
- Фікстури синтетичні, без даних споживача (репо публічне).
- Локально — лише цільові `run-tests … --filter` чи `--changed`. Повні рівні `unit`, `db`, `e2e` проганяє CI (`ci: true`). Жодна задача не закінчується повним локальним прогоном.
- Push — `pr-gate open --draft` з `Closes #980` після задачі 1. Land — архітекторка.

## Мета / Архітектура / Спека

**Мета.** Прийом бази на `postgres` (`introspect` → тека → компіляція → рендер) проходить зворотний круг на трьох місцях #980. Кожне виправлення дає правилу одного власника, а не ще один варіант у копії (рішення архітекторки, варіант A).

**Архітектура.**
1. Форма С9 `(SELECT simetra.current_user_id())` судиться одним предикатом у `compiler/sql/`. Його читають `stages/links.ts` і `sql/policy-functions.ts`.
2. Текст `CREATE EXTENSION` зворотної генерації бере схему з факту pg-delta в адаптері designer.
3. Факт T0 «яким ролям API провайдер дає типові привілеї» стоїть поруч із `PROVIDER_API_ROLES`. Одна функція розкладає ролі по ярусах `privilegedRoles`. Її читають `definer-reads`, `write-paths` і `executableBy`.

**Спека.** Платформна спека §6.7 (гранти, «дані провайдера в T0»). Спека системної схеми користувачів (`2026-10-07-system-schema-users-design.md`), рядок С9 і абзац «Обгортка обов'язкова (С9)». Спека прав, «Правило 1». Спека декларацій SQL-функцій §5.1. Спека профілю postgres §3. ADR-0049, ADR-0094.

## Глобальні обмеження

- Наявні тести лишаються зеленими. Виняток — тест, що закріплює стару поведінку `write` ролей API на `postgres` (Р-980-5): його змінюють разом із поправкою спеки, з назвою рішення в коміті.
- Поведінка supabase не змінюється. Кожна задача, що торкається правила провайдера, має unit-тест на обидва профілі.
- Генератори `executeGrants`, `sequenceRevokes`, `tableGrants` не змінюються (Р-980-7).
- Поза обсягом (issue від архітекторки): #986 типові привілеї `PUBLIC` даними, #987 копії розбору `RoleSpec`, #988 власник відмінностей друку каталогу, #989 поглинання `PROVIDER_DEFAULT_PRIVILEGE_SCHEMAS`, #990 один розв'язувач привілеїв. Виконавиця їх не робить.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-980-1 | Один предикат форми С9 у `compiler/sql/`. Підзапит `EXPR_SUBLINK` з одним `SelectStmt` без `FROM`, `WHERE`, `LIMIT` і set-операцій, з однією ціллю. Ціль — кваліфікований виклик без аргументів і модифікаторів. Псевдонім цілі (`ResTarget.name`) ігнорується: значення скалярного підзапиту від нього не залежить, а `pg_get_expr` друкує `( SELECT f() AS f)`. Будь-яка інша зміна (приведення, індексація, аргумент) — не форма. `links.ts` порівнює результат із `CURRENT_USER_FUNCTION`, `policy-functions.ts` `isActor` — з множиною акторів. Голий виклик кожен суддя вирішує сам, як і зараз. | Спека системної схеми, абзац С9: рядок «псевдонім цілі — та сама форма» |
| Р-980-2 | Зворотна генерація друкує розширення як `CREATE EXTENSION <ім'я> SCHEMA <схема>` зі схеми факту pg-delta (`payload.schema`, тобто `pg_extension.extnamespace`). Це окремий випадок `extension` у `pg-delta/map-units.ts` `unitStatements`, як `OWNED BY` у `sequence`. Ідентичність одиниці в `compiler/sql/units.ts` не змінюється: `sql.debt-extension-schema` читає схему з дерева. | немає |
| Р-980-3 | Факт T0 у `model/schemas/project.ts`: призначення ролей API, яким провайдер дає типові привілеї (функції, таблиці, послідовності). Для supabase — усі призначення, у будь-якій схемі (як зараз). Для postgres — жодне: ні пресет, ні кластер ADP не мають. | Платформна §6.7: рядок про факт T0 |
| Р-980-4 | Одна функція в `compiler/sql/grant-facts.ts` розкладає ролі на яруси `privilegedRoles` за провайдером. Ярус «тримає, доки не відкликано поіменно» — ролі з факту Р-980-3. Ярус «лише через `PUBLIC` чи явний грант» — решта ролей API й ролі без типових привілеїв (роль команд). `definer-reads.ts` `checkDefinerReads`, `write-paths.ts` `writers` і `definer-reads.ts` `executableBy` читають лише її. Ручних складань (`[roles.user, roles.anonymous]` поза функцією, `apiRolesOf` як ярус, `[]` + `explicitGrant`) не лишається. | немає |
| Р-980-5 | На `postgres` змінюється й `write`: роль API пише таблицю лише за явним грантом чи ADP застосунку (`fromAdp` лишається). Для пресету це правильно. | Спека прав, «Правило 1»: «типовими привілеями схеми» → «типовими привілеями провайдера (факт T0)»; платформна §6.7: рядок поведінки на `postgres` |
| Р-980-6 | Набір призначень лишається за місцем виклику: `definer-reads` — ролі запиту (`user`, `anonymous`), бо сервісна роль RLS обходить і `sql.definer-caller-unchecked` про неї не говорить; `write-paths` — усі ролі, що не `null`. Функція Р-980-4 лише розкладає по ярусах. Причину виключення сервісної ролі записати коментарем біля виклику. | немає |
| Р-980-7 | `REVOKE` від ролей API в генераторах на `postgres` лишається. Він зайвий, але нешкідливий, і extract його вже впізнає. | немає |

## Інтерфейси

Інтерфейсів з іншими блоками немає. Новий експорт `simetra/model` — константа факту Р-980-3, типізована через `ApiRolePurpose`. Її читає лише T1.

## Механізми блоку

| Поняття блоку | Наявний механізм | Запит `orient` |
| --- | --- | --- |
| форма С9 | `stages/links.ts` `wrappedCall` і `sql/policy-functions.ts` `selectOfCall` — дві копії, зводяться в одну (Р-980-1) | `orient wrappedCall`, `orient selectOfCall` |
| схема розширення в теці | факт pg-delta `extension` (`payload.schema`); `closed-forms.ts` `extensionSchema` судить текст | `orient unitStatements`, `orient extensionSchema` |
| типові привілеї провайдера | новий факт T0 поруч із `PROVIDER_API_ROLES`; заміняє прозу в `privilegedRoles` | `orient PROVIDER_API_ROLES` |
| яруси ролей | `grant-facts.ts` `privilegedRoles` (параметри `apiRoles` / `grantedRoles`) — функція розкладу нова, копій немає | `orient privilegedRoles`, `orient executableBy` |

## Інваріанти безпеки

Кожен інваріант має тест, який червоніє на навмисному дефекті.

| # | Інваріант | Тест і мутація |
| --- | --- | --- |
| І-1 | На `postgres` definer-функція з явним `GRANT EXECUTE … TO simetra_user` (чи `simetra_anon`) і без декларації дає `sql.definer-caller-unchecked`. | Unit `definer-reads.test.ts`, профіль `postgres`. Мутація: функція ярусів не кладе ролі API в жоден ярус — тест червоний. |
| І-2 | На `postgres` definer-функція без `REVOKE … FROM PUBLIC` дає ту саму помилку (через `PUBLIC`). | Той самий файл. Мутація: `PUBLIC` вважається відкликаним за замовчуванням — тест червоний. |
| І-3 | На supabase definer-функція лише з `REVOKE … FROM PUBLIC`, без відкликання від `anon`/`authenticated`, дає помилку, як і раніше. | Той самий файл, профіль `supabase`. Мутація: факт Р-980-3 для supabase порожній — тест червоний. |
| І-4 | На `postgres` грант запису ролі API на таблицю виду чи крізь подання — шлях запису (помилка правила 1). ADP застосунку `GRANT INSERT ON TABLES TO simetra_user` у схемі — теж. Без гранту й ADP шляху немає. | Unit-тест шляхів запису (`kind-table-verbatim.test.ts` чи файл, де виконавиця знайде `writers`), обидва профілі. Мутація: на `postgres` ролі API знову в ярусі «доки не відкликано» — тест «без гранту шляху немає» червоний. Мутація: `fromAdp` викинуто — тест ADP червоний. |
| І-5 | `ALTER DEFAULT PRIVILEGES … GRANT EXECUTE ON FUNCTIONS TO simetra_user` у SQL застосунку на `postgres` — `sql.default-privileges-execute`. Без цього новий ярус мав би діру: функція отримала б `EXECUTE` повз модель. | Unit-тест на `postgres` (наявний чи новий). Якщо діагностики немає — зупинитися й надіслати розвилку архітекторці. |
| І-6 | Роль команд у `executableBy` має `EXECUTE` лише через `PUBLIC` чи явний грант, як і до заміни `explicitGrant`. | Unit-тест `snapshot-exempt-writers` (чи де виконавиця знайде `executableBy`). Мутація: роль команд у ярусі «доки не відкликано» — тест червоний. |
| І-7 | Форма С9 приймає лише псевдонім. `(SELECT simetra.current_user_id())` з приведенням чи індексацією цілі, з аргументом, з `FROM`/`WHERE`/`LIMIT`/`UNION` — і далі `sql.bare-current-user` у `links` і не актор у `policy-functions`. | Unit `stage-links.test.ts`, `policy-functions.test.ts`. Мутація: предикат ігнорує будь-які ключі цілі — тест індексації червоний. Мутація: псевдонім знову відмова — тест псевдоніма червоний. |

Факт `postgres` на живому стеку: тест зворотного кругу задачі 3 перевіряє оракулом ACL (`acls`), що функція з `REVOKE … FROM PUBLIC` не має рядка для `simetra_user` і `simetra_anon`. Так правило Р-980-3 спирається на каталог, а не на текст #980.

## Задачі

Тест зворотного кругу кожної задачі — фікстура класу в `packages/designer/src/schema-engine/__tests__/fixtures/round-trip-classes.ts`. Вона портабельна (є в `classFixtures("postgres")`) і проганяється тестом «class fixtures survive the round trip» у `round-trip.db.test.ts`. Якщо фікстура вимагає платформного шару в цілі (функція `simetra.current_user_id`), виконавиця бере наявний помічник підготовки з `round-trip.support.ts` чи `__tests__/support/db`, а не пише свій.

### Задача 0 — якорі й поправки спек

- Звірити якорі: `orient --plan` і `doc anchors` на цьому плані. Застарілий якір брифу й #980: `fingerprint.ts` лежить у `packages/simetra/src/schema/apply/`, а не в designer. Записати це у звіт.
- Поправки спек за рішеннями: С9 (Р-980-1), платформна §6.7 (Р-980-3, Р-980-5), спека прав «Правило 1» (Р-980-5). Кожна поправка — рядок стану, без історії.
- Готово, коли `doc anchors` і `doc lint` зелені, а поправки в окремому коміті `docs(spec): #980 …`.

### Задача 1 — один предикат С9 (після 0)

- Файли: новий модуль у `packages/simetra/src/compiler/sql/`; `compiler/stages/links.ts` (`wrappedCall`); `compiler/sql/policy-functions.ts` (`isActor`, `selectOfCall`, `nullaryCall`).
- Готово, коли:
  - обидва судді читають лише новий предикат, і старих копій перевірки форми не лишилося;
  - І-7 зелений, обидві мутації дають червоний;
  - фікстура зворотного кругу з політикою `USING (owner_id = (SELECT simetra.current_user_id()))` проходить на `postgres`: тінь дорівнює цілі, `sql.bare-current-user` немає;
  - мутація «псевдонім — відмова» робить фікстуру червоною.
- Перевірка: `run-tests unit --filter stage-links`, `run-tests unit --filter policy-functions`, `run-tests db --filter round-trip.db`.
- Після задачі — `pr-gate open --draft` з `Closes #980`.

### Задача 2 — схема розширення (після 0, незалежна від 1)

- Файли: `packages/designer/src/schema-engine/pg-delta/map-units.ts` (`unitStatements`, випадок `extension`), за потреби його unit-тест.
- Спершу перевірити три факти:
  1. факт pg-delta `extension` несе `payload.schema`;
  2. `extensions` входить у `PROVIDER_SCHEMAS.postgres` (у `model/schemas/project.ts` так і є);
  3. схема `extensions` існує в тіні рендера до `CREATE EXTENSION`.
  Якщо третього немає — розвилка архітекторці, без обходу.
- Готово, коли:
  - фікстура зворотного кругу з розширенням contrib (не з `PROVIDER_BASE_EXTENSIONS.postgres`), створеним `WITH SCHEMA extensions`, проходить на `postgres` без `sql.debt-extension-schema`, а схема розширення в тіні дорівнює цілі;
  - розширення в схемі застосунку дає `SCHEMA <схема застосунку>` і гучну `sql.debt-extension-schema`, як і раніше;
  - мутація «друкувати без `SCHEMA`» робить фікстуру червоною.
- Перевірка: `run-tests unit --filter map-units` (якщо є unit-тест), `run-tests db --filter round-trip.db`.

### Задача 3 — факт T0 і яруси ролей (після 0; рев'ю задачі — Opus)

- Файли: `packages/simetra/src/model/schemas/project.ts` (факт Р-980-3); `compiler/sql/grant-facts.ts` (функція ярусів, JSDoc `privilegedRoles` без прози провайдера); `compiler/sql/definer-reads.ts` (`checkDefinerReads`, `executableBy`, `explicitGrant`); `compiler/sql/write-paths.ts` (`writers`, `apiRolesOf`).
- Готово, коли:
  - І-1…І-6 зелені, а кожна названа мутація дає червоний;
  - unit-тести цих правил параметризовані профілем і зелені для `supabase` без змін в очікуваннях supabase;
  - фікстура зворотного кругу на `postgres`: definer-функція застосунку з `REVOKE EXECUTE … FROM PUBLIC`, без грантів ролям API, як її пише прийом (`schema/reverse/declarations.ts`), повертається без `sql.definer-caller-unchecked`, а оракул ACL не має рядків `simetra_user`/`simetra_anon`;
  - мутація «ролі API на `postgres` знову в ярусі «доки не відкликано»» робить фікстуру червоною.
- Перевірка: `run-tests unit --filter definer-reads`, `run-tests unit --filter kind-table-verbatim`, `run-tests unit --changed`, `run-tests db --filter round-trip.db`.

### Кінець блоку

- Фінальне рев'ю: лінза безпеки — Opus (яруси ролей і форма актора — межа прав), решта лінз — Sonnet.
- Тіло PR: три дефекти, рішення Р-980-1…7, issue #986–#990 поза обсягом, застарілий якір `fingerprint.ts`.

## Задачі власника

Немає.

## Підсумок аудиту

Буде дописано після аудиту.
