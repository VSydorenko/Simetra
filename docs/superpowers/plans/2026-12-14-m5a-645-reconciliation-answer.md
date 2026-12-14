# План #645: спосіб звірки у відповіді `run` — доказ черги ключа для `beforeWrite`

- **Статус:** прийнято `client-data-architect` (Р-645-5 затверджено).
- **Issue:** #645 (віха М5a). Гілка `issue-645-beforewrite-flag`.
- **Якорі після інших блоків:** ПМ2 (#708, сесія `m9-pm2`) змінює `model/runtime/envelope.ts` (предикат «без рядка» стає таблицею дія → умова). Перед задачею 5 — `git merge origin/main`; логіку «без рядка» не чіпати.
- **Лише CI:** рівень `db` (профіль `ci: true`) — задача 3 запускає свій DB-кейс лише в CI. Локально — `run-tests unit --filter <файл>`, наприкінці `run-tests unit --changed`. Жодна задача не закінчується повним локальним прогоном.
- **Заборони:** не зупиняти спільний стек; не застосовувати SQL до живої бази.

## Мета / Архітектура / Спека

**Мета.** Наступник шляху версії (`markDeletion`, `update` без `baseValues`) позаду `update` з `baseValues` на об'єкті з `beforeWrite` успадковує версію відповіді попередника, а не дістає хибний серверний `conflict`.

**Архітектура.** Як сервер судив `update` (за версією чи за полями), знає лише T3: `prepareInput` (`server/phase.ts`) обчислює `PreparedOperation.reconciliation` з `objectModules`. Цей факт іде без змін далі: `CommandResult` → дріт `run` → результат ядра T4 → запис журналу. Форма 1 доказу (`inherit` в `data/store/overlay.ts`) приймає попередника з `baseValues`, якого сервер судив за версією. Клієнтський каталог не змінюється. Рішення архітекторки — варіант Б (відповідь на розвилку 14.12).

**Спека.** П4-B §7.1 («Черга ключа», «Конфлікт»), §10; П4 §6.9 («Хуки й CAS за полями»), §6.4 (результат); спека «Документ» §5.3 (вид звірки); ADR-0096.

## Глобальні обмеження

- Контракт записувача (`DataWriter`), стан спроби й хуки — без змін. Повтор версійного шляху (`rebase` на відмову `version`) — без змін.
- Без шимів сумісності: поле дроту обов'язкове.
- Джерело факту — лише `PreparedOperation.reconciliation`. Друге обчислення з `objectModules` (у `data-handler`, T4 чи тестовому фейку поза його ініціалізацією) заборонене.
- Подія `EventSubscription` `beforeWrite` (`compiler/subscription-units.ts`) — не джерело.
- Наявні тести лишаються зеленими. Тест, що міняє очікування, — лише той, що утверджував відоме обмеження #645; кожен такий — рядок у тілі PR.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-645-1 | Тип `Reconciliation` (`"fields" \| "version"`) переїжджає з `server/batch-version.ts` у T0 (`model/runtime/envelope.ts`, zod-схема + `z.infer`). T3 і T4 імпортують його звідти. | П4 §6.4 — перелік контрактів T0 |
| Р-645-2 | `CommandResult` (T0 `model/runtime/result.ts`) і `wireRunResultSchema` отримують обов'язкове поле `reconciliation`: масив за позиціями операцій. Позиція `update` — `"fields"` чи `"version"`, позиція будь-якої іншої дії — `null`. `wireRunResultFor` відмовляє, коли довжина не дорівнює числу операцій, на позиції `update` стоїть `null` або на позиції іншої дії — значення. Поле не урізається бюджетом відповіді (`fitRunResult`), як `changes`. | П4 §6.4, §6.9; П4-B §4.5 (форма результату `run`) |
| Р-645-3 | T3 бере значення лише з `PreparedOperation.reconciliation` (`server/transaction.ts` збирає його поряд з `rows`). `update` без `expectedValues` — `"version"`. | П4 §6.9 |
| Р-645-4 | Форма 1 доказу (`inherit`): попередник з `baseValues` доводить базу, коли сервер судив його `"version"`. Попередник `"fields"` не доводить, як і тепер. Решта умов доказу не змінюється: `ok`, `writtenVersion`, слав саме версію, яку бачив викликач наступника (`attempt.version`; після `rebase` — версія перечитаного рядка, тож доказу немає). | П4-B §7.1 «Черга ключа» |
| Р-645-5 (на затвердження) | Ланцюг через попередників з `baseValues`. Базу ланцюга запису B з `baseValues` рахують лише після осідання B (у `inherit` наступника чи в `commit` осідання), ніколи на старті B: `attempt.version` змінюють старт, перечитування й `rebase`. Умова: B осів `ok`, суджений `"version"`, і остаточна `attempt.version` B дорівнює `writtenVersion` найближчого нескасованого попередника P, який сам осів `ok` з доказом (P з `baseValues` — за цим самим правилом; P шляху версії — за чинним). Тоді база ланцюга B = база ланцюга P, інакше B доводить лише власну `attempt.version` (Р-645-4). Перевірка `nearest.attempt.version === nearest.expectedVersion` в `inherit` для попередника з `baseValues` замінюється цим правилом. Без Р-645-5 автозбереження «`update`(base) → `update`(base) → `markDeletion`» лишає хибний `conflict`. Альтернатива — рядок відомого обмеження з окремим issue. | П4-B §7.1 «Черга ключа» (ланцюг) |
| Р-645-6 | Модель журналу: оракул (`journal-model.ts` `inheritedVersion`) бере `beforeWrite` з налаштування фейку (`FakeSourceInit.beforeWrite`), а не з відповіді, і моделює доказ (з ланцюгом Р-645-5, якщо затверджено) з історії прогону (`sent`, `runVersion`), а не з полів журналу ядра. Генератор не змінюється: кожен крок `write`/`mark` іде в `TASK`, а `beforeWrite` вже обирається на прогін (`fc.boolean()`), тож прогони несуть обидва види об'єктів. Лічильники `writeCounters`, кожен `> 0` у закріпленому прогоні профілю запису: (а) доказ прийнято над попередником з `baseValues` у прогоні з `beforeWrite`; (б) доказ відмовлено над попередником з `baseValues` без `beforeWrite`, що осів `ok` і слав версію, рівну `expectedVersion` наступника; (в) доказ через ланцюг Р-645-5. | немає |
| Р-645-7 | Стара вкладка T4 після оновлення платформи побачить нове поле як дефект сервера, а не `stale-client`. Це загальна прогалина еволюції дроту (#780), а не #645. Окремого механізму в #645 немає; у П4-B §10 — рядок відомого обмеження з посиланням на #780. | П4-B §10 |

## Інтерфейси

- **T0 → T3, T4:** `reconciliationSchema` і `Reconciliation`; `CommandResult.reconciliation: (Reconciliation | null)[]`; `wireRunResultSchema.reconciliation` з тією самою формою; позиційна перевірка в `wireRunResultFor`.
- **T3 пише:** `server/transaction.ts` (результат спроби), `server/data-handler.ts` (дріт), `server/response-budget.ts` (`WireRunResult`, `fitRunResult` — поле проходить як є).
- **T4 читає:** `data/store/source.ts` `decodeRun` → результат ядра (`CoreRunResult`) → запис журналу в `overlay.ts` (поряд з `writtenVersion`) → `inherit`.
- **Тестовий фейк:** `data/store/testing/fake-source.ts` віддає поле з тієї самої множини `beforeWrite`, з якої вже вирішує звірку (одне місце у фейку).
- **MCP (`server/agent/tools.ts`):** результат `run` проходить як є; окремої обробки немає.

## Механізми блоку

| Концепт | Наявний механізм | Запит orient | Новий → задача |
| --- | --- | --- | --- |
| Спосіб звірки `update` (поля чи версія) | `server/phase.ts:prepareInput` → `PreparedOperation.reconciliation`; тип `Reconciliation` переїхав з `server/batch-version.ts` у T0 `model/runtime/envelope.ts`. Споживачі, що лише читають: `server/batch-version.ts` (ланцюг версій пакета), `server/transaction.ts` (результат). Тестовий фейк `data/store/testing/fake-source.ts` імітує сервер зі своєї множини `beforeWrite` — тестовий двійник, не друге джерело продукту. | `orient Reconciliation`; `git grep objectModules\[` — одне місце обчислення (`phase.ts`) | не новий; перенесення типу — задача 1, поле відповіді — задачі 1–2 |
| Доказ бази черги ключа (форма 1, ланцюг) | `data/store/overlay.ts:inherit` (П4-B §7.1 «Черга ключа») | `orient inherit` — один викликач `begin()` | не новий; розширення правилом Р-645-4/5 — задача 4 |
| Перевірка позиції результату `run` | `model/runtime/envelope.ts:wireRunResultFor` (сюди ж «без рядка» з ПМ2, #708) | `orient wireRunResultFor` — викликачі `data/store/source.ts`, `server/data-handler.ts` | не новий; позиція `reconciliation` — задача 1 |
| Оракул моделі журналу (доказ версії) | `data/store/__tests__/journal-model.ts:inheritedVersion` | `orient inheritedVersion` — викликачі `judgeRun`, `judgeSettled` | не новий; правило й лічильники — задача 5 |

Нових концептів немає.

## Інваріанти безпеки

Тихий перезапис чужої зміни — клас «втрата даних», строгість повна.

| Інваріант | Тест, що червоніє на дефекті | Мутація |
| --- | --- | --- |
| І-1. Попередник з `baseValues`, суджений за полями, версії не доводить: наступник шле версію викликача. | Тест черги T4: об'єкт без `beforeWrite`, `update`(base) осів `ok`, між версією викликача й відповіддю — чужа зміна іншого поля; `markDeletion` шле версію викликача й дістає `conflict`. Плюс модель журналу (прогони без `beforeWrite`). | `inherit` ігнорує `reconciliation` і приймає будь-якого попередника з `baseValues`. |
| І-2. Сервер повідомляє `"version"` лише тоді, коли справді судив за версією. | Unit T3 (`phase.test.ts` чи `data-handler.test.ts`): `update` з `expectedValues` без `beforeWrite` → `"fields"`; з `beforeWrite` → `"version"`; без `expectedValues` → `"version"`. DB-кейс задачі 3: те саме через `runtime.run`. | `reconciliation` у результаті — стала `"version"`. |
| І-3. Позиція поля відповідає операції. | Тест схеми: `null` на позиції `update`, значення на позиції іншої дії, інша довжина, відсутнє поле — відмова розбору. | `wireRunResultFor` не перевіряє позицію. |
| І-4. Доказ після `rebase` не виникає. | Тест черги T4: `update`(base) на `beforeWrite` дістав `version`, `rebase`, `ok` з новою версією; наступник шле версію викликача. Те саме в ланцюгу Р-645-5: P `ok` → B (base) з чужим записом між ними, `rebase`, `ok` → `markDeletion` шле версію викликача. | `inherit` бере `expectedVersion` запису замість `attempt.version`; база ланцюга B рахується на старті B, до `rebase`. |
| І-5 (з Р-645-5). Ланка ланцюга, суджена `"fields"` чи з `attempt.version` ≠ `writtenVersion` попередника, доказу не продовжує. | Тест черги T4: `update`(base, без `beforeWrite`) → `update`(base) → `markDeletion` з чужою зміною між ланками; `markDeletion` шле версію викликача й дістає `conflict`. Модель — лічильник (в) і прогони без `beforeWrite`. | Ланцюг не перевіряє `reconciliation` чи `attempt.version` ланки. |

## Задачі

### Задача 0 — Звірка якорів і поправки спек

- **Файли:** план; П4 §6.4, §6.9; П4-B §4.5, §7.1, §10; спека «Документ» §5.3 за потреби
- **Готово, коли:** `orient --plan` і `doc anchors` без розбіжностей. Поправки: П4 §6.9 — сервер повідомляє спосіб звірки у відповіді `run`, речення «клієнт його не знає й не потребує» переписане; П4-B §7.1 — форма 1 доказу за Р-645-4 (і Р-645-5, якщо затверджено), прибрані рядок «до #645 …» і «клієнтський каталог `beforeWrite` не знає»; речення про «одну повторну спробу версійного шляху» лишає поведінку, але виправляє причину; П4-B §10 — рядок Р-645-7 з #780. Р-645-6: записано, чи профіль пише в кілька об'єктів.
- **Після:** —
- **Перевірка:** `doc anchors && doc lint`

### Задача 1 — Контракт T0

- **Файли:** `model/runtime/envelope.ts`, `model/runtime/result.ts`, `server/batch-version.ts` (імпорт типу)
- **Готово, коли:** Схема й тип за Р-645-1, Р-645-2; тести схеми за І-3.
- **Після:** 0
- **Перевірка:** `run-tests unit --filter envelope`

### Задача 2 — Сервер пише поле

- **Файли:** `server/transaction.ts`, `server/data-handler.ts`, `server/response-budget.ts`
- **Готово, коли:** Результат несе `reconciliation` з `PreparedOperation`; дріт його передає й не урізає; unit-тести за І-2.
- **Після:** 1
- **Перевірка:** `run-tests unit --filter data-handler` і `--filter phase`

### Задача 3 — DB-кейс сервера

- **Файли:** наявний DB-тест designer з `objectModules` (напр. `designer/src/__tests__/posting-runtime.db.test.ts`)
- **Готово, коли:** `runtime.run`: `update` з `expectedValues` на об'єкті з `beforeWrite` → `"version"`, без нього → `"fields"`.
- **Після:** 2
- **Перевірка:** лише CI (`db`)

### Задача 4 — Фейк і T4 читає поле

- **Файли:** `data/store/testing/fake-source.ts`, `data/store/source.ts`, `data/store/overlay.ts`
- **Готово, коли:** Фейк віддає поле; `decodeRun` передає його; запис журналу тримає спосіб звірки; `inherit` за Р-645-4 (і Р-645-5). Тест черги з issue: `update` з `baseValues` на об'єкті з `beforeWrite`, потім `markDeletion` — без `conflict`, `markDeletion` шле `writtenVersion` попередника. Тести І-1, І-4, І-5. Коментарі `overlay.ts` про «клієнт не знає `beforeWrite`» виправлені. Мутація І-1 червонить тест черги (перевірено, рядок у PR).
- **Після:** 1
- **Перевірка:** `run-tests unit --filter overlay` і `--filter fake-source`

### Задача 5 — Модель журналу

- **Файли:** `data/store/__tests__/journal-model.ts`, `data/store/__tests__/model.test.ts`
- **Готово, коли:** Оракул і лічильники (а)–(г) за Р-645-6 і рядком під таблицею; закріплений прогін профілю запису утверджує кожен `> 0`. Мутації І-1, І-4 і І-5 червонять закріплений прогін (перевірено, рядок у PR). Перед задачею — `git merge origin/main`.
- **Після:** 4
- **Перевірка:** `run-tests unit --filter model`

- **Обов'язково (рішення архітекторки):** Лічильник (г): ланка з `baseValues`, суджена `version`, перша спроба слала `writtenVersion` попередника, після `rebase` — іншу версію, і наступник слав версію викликача; `> 0` у закріпленому прогоні.

### Задача 6 — Фінал

- **Файли:** —
- **Готово, коли:** `run-tests unit --changed` зелений; фінальне рев'ю (лінзи «data-layer», «чесність тестів», Opus); PR `pr-gate open --draft` з `Closes #645`.
- **Після:** 5
- **Перевірка:** `run-tests unit --changed`


## Перевірка оновлення платформи (результат задачі 0)

Запит несе лише `kernels` (`kernelHashOf` — хеш форми ядра операцій, `compiler/runtime-catalog.ts`); `serverHash` — `snapshotHash` метаданих (`modelHash`, `compiler/canonical.ts`) без `PLATFORM_VERSION`. Отже, стара збірка T4 після оновлення платформи не дістає `stale-client` — випадок (б): issue #780, у #645 лише рядок П4-B §10.

## Задачі власника

немає

## Підсумок аудиту

Раунд 1 (Opus): лінза «план проти спеки й коду» з «ідентифікаторами рішень» і лінза «оракул без хибного зеленого». Знайдено три major, усі виправлено в плані. Перша: база ланцюга Р-645-5 рахувалась на старті й переживала `rebase` (тихий перезапис), і ланцюг не мав бази індукції. Друга: модель не мала постійних лічильників доказу. Третя: ланцюг не мав інваріанта й мутації (додано І-5). Спростовано нічого; підтверджено: Р-645-4 коректна (`callOf` бере звірку з того самого `op.reconciliation`), T4 шле одну операцію на `run`, `CommandResult` збирається в одному місці, `rebase` оновлює `attempt.version`. Раунд 2 (Opus, лише діф правок, бо major на втраті даних): 0 blocker, 0 major, одна minor — нотатка виконавцю про лічильник (г). Codex не запускався: безпекових major у правах чи сесіях немає. Підсумок: 0 blocker, 0 безпекових major.
