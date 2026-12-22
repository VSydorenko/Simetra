# SQL застосунку

Правила компілятора (T1) для SQL, який пише застосунок. Код —
`packages/simetra/src/compiler/sql/`, переліки T0 —
`packages/simetra/src/model/schemas/project.ts`. Поряд — [Права](rights.md),
[Адміністрування прав](rights-administration.md); декларація функції й `check` —
[спека декларацій](../superpowers/specs/2026-11-18-sql-function-declarations-design.md).

## Суть

- SQL застосунку виконується посеред команди, політики чи від імені власника. Тож він
  не пише таблиць платформи, не міняє контексту сесії й не лишає в ній стану. Запис і
  реакції — команди й хуки ([ADR-0068](../adr/0068-hooks-no-raw-sql-and-roles.md)).
- **Правило 1** — застосунок не пише таблицю виду, таблицю джерела ідентичностей і
  відношення `simetra`. **Правило 2** — обробник підписки лише перевіряє. **Правило 3**
  — решта голів — функції-запити. **Правило 4** — промоція переносить у модуль виду
  лише функцію-запит, а одиниця, що пише промотовану таблицю, —
  `promote.debt-writes-table` ([спека
  промоції](../superpowers/specs/2026-10-06-promotion-design.md) §9.4).

## Хто судить і коли

- Гейт верхнього рівня (`units.ts::classify`) дає `sql.statement-not-allowed` на
  `CREATE RULE`, ролі та їхнє членство (ролі платформи веде `simetra roles` —
  [Ролі кластера](cluster-roles.md), зовнішні логіни — оператор), оператор,
  приведення, зміну власника, `DO`, DML і `COPY`.
- Модуль виду приймає лише правило рядка й функції в закритій оболонці
  ([ADR-0033](../adr/0033-closed-list-frame.md)): мова `sql` чи `plpgsql`, явна
  волатильність, definer лише з порожнім `search_path`, без динамічного SQL. Інакше
  `sql.statement-not-allowed` чи `sql.closed-shell`.
- Решта одиниць поза оболонкою — **борг** із `sql-debt.json`, що лише зменшується
  (`sql.debt-grows`). Форма платформи, задекларована функція, оголошений грант
  зовнішній ролі («Привілеї й типові привілеї»), порушення Правила 1 і заборонений оператор тіла боргом
  не бувають (`debt.ts::debtPredicate`).
- Правила нижче діють і в боргу, якщо не сказано інакше. Голови, definer-читання й
  `EXECUTE` за замовчуванням судить стадія 5
  (`packages/simetra/src/compiler/stages/links.ts`) після чистого раннього блоку
  (`packages/simetra/src/compiler/pipeline.ts`).

## Дозволені оператори тіла

Тіло, зокрема літеральний `EXECUTE` і `DO`, містить лише `SELECT`, `INSERT`,
`UPDATE`, `DELETE`, `MERGE`, `LOCK`, `SET LOCAL`, `CALL`, `NOTIFY`, `DO`, `REFRESH`
матеріалізованого подання моделі за повним іменем і тимчасові таблиці.

| Відмова в тілі | Код |
| --- | --- |
| інший оператор (зокрема `CREATE POLICY`), мова поза `sql` і `plpgsql`, нерозбірна частина; тимчасова таблиця без `ON COMMIT DROP` чи з батьком; звертання до неї не як `pg_temp.<ім'я>`; `DROP` іншої таблиці | `sql.function-body-statement` |
| тимчасова таблиця з іменем типу `pg_catalog`: затінила б тип | `sql.function-body-temp-type` |
| `SET` без `LOCAL`, `RESET`, `set_config` без третього аргументу-літерала `true` — за будь-якого імені | `sql.function-body-session-setting` |
| вбудована, чий стан переживає транзакцію: сесійні advisory-замки, `setseed`, `currval`, `lastval` (`outlivesTransaction`) | `sql.function-body-session-builtin` |

З'єднання пулу дістане команда іншого користувача. Останній код — клас ремонту
(`REPAIR_CLASS`): мутація метаданих таку теку приймає, чиста компіляція — ні.

## Шляхи запису

Перелічувач `write-paths.ts::writePaths` годує Правило 1, гейти промоції й виняток
знімка. Відмова Правила 1 — `sql.kind-table-verbatim` з формою; боргом не буває.

- Цілі — таблиці видів (з ТЧ і рухами), джерело ідентичностей
  (`PROVIDER_IDENTITY_SOURCES`) і кожне відношення `simetra`, навіть невідоме
  (`ruleOneTables`). Ім'я без схеми, опцію й ціль, яких суддя не знає, — за гіршим випадком.
- Поза ним читають виняток знімка (замикання definer- і тригерних функцій,
  `compiler/rights/snapshot-exempt-writers.ts`) і гейт `promote.write-path` (типові
  привілеї схеми, `compiler/operations/promote/gates.ts`). На цілі письменників ніхто не
  виводить: промоція вимагає цілі, рівної застосованому стану
  ([ADR-0193](../adr/0193-writer-judged-from-files-target-proven-equal.md)).

| Форма | Що є шляхом запису |
| --- | --- |
| `functionBody` | DML тіла в ціль, прямо чи крізь подання моделі, зокрема definer-функції |
| `view` | автооновлюване подання без `security_invoker` над ціллю, у яке може писати роль, крім власника: явним грантом (і `PUBLIC`) чи типовими привілеями запису на `TABLES` схеми від ролі, що застосовує (`grant-facts.ts::appliesToOwnerObjects`). Інше подання — не шлях; вкладене судиться окремо |
| `policy`, `trigger` | будь-які на таблиці виду: ізоляцію дають права, реакцію — підписка; на джерелі ідентичностей — політика й тригер `BEFORE` чи `INSTEAD OF`, а `AFTER` дозволено |
| `grant`, `defaultPrivileges`, `sequence` | «Привілеї й типові привілеї» і «Послідовності» нижче |

Одиниця чи ціль гранту в `simetra` — `schema.reserved`. Каскад FK на таблицю виду —
[Права](rights.md) «Обсяг: власність, контейнер, вимір».

## Виклики функцій платформи

З функцій `simetra` SQL застосунку кличе лише `current_user_id()` і
`rights_scope_set` (`platform/names.ts::PLATFORM_READ_FUNCTIONS`), зі згенерованих —
лише ті, що читають. Виняток — перший оператор функції з `check`: `PERFORM` запобіжника
`rights_require` чи `rights_require_scope` (спека декларацій §5.2).

| Відмова | Код |
| --- | --- |
| інша функція `simetra` чи згенерована | `sql.platform-function-call` |
| дослівна функція множини напряму, а не через `rights_scope_set`: закріплення додає обгортка (без видів скоупу її немає, і виклик відмовить застосування плану) | `sql.scope-set-direct-call` |
| те саме в боргу поза досяжним агентом; у досяжному винятку немає | попередження `sql.debt-scope-set-call` |
| вираз (подання, політика, агрегат, тригер, `DEFAULT` домену, вираз прийнятої таблиці) кличе не вбудовану з переліку, не функцію моделі за `схема.ім'я` і не `PROVIDER_EXPRESSION_FUNCTIONS`; сюди ж `set_config` і `SFUNC = f` без схеми | `sql.expression-call-not-allowed` |
| функція сесії Supabase (`auth.uid`, `auth.jwt`, `auth.role`) | `sql.provider-function-foreign` |
| політика кличе `current_user_id()` не підзапитом `(select …)` | `sql.bare-current-user` |

- Досяжне агентом — замикання від голів, таблиць, які пишуть ядра, і цілей
  `Ref`, які читає перевірка посилання, крізь політики, тригери, домени, вирази
  метаданих, тіла й каскадні FK (`heads.ts::checkAgentReach`).
- Збіг з функцією моделі рятує виклик лише в схемі застосунку: у схемі провайдера
  Postgres може обрати чуже перевантаження.

### Голови

Голова — функція модуля виду, обробник, функція множини, значень виміру чи політики,
блок запиту рухів. Відмова — `sql.head-not-allowed` (`heads.ts::checkHeads`).

| Що | Правило |
| --- | --- |
| обробник | `plpgsql` з порожнім `search_path`: `SELECT … INTO`, `PERFORM` одного `SELECT`, галуження, цикли, `RAISE`, присвоєння `NEW`; без DML, `EXECUTE`, `CALL`, `SET`, курсорів і `ASSERT` (`HANDLER_STATEMENTS`). Поза оболонкою — `subscription.handler-not-closed` |
| обробник таблиці провайдера | рядка не змінює: платформа переносить його в «Користувачі» |
| решта голів і їхні ланки — функції-запити | `LANGUAGE sql`, порожній `search_path`, рядкове тіло з одного `SELECT` без `INTO`, DML і блокувань (`queryFunctionProblems`) |
| відношення | кваліфіковані таблиці видів, `CustomTable` і подання під тим самим правилом; дослівні політики прочитаних таблиць судяться так само |
| виклики | функції-запити моделі, функції платформи й згенеровані, що читають, і `HEAD_BUILTINS` |
| стан сесії | лише `request.jwt.claims` за точною назвою |
| `CHECK` кожного домену | те саме правило, бо голова виконує його приведенням: `sql.domain-check-not-allowed` |

## `search_path` і динамічний текст

Захищені налаштування (`PROTECTED_SESSION_SETTINGS`) — `simetra.*`, `request.jwt.*`,
`role`, `session_authorization`, `session_replication_role`, `search_path`.

| Відмова | Код |
| --- | --- |
| запис захищеного, навіть локальний: `set_config` (і з нелітеральним іменем), `SET`, `RESET`, `RESET ALL`, опція функції, запис у `pg_settings` чи подання над ним, літеральний `EXECUTE`, `DO`. Опція `SET search_path` функції — запис, лише коли називає `simetra` чи `FROM CURRENT` | `sql.command-context-write` |
| те саме в боргу, крім `simetra.*`, `session_replication_role`, `search_path`, `RESET ALL` і `pg_settings`: там лишається помилка | попередження `sql.debt-session-write` |
| нелітеральний `EXECUTE` у тілі | `sql.function-body-statement`; в оболонці — `sql.closed-shell`, в обробнику — `subscription.handler-not-closed` |
| функція множини, значень виміру чи політики не фіксує котрогось із `PINNED_SESSION_SETTINGS` у точному значенні | `sql.head-settings` |
| ланка голови має опцію `SET`, крім `search_path` і `PINNED_SESSION_SETTINGS` у точних значеннях | `sql.head-not-allowed` |
| окремий `ALTER FUNCTION` на голову, її ланку, задекларовану чи не створену застосунком функцію: оболонку задає лише `CREATE` | `sql.function-settings-shell` |
| виклик, що виконує текст SQL: вбудована на зразок `query_to_xml` і `ts_stat`, функція провайдера поза переліком, невідома кваліфікована (`command-context.ts::sqlTextCall`); без порожнього `search_path` і в `DEFAULT` параметра — ще й кожна некваліфікована не вбудована, навіть з іменем функції моделі | `sql.function-body-statement` (`dynamicText`) |

## Definer-функції

| Одиниця | Код |
| --- | --- |
| definer-функція чи процедура без декларації, яку може виконати роль API чи роль команд (і через `PUBLIC`), хоч би що читала; агрегат над definer-складовою, навіть задекларованою. Крім форм платформи, тригерних функцій і функцій модуля виду (`definer-reads.ts::checkDefinerReads`) | `sql.definer-caller-unchecked` |
| подання без `security_invoker`, матеріалізоване подання, задекларована definer-функція з викликачем `user` чи `command`, недекларована definer-функція, відкрита поіменно лише зовнішній ролі, — над таблицею під RLS: читають від власника | попередження `sql.definer-reads-rls` |
| definer-функція, яку кличе дослівна політика, поза формою функції політики (спека декларацій §5.8) | `sql.policy-helper-correlated` |

## Привілеї й типові привілеї

Права на об'єкт застосунку оголошує застосунок, права на об'єкт платформи виводить
платформа ([ADR-0160](../adr/0160-external-writer-outside-project.md)). ACL об'єктів
платформи, для ролей API і решти, веде лише генератор
([ADR-0012](../adr/0012-revoke-all-explicit-grants-in-desired-state.md)).

| Відмова | Код чи форма |
| --- | --- |
| дослівний грант на об'єкт з грантами генератора. Виняток — поіменний `EXECUTE` зовнішній ролі на задекларовану функцію з викликачем `user` і `check` (`function-execute.ts::generatedGrantConflicts`) | лише `sql.generated-grant` |
| грант `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `TRIGGER` чи `ALL`, зокрема поколонковий, на іншу ціль Правила 1 будь-якій ролі, крім власника | `grant` |
| типові привілеї (`GRANT`; `REVOKE` лише звужує) на `TABLES`, `SEQUENCES`, `TYPES`, `SCHEMAS`: глобальні (досягають `simetra`), з `WITH GRANT OPTION` або `IN SCHEMA` отримувачу поза ролями API | `defaultPrivileges` |
| типові привілеї на `FUNCTIONS` чи `ROUTINES`: `EXECUTE` виводить платформа | лише `sql.default-privileges-execute` |

Отримувача поза ролями API дозволено, лише коли `FOR ROLE` називає рівно його, або
`FOR ROLE` немає, а всі отримувачі — власник чи ролі API. `CURRENT_USER`,
`SESSION_USER` і `CURRENT_ROLE` — завжди інша роль.

Ролі `simetra_files` і `simetra_signal_consumer` декларація застосунку не адресує:
їхні гранти пише власний генератор платформи (`PLATFORM_ROLES_NOT_PURPOSES`). Функції
сховища виконує лише `simetra_files`; виняток — `storage_headroom`, яку кличе роль
запиту користувача (`buildStorageUnits`,
`packages/simetra/src/compiler/platform/storage.ts`). Ролі
входу платформи (`PLATFORM_LOGIN_ROLES`) гранту згенерованого SQL не отримують: тип
отримувача `GrantPurpose` їх не має. Дослівний грант таким ролям — не
оголошення зовнішньої ролі, а борг чи відмова (`external-roles.ts::isExternalRole`).

**Зовнішня роль** — іменована роль поза платформою. Форму її грантів судить
`debt.ts::declaredGrant` (спека П2 §8.6). Генератор дає їй сам:

- `EXECUTE` на функцію політики, коли роль стоїть у `TO` політики-викликача й
  проходить ті самі докази читання, що й роль запиту
  (`policy-functions.ts::callerPurposes`);
- `USAGE` схеми `simetra` і `EXECUTE` на `current_user_id()`, коли політика з цією
  роллю в `TO` кличе її прямо (`external-session-units.ts`).

Claims така роль ставить сама, тож це рівень довіри рантайму, а не межа прав.

## Послідовності

- `setval` і `nextval` над послідовністю `simetra` чи з нелітеральним аргументом —
  форма `sequence` Правила 1.
- Ім'я послідовності без схеми в `setval`, `nextval`, `currval` і в гранті `USAGE`,
  `UPDATE` чи `ALL` (`ON SEQUENCE` і `ON TABLE`) — помилка Правила 1: шлях сесії може
  вести в `simetra`.
- Вираз кличе `nextval` лише в `DEFAULT` колонки прийнятої таблиці над послідовністю
  моделі (`modelSequenceDefault`).

## Розширення

`CREATE EXTENSION` — лише в боргу й зі `SCHEMA` зі схем провайдера
(`PROVIDER_SCHEMAS`), інакше `sql.debt-extension-schema`: функція розширення в схемі
застосунку перевантажила б функцію моделі. Виправлення —
`ALTER EXTENSION … SET SCHEMA`. Стандарт змінюється — #316.

## Інваріанти

- Таблицю виду пише лише платформа: ядро команд, названі definer-шляхи, тригери, а
  під мігратором — застосування й обслуговування.
- Контекст команди ставлять рантайм і названі definer-функції платформи; claims і
  роль поза рантаймом пише хіба борг.
- Нерозбірна частина тіла чи нерозв'язане ім'я — відмова, а не пропуск.

## Відомі обмеження

- Вбудовані, що називають відношення текстом (`has_table_privilege`, `to_regclass`),
  заборонено лише голові; тіла функцій і вирази їх кличуть.
- Голова читає сирі claims повз `current_user_id()` і дійсність користувача (#703).
- Одне тіло функції дає одну відмову за компіляцію: наступну видно після виправлення
  першої (`function-body.ts::checkFunctionBodies`).
- Прямий запис імпорту чи мігратора запускає і тригери поведінки: режиму
  `simetra.write_mode` немає ([Команда сервера](server-command.md) «Відомі
  обмеження»).
- Порядок операторів не моделюється: грант перемагає пізніше відкликання.
- `set_config` з нелітеральним іменем у боргу — лише попередження
  `sql.debt-session-write`, хоча ім'я може
  вести в `simetra.*` (#1044).
- Тіло звичайної функції може кликати вбудовані, що читають файли сервера чи
  керують ним; дозвіл на них дає сам Postgres, і власник застосунку його не має.
