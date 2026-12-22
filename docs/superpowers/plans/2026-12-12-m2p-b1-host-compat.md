# План: М2p Б1 «Суд сумісності каталогу» (#693)

## Заголовок

- Статус: чернетка на прийняття. Приймає — головна архітекторка (`chief-architect`);
  рецензія зони П4/П4-B — m4-sk-architect, `apply`/marker — m6-architect.
- Якорі після чужої роботи: немає. #688 (#679) злито — база `schema/apply/execute.ts`.
  Б2–Б4, #696, #704 — поза обсягом; їхніх файлів план не чіпає.
- Спільні ресурси: стек postgres пулу — лише через `run-tests db`; об'єкти тестів
  — через хелпери run-tag; чужих об'єктів стека не чіпати. Нових кластерних
  об'єктів (ролей, розширень) блок не додає: функція стану й колонка marker
  живуть у базі застосунку й з'являються через `apply` чи `renderApplyState` тесту.
- Лише CI: усі рівні профілю мають `ci: true` (`unit`, `db`, `db-supabase`, `e2e`).
  Локально — лише цільові форми задач; повних рівнів у кінці блоку немає.
  Профіль `supabase` заморожено (ADR-0117): нових `*.supabase.db.test.ts` немає;
  наявні правляться лише тоді, коли їх ламає зміна marker.

## Мета / Архітектура / Спека

**Мета.** Хост стартує, поки його каталог рантайму сумісний із застосованим:
розширювальний `apply` (нова необов'язкова колонка власного об'єкта, колонка чи
таблиця `CustomTable`) не зупиняє старт хоста зі старим каталогом; несумісна
зміна (новий обов'язковий реквізит, змінений реквізит, інша версія платформи)
відмовляє старту з причиною й місцем. `plan`/`apply` звітують, чи лишаються
сумісними хости з каталогом попереднього застосування.

**Архітектура.** Один суддя — чиста функція T0 `judgeCatalogCompatibility(host, applied)`
з таблицею правил розділів. Два споживачі: T3 на старті (`createCommandRuntime`
читає застосований каталог функцією `simetra.applied_runtime_catalog()` під
`simetra_command`) і T2 у `plan` (каталог marker «до» проти каталогу моделі
«після» → `hostCompatibility` артефакту). Одне джерело застосованого каталогу:
`buildRuntimeCatalog(model)` моделі `toHash`, яке `apply` пише в нову колонку
marker `runtime_catalog`. `PLATFORM_VERSION` переходить у T0 і стає полем
`platformVersion` каталогу рантайму.

**Спека.** М2p `docs/superpowers/specs/2026-12-11-m2p-host-compatibility-design.md`
§3 (рядок Б1), §4, §5.1, §6; П4 `13a014d4c:docs/superpowers/specs/2026-10-26-p4-runtime-design.md` §6.3 (суд,
таблиця правил, причини), §6.10, §6.15; П4-B `23821e1c7:docs/superpowers/specs/2026-11-05-p4-b-client-data-design.md`
Рд12, §10; системна схема `2026-10-07-system-schema-users-design.md` §3;
платформна §6.1, §7; ADR-0159 (частково замінює ADR-0066).

## Глобальні обмеження

- Шиму немає (AGENTS.md п. 5): marker без каталогу й база без функції — відмова
  старту з підказкою «застосуйте ще раз»; `APPLY_STATE_FORMAT` не росте.
- `serverHash` на дроті, клієнтський каталог, T4 — без змін (Р-4 серії).
  Оракул: після `pnpm generate` `client-catalog.json` шаблону має порожній diff, а
  `kernelHash` кожного об'єкта той самий.
- `applied_snapshot_hash()` і повна звірка лишаються для `runRightsMaintenance`,
  промоції, дрейфу й `prepareRunTemplate` (кличуть власник чи адмін, не роль команд).
- `pnpm generate` (шаблон, `packages/create-simetra-app/template`) — у тій самій
  задачі, що змінює форму каталогу; `generated-fresh.test.ts` тримає це в CI.
- Тексти діагностик і помилок — англійською; коментарі — українською, «чому».
- Тести — скіл `writing-tests` до задачі з тестами; правило кожної мутації
  перевіряється червоним прогоном до відкату мутації.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-Б1-1 | Підпис судді: `judgeCatalogCompatibility(host: unknown, applied: unknown)`; обидва боки розбирає `runtimeCatalogSchema`; бік, що не розбирається, — `incompatible` з `section: "format"`. Результат `{ status: "compatible" } \| { status: "incompatible"; section: keyof RuntimeCatalog; id?: string }`, перша несумісність у порядку таблиці правил. Причина: у T3 невідомої форми може бути застосований каталог, у `plan` — каталог marker «до» (бік хоста); одна сигнатура обслуговує обидва напрямки. | none (П4 §6.3 уже: розбір схемою, `format`) |
| Р-Б1-2 | `PLATFORM_VERSION` — новий окремий модуль T0 `model/runtime/platform-version.ts`, експорт із `simetra/model`; реекспорт із `simetra/schema` і `schema/apply/version.ts` видаляються (без шиму), усі імпорти — на `simetra/model`. `VERSION_FILE` у `scripts/release/prepare-prerelease.mts` — новий шлях; тест рівності з `package.json` переїжджає в T0. | none (М2p §3 рядок Б1) |
| Р-Б1-3 | Застосований каталог — одне джерело: `buildRuntimeCatalog(model)` моделі `toHash`. `executePlan` отримує його опцією `runtimeCatalog` поруч зі `snapshot` (`ExecuteBase`); кожен виклик `executePlan` (`apply`, `rehearse`, `proof`, тести) передає його тим самим шляхом, що й `snapshot`. Той самий виклик дає бік «після» звіту `plan`. | none |
| Р-Б1-4 | **На прийняття архітекторки (зона m6).** `plan` повертає `unchanged` лише тоді, коли, крім наявних умов, застосований каталог marker канонічно дорівнює `buildRuntimeCatalog(model)`; інакше — план без кроків, що переписує стан. Причина: оновлення платформи без зміни SQL і моделі (той самий `toHash`, нуль дій) інакше лишило б у marker старий `platformVersion`, і нові хости не стартували б ніколи — `apply` казав би «нічого застосовувати». Прецедент плану з нулем кроків — дрейф без кроків. Мутація: прибрати умову — тест «та сама модель, інша `PLATFORM_VERSION`» дає `unchanged`, червоний. | П4 §6.3 — один рядок про запис каталогу в marker (задача 0) |
| Р-Б1-5 | `section` і `id` помилки `command.model-mismatch` — лише в процесі (`CommandError`): `errorToWire` відкидає їх, як `shortage`; `wireCommandErrorSchema` не змінюється. Причина: відмова старту не має рантайму й не йде дротом; Р-4 серії. `reason` — значення `MODEL_MISMATCH_REASONS` T0 (`not-applied`, `catalog-not-recorded`, `incompatible`). | none |
| Р-Б1-6 | `hostCompatibility` — обов'язкове поле артефакту плану (`planArtifactSchema`, обидва місця `stampPlan` у `schema/apply/plan.ts`: звичайний план і план промоції); `PLAN_FORMAT` не росте: артефакт іншої версії платформи `apply` уже відмовляє звіркою `platformVersion` (`designer/src/tools/apply-tools.ts`), а артефакт без поля не розбирається схемою. | none |
| Р-Б1-7 | `readApplyState`: рядок marker без ключа `runtime_catalog` (база до правила) — `runtimeCatalog: null`, не `corrupt`. `MarkerRecord.runtimeCatalog: unknown` (розбирає лише суддя). | none |
| Р-Б1-8 | Текст агента для `command.model-mismatch` (`server/agent/errors.ts`) — один, без гілок за причиною: «The database and the application model are not compatible. Ask the user to apply the metadata or to redeploy the application.» Скіл `simetra-metadata` (`references/agents-over-mcp.md`): відмова — лише після несумісної зміни. | none |
| Р-Б1-9 | Порядок оновлення бази до правила: ціль зі станом старої форми (marker без колонки, без функції) отримує колонку до `CREATE FUNCTION`, тіло якої її читає. Доводить DB-тест рівня двигуна (задача 4). Якщо двигун ставить функцію перед колонкою — розвилка архітекторці (кандидат: тіло `BEGIN ATOMIC`, яке Postgres відстежує як залежність). | none |

## Інтерфейси

| Інтерфейс | Дає | Бере |
| --- | --- | --- |
| `judgeCatalogCompatibility`, таблиця правил, `CatalogCompatibility` (тип результату) — `packages/simetra/src/model/runtime/` | задача 2 | T3 старт (задача 5), T2 `plan` (задача 7), тест еквівалентності (задача 3) |
| `PLATFORM_VERSION` (T0), `RuntimeCatalog.platformVersion`, `RuntimeAttribute.requiredOnPost` (шапка й рядок ТЧ) | задача 1 | компілятор, суддя, marker, артефакт |
| `MODEL_MISMATCH_REASONS`, поля `section`, `id` у `CommandError` | задача 5 | host, MCP над даними |
| колонка `simetra.marker.runtime_catalog jsonb NULL`, `simetra.applied_runtime_catalog()` (`jsonb`: `NULL` без рядка, `{"catalog": null}` без каталогу), `MarkerRecord.runtimeCatalog`, опція `runtimeCatalog` `executePlan` | задача 4 | T3 старт, `plan` |
| `hostCompatibility` артефакту: `{ status: "compatible" } \| { status: "incompatible", section, id? } \| { status: "not-judged", reason: "fresh" \| "catalog-not-recorded" }`; рядок виводу `plan`/`apply` | задача 7 | оператор |

## Інваріанти безпеки

| # | Інваріант | Тест і мутація, що робить його червоним |
| --- | --- | --- |
| І-1 | `applied_runtime_catalog()` виконує лише `simetra_command`; роль команд не читає marker напряму; ролі користувача й аноніма — `42501`. | DB-тест функції стану (обидві форми безпеки схеми: без платформного шару й з ним). Мутація: `executeGrants` з призначенням `user` — червоний. |
| І-2 | `applied_snapshot_hash()` після блоку не виконує `simetra_command` — і на свіжій базі, і на вже застосованій після `apply` (відкликання діє через план). | Той самий DB-тест + перевірка після `apply` бази, застосованої старим рендером. Мутація: лишити `["command"]` — червоний. |
| І-3 | Fail-closed старту: `NULL` (немає рядка чи схеми, `3F000`) — `not-applied`; `{"catalog": null}` чи `42883` — `catalog-not-recorded`; каталог, що не розбирається, — `incompatible`/`format`. Жоден шлях не стартує рантайм без суду. | DB-тести старту на кожну гілку. Мутація: `null`-каталог вважати сумісним — червоний. |
| І-4 | `plan` не каже `compatible` без каталогу «до»: `fresh`, `catalog-not-recorded` — `not-judged`. | Тест звіту `plan`. Мутація: `null` → `compatible` — червоний. |
| І-5 | Напрямок у `plan`: хост = каталог marker «до», застосований = каталог моделі «після». | Тест звіту на парі, де нова модель прибирає об'єкт: правильний напрямок — `incompatible`/`objects`. Мутація: поміняти аргументи місцями — `compatible`, червоний. |
| І-6 | Новий обов'язковий реквізит (`required` шапки, `required` рядка відомої ТЧ, `requiredOnPost` документа — шапки й ТЧ) — `incompatible`/`objects` з id об'єкта; той самий реквізит необов'язковим — `compatible`. | Unit-тести судді. Мутація: прибрати правило — `compatible`, червоний. |
| І-7 | Повнота правил: нове поле верхнього рівня без правила — помилка typecheck (`satisfies Record<keyof RuntimeCatalog, …>`); новий ключ схем об'єкта, реквізиту, ТЧ без правила — червоний тест-сторож; порожній розбір ключів схеми — теж червоний. | Тест-сторож. Мутації: додати ключ у схему без правила; підмінити джерело ключів порожнім. |
| І-8 | Платформна складова: колонка `CustomTable` не змінює `platformVersion` і суддя пропускає пару; інша `platformVersion` — `incompatible`/`platformVersion`. | Unit-тест судді + тест компілятора на парі моделей. Мутація: правило `platformVersion` «не судиться» — червоний. |
| І-9 | Старий хост не обнуляє нову колонку й не видаляє невидимі йому рядки ТЧ (М2p §6). | DB-тест розширення (задача 6): після `update` старим рантаймом значення нової колонки, записане новим, лишається; рядок ТЧ, доданий новим, лишається. |

## Задачі

Вага для оцінки: 1 — стандартна, 2–7 — ризикові, 8 — тривіальна.

### Задача 0. Якорі й поправка спеки

- Файли: цей план; П4 §6.3 (Р-Б1-4: рядок «`plan` переписує marker, коли
  застосований каталог рантайму відрізняється від каталогу моделі, навіть без
  кроків; `unchanged` — лише за рівності»).
- Готово, коли: `orient --plan <план>` і `doc anchors <план>` без розбіжностей;
  поправку П4 §6.3 закомічено разом із задачею 4 (вона реалізує Р-Б1-4).
- Залежність: прийнятий план.
- Перевірка: `doc anchors && doc lint`.

### Задача 1. `PLATFORM_VERSION` у T0, `platformVersion` і `requiredOnPost` каталогу

- Файли: `model/runtime/platform-version.ts` (новий), `model/runtime/catalog.ts`
  (`runtimeCatalogSchema.platformVersion`, `runtimeAttributeSchema.requiredOnPost`
  — `z.literal(true).optional()`, як інші прапорці), `model/runtime/index.ts`;
  `schema/apply/version.ts`, `schema/apply/index.ts` (видалення), усі імпорти
  `PLATFORM_VERSION` (`grep -rn PLATFORM_VERSION packages scripts`);
  `scripts/release/prepare-prerelease.mts` (`VERSION_FILE`); тест рівності версій
  — у `model/runtime/__tests__/`; `compiler/runtime-catalog.ts` (`buildRuntimeCatalog`:
  `platformVersion`; `requiredOnPost` — з тих самих фактів, що контракт проведення:
  `requiredOnPost`/`requiredOnPostSections`, `compiler/contracts.ts`, без другого
  джерела); тести компілятора каталогу; `pnpm generate` шаблону.
- Готово, коли: каталог рантайму несе `platformVersion` = `PLATFORM_VERSION`;
  реквізит документа, обов'язковий при проведенні (шапки й ТЧ), — `requiredOnPost: true`;
  `client-catalog.json` шаблону — порожній diff, `kernelHash` незмінні;
  колонка `CustomTable` не змінює каталог рантайму (тест на парі моделей, І-8);
  `generated-fresh.test.ts` зелений; `version.test` зелений на новому місці.
- Залежність: задача 0.
- Перевірка: `run-tests unit --filter packages/simetra/src/compiler/__tests__/runtime-catalog.test.ts`,
  `run-tests unit --filter packages/create-simetra-app/template/test/generated-fresh.test.ts`,
  потім `run-tests unit --changed`.

### Задача 2. Суддя T0 і таблиця правил

- Файли: `model/runtime/catalog-compatibility.ts` (новий) і його тест у
  `model/runtime/__tests__/`; `model/runtime/index.ts`.
- Що: правила П4 §6.3 (таблиця розділів і правила об'єкта: контракт Рд12 через
  `objectColumns` — вставка, зміна, об'єднання звичайного й лінивого читання,
  переліки ТЧ за id ТЧ; ТЧ за `id`; реквізити за іменем з рівною `column` і
  рівним записом без `insert`/`update`/`load`/`title`/`description`; новий
  реквізит — лише не `required` і не `requiredOnPost`; `constraints` за `name`;
  решта полів рівні без `title`/`description`/`presentation`; `registers` — як у
  таблиці П4 §6.3 до К5b). Таблиця полів верхнього рівня — `satisfies Record<keyof RuntimeCatalog, …>`;
  правила вкладених полів об'єкта, реквізиту, ТЧ — іменовані переліки, типове
  правило — рівність; тест-сторож звіряє їх із ключами `runtimeObjectSchema`,
  `runtimeAttributeSchema`, `runtimeSectionSchema` (І-7).
- Готово, коли: мутаційні тести П4 §6.3 / М2p §5.1 зелені й червоніють на своїх
  мутаціях: зміна типу реквізиту, перейменування реквізиту, нове значення
  перерахування — `incompatible`/`objects` з id; І-6; І-8; нові необов'язкові
  реквізит, ТЧ, об'єкт, роль, обмеження — `compatible`; `snapshotHash` різний —
  `compatible`; каталог, що не розбирається, з будь-якого боку — `format`;
  табличний тест — одна несумісна пара на кожен рядок таблиці П4 §6.3 і кожне
  правило об'єкта (зокрема `provider`, прапорці, `adoptedFacts`, роль і набір
  прав хоста, яких немає в застосованому, `registers`, обмеження за `name`,
  `kernelHash`, звуження кожного переліку) з очікуваними `section` і `id`:
  заміна правила будь-якого рядка на «не судиться» робить тест червоним.
- Залежність: задача 1.
- Перевірка: `run-tests unit --filter packages/simetra/src/model/runtime/__tests__/catalog-compatibility.test.ts`,
  потім `run-tests unit --changed`.

### Задача 3. Тест еквівалентності з `checkCompatibility`

- Файли: новий тест у `packages/simetra/src/server/__tests__/` (T3: суддя T0 і
  звірка T3 доступні разом; ярусні зони не порушуються).
- Що: property-based (`fast-check`, уже залежність `simetra`). Генератор пар
  каталогів, що різняться лише контрактом об'єкта: `kernelHash`, нові
  необов'язкові реквізити шапки й ТЧ, нові ТЧ, зміни `insert`/`update`/`load`
  (зокрема прибирання колонки з переліку). Домен запитів старого каталогу —
  максимальні запити з `objectColumns` кожного об'єкта: `run` з кожною дією
  `operations` усіма колонками вставки (і зміни), ТЧ усіма колонками рядка;
  `read` з фільтром, сортуванням і `include` за кожною колонкою читання. Твердження:
  суддя пропускає пару ⇔ кожен такий запит проходить `checkCompatibility` проти
  індексу нового каталогу.
- Готово, коли: тест зелений; кожна з мутацій судді робить його червоним окремо:
  не судиться підмножина вставки шапки, зміни шапки, вставки ТЧ; не судиться
  рівність `kernelHash` (напрям «суддя пропускає, запит падає»); `load` судиться
  рівністю (напрям «суддя відмовляє, запит проходить»). Сторожі прогону: кожна
  пара має хоч один запит; прогін бачив і `compatible`, і `incompatible` пари.
- Залежність: задача 2.
- Перевірка: `run-tests unit --filter <новий файл>`.

### Задача 4. Стан застосування: колонка, функція, запис, відкликання

- Файли: `schema/apply/state.ts` (`renderApplyState`: колонка `runtime_catalog jsonb`
  без `NOT NULL`; функція `applied_runtime_catalog()` — `LANGUAGE sql STABLE SECURITY DEFINER`,
  `SET search_path = ''`, тіло `jsonb_build_object('catalog', runtime_catalog)` з
  marker, `executeGrants(…, ["command"], …)`; `applied_snapshot_hash()` —
  `executeGrants(…, [], …)`; ключ нової функції в `STATE_FUNCTION_KEYS`;
  `MarkerRecord`, `readApplyState` (Р-Б1-7), `ApplyRecord`, `writeApplyStateStatements`);
  ім'я функції — стала поруч із `APPLIED_SNAPSHOT_HASH_FUNCTION_NAME`
  (`model/runtime/core.ts`); `schema/apply/execute.ts` (`ExecuteBase.runtimeCatalog`,
  крок 19); усі виклики `executePlan` (`designer/src/tools/apply-tools.ts` і тести);
  `schema/apply/plan.ts` (умова `unchanged`, Р-Б1-4); П4 §6.3 (задача 0).
- Готово, коли:
  - DB-тест функцій стану (замість `packages/simetra/test/db/applied-snapshot-hash.db.test.ts`,
    обидві форми безпеки схеми): І-1, І-2; `NULL` без рядка, `{"catalog": null}`
    з рядком без каталогу, каталог — з каталогом;
  - DB-тест `apply` (designer): після `apply` marker несе `buildRuntimeCatalog(model)`;
    після повторного `apply` бази, застосованої старим рендером, — каталог записано,
    `applied_snapshot_hash()` ролі команд — `42501`;
  - DB-тест рівня двигуна (Р-Б1-9): ціль зі станом старої форми — план двигуна до
    поточного рендера виконується без помилки;
  - тест `unchanged` (Р-Б1-4) з мутацією;
  - `readApplyState` на marker без колонки — `runtimeCatalog: null`.
- Залежність: задача 1.
- Перевірка: `run-tests db --filter <файл DB-тесту стану>`, `run-tests db --filter packages/designer/src/schema-engine/__tests__/apply-state.db.test.ts`,
  `run-tests unit --filter packages/simetra/src/schema/apply/__tests__/state.test.ts`,
  потім `run-tests unit --changed`.

### Задача 5. Старт рантайму через суддю й міграція тестової обв'язки

- Файли: `server/runtime.ts` (`inspect`: крок читання `applied_runtime_catalog()`
  під `simetra_command` замість `APPLIED_HASH`; `3F000`/`NULL` → `not-applied`,
  `42883`/`{"catalog": null}` → `catalog-not-recorded`; суд після `COMMIT`;
  порт `DatabaseClient` віддає `jsonb` текстом — розбір `JSON.parse` перед судом;
  `mismatch` з `reason`, `section`, `id`, `hashes.applied` = `snapshotHash`
  застосованого каталогу чи `null`); `model/runtime/errors.ts` (`MODEL_MISMATCH_REASONS`,
  поля); `model/runtime/mapping.ts` (`errorToWire`, Р-Б1-5); `server/agent/errors.ts`
  (Р-Б1-8); `designer/src/__tests__/support/db.ts` (`seedMarker` пише й каталог
  рантайму моделі середовища, а при конфлікті оновлює і хеш, і каталог; усі виклики — `grep -rln "seedMarker(" packages`);
  `designer/src/__tests__/command-runtime.db.test.ts` (тест «another applied hash»
  стає: інший `snapshotHash` із сумісним каталогом — старт; несумісний каталог —
  `incompatible`); `designer/src/testing/*` і сценарій пакування — лише якщо їх
  ламає зміна (вони застосовують справжнім `apply`).
- Готово, коли: DB-тести старту на кожну гілку І-3 зелені й червоніють на мутації;
  `incompatible` несе `section` і `id`; помилка в дротовій формі не має `section`/`id`
  (unit-тест `errorToWire`); наявні DB-тести, що створюють рантайм, зелені в CI.
- Залежність: задачі 2, 4.
- Перевірка: `run-tests db --filter packages/designer/src/__tests__/command-runtime.db.test.ts`,
  `run-tests unit --filter packages/simetra/src/server/__tests__/runtime.test.ts`,
  потім `run-tests unit --changed` і `run-tests db --changed`.

### Задача 6. DB-оракул розширення справжнім `plan`/`apply`

- Файли: новий DB-тест у `packages/designer/src/__tests__/` (зразок керування
  `plan`/`apply` інструментами — `apply-lifecycle.db.test.ts`).
- Що: модель А (власний довідник із ТЧ і `CustomTable`) → `apply` → рантайм R1 з
  каталогом А; модель Б = А + нова nullable-колонка реквізиту власного об'єкта +
  колонка й нова таблиця `CustomTable` → `plan`, `apply` (без `seedMarker`).
- Готово, коли: R1 після `apply` Б робить `create`, `update`, `read` і зміну ТЧ;
  новий рантайм із каталогом А стартує; І-9 (значення нової колонки й рядок ТЧ,
  записані рантаймом Б, переживають `update` рантаймом R1); модель В = А + новий
  реквізит `required` → після `apply` В новий рантайм із каталогом А — `incompatible`
  з `objects` і id об'єкта.
- Залежність: задача 5.
- Перевірка: `run-tests db --filter <новий файл>`.

### Задача 7. Звіт сумісності хостів у `plan`/`apply`

- Файли: `schema/apply/artifact.ts` (`hostCompatibility` у типі й `planArtifactSchema`),
  `schema/apply/plan.ts` (обидва `stampPlan`; хост = `MarkerRecord.runtimeCatalog`,
  застосований = `buildRuntimeCatalog(model)`; `status: "fresh"` стану — `not-judged`/`fresh`;
  `runtimeCatalog: null` — `not-judged`/`catalog-not-recorded`);
  `designer/src/tools/apply-tools.ts` (`PlanData`/`ApplyData`) і текстовий вивід
  CLI (рядок «hosts with the catalog of the previous apply: …»; місце рендеру —
  `orient PlanData`).
- Готово, коли: тест `plan` (DB, designer) дає `compatible` на розширенні,
  `incompatible` (section, id) на новому `required` реквізиті, `not-judged`/`fresh`
  на першому застосуванні, `not-judged`/`catalog-not-recorded` на marker без каталогу;
  І-4, І-5 з мутаціями; поле під `planHash` (наявний тест `artifact.test.ts` на
  цілість — з новим полем); `plan` нічого не відмовляє за звітом.
- Залежність: задачі 2, 4.
- Перевірка: `run-tests db --filter <файл тесту звіту>`, `run-tests unit --filter packages/simetra/src/schema/apply/__tests__/artifact.test.ts`,
  потім `run-tests unit --changed`.

### Задача 8. Скіл агента

- Файли: `packages/designer/skills/simetra-metadata/references/agents-over-mcp.md`
  (рядок про `command.model-mismatch`: лише після несумісної зміни; розширення
  без нового обов'язкового реквізиту хоста не зупиняє).
- Готово, коли: `doc anchors && doc lint` зелені.
- Залежність: задача 5.
- Перевірка: `doc anchors && doc lint`.

## Задачі власника

Немає. Рядок власнику через архітекторку (зміна релізу): `prepare-prerelease.mts`
переписує новий `VERSION_FILE`; каталог рантайму шаблону тепер несе версію
платформи, тож коміт підвищення `version` пакетів мусить нести `pnpm generate`
шаблону (`generated-fresh.test.ts` у CI червоніє без нього); пререліз цього не
потребує — сценарій пакування компілює каталог сам.

## Підсумок аудиту

Ризик: питання 1 (гранти `EXECUTE` функцій стану) і 6 (суддя — гейт старту) —
«так». Раунд 1 — три аудитори Opus: «план проти спеки й коду», «безпека й старе
покоління», «гейт не дає хибного зеленого». Знайдено: major (задача 3 —
одна мутація на обидва напрями еквівалентності, правила звуження ТЧ і
`kernelHash` без власної мутації) і minor (задача 2 — немає несумісної пари на
кожен рядок таблиці правил); обидві виправлено в плані. Безпека й план проти
коду — без знахідок; дві примітки виконавцю внесено (текстовий `jsonb` порту,
оновлення каталогу в `seedMarker`). Спростованого немає. Лишається на DB-тестах:
порядок колонки й функції при оновленні (Р-Б1-9) і відкликання гранту на вже
застосованій базі (І-2). 0 blocker, 0 security major — раунду 2 й Codex немає.
