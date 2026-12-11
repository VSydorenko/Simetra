# План «ПМ1. Службові користувачі й провізія» (М9, #707)

## Заголовок

- Статус: на прийняття головною архітекторкою (`chief-architect`); рецензія
  зони прав — m4-sk-architect через неї. Рішення з позначкою «на
  затвердження» — розвилки автора.
- Якорі — на `main` (d09657dd9). Незлита F1 #675 редагує
  `compiler/platform/units.ts`, `compiler/contracts.ts`,
  `runtime-catalog.test.ts`, `invitations-model.test.ts`: текстові конфлікти
  можливі; хто зливає другим, робить `git merge origin/main`.
- Спільні ресурси: DB — лише `run-tests db --filter <файл>` на вільному
  стеку пулу, профіль `postgres`; чужих стеків не зупиняти; DB-тест нічого
  не лишає й іменує об'єкти хелперами run-tag.
- Лише CI: повні рівні `unit`, `db`, `db-supabase`, `e2e` (усі `ci: true`).
  Жодна задача не закінчується повним локальним прогоном. Профіль `supabase`
  заморожено (ADR-0117): нових `*.supabase.db.test.ts` немає, наявні зелені
  в CI.
- Повна строгість (AGENTS.md, принцип 8; ADR-0153): зона прав і SQL. Кожен
  інваріант — тест, який червоніє від названої мутації; мутацію виконавець
  робить на закоміченому дереві й відкочує.
- Поза обсягом: ПМ2–ПМ4, #703, #668; умова виду в людській гілці
  `current_user_id()` (Р-ПМ1-1).

## Мета / Архітектура / Спека

**Мета.** Рядок ПМ1 таблиці блоків спеки принципалів §3 — зміст і «готово,
коли» без змін, з поправками Р-ПМ1-1 і Р-ПМ1-2. Після блоку адміністратор з
`administerRights` створює службового користувача (`machine` чи `system`)
операцією `provisionPrincipal` у `run`: на рівні скоупу — заповнює ним
учасника, що очікує; на глобальному — створює рядок «Користувачів». Інших
шляхів службового користувача в членство й до чужого рівня призначень немає.

**Архітектура.** T0 — значення `userKind`, налаштування `principals`, слово
платформної дії, варіант операції, поле каталогу рантайму. T1 — дві групи.
Завжди (кожен проєкт із «Користувачами» й призначеннями): CHECK
`user_kind`, таблиця `simetra.service_users`, правило членства й правило
рівня в тригері ефектів, умова виду в `everyUser`, лічба `last-full-access`
без службових носіїв. Лише з `principals`: два ядра провізії (`SECURITY
INVOKER`), `simetra.principal_provision` (`SECURITY DEFINER`) і ключ черги
перевірок `principal-provision`. T3 — фаза операції в `run` за зразком
`issueInvitation`.

**Спека.** `docs/superpowers/specs/2026-12-11-m9-principals-design.md` §3
(рядок ПМ1), §4, §5.1, §5.2, §6; ADR-0161. Межа з ПМ2 — частина ключів
§5.3 (замок рядка `simetra.service_users`). Поправлені спеки: системна схема
§4, §6; права Рх7, §7. Ревізія
`docs/research/reviews/principal-rights-paths-review-2026-12.md` §3 —
хребет, який не чіпаємо: суддя ⊆, `fullAccessHolderRows`, режим
обслуговування, актор лише з `simetra.current_user_id()`.

## Глобальні обмеження

- `fullAccessHolderRows` (`compiler/rights/guard-units.ts`) не змінюється:
  виняток службових носіїв — лише спільний предикат Р-ПМ1-3.
- Нових грантів на `simetra.service_users` немає: ні ролям застосунку, ні
  `simetra_command`.
- Сирий ключ, секрет чи службові claims — не в цьому блоці (ПМ2).
- Наявні тести лишаються зеленими без зміни очікувань, крім тих, що
  перелічують значення `userKind`, дії чи операції (вичерпні переліки).

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-ПМ1-1 | Затверджено (chief-architect, m4-sk, 11.12). Умова виду `human`/`agent` у людській гілці `current_user_id()` — у ПМ2, як каже таблиця §3. Безпека проміжного стану: ПМ1 ніде не пише `simetra.identities` для службового користувача (інваріант І14), тож людська гілка його не розв'яже. Службовий актор у DB-тестах ПМ1 — засіяний власником рядок «Користувачів» зі службовим `user_kind`, рядком `simetra.service_users` і рядком `simetra.identities`; сесія — через людську гілку. ПМ1 не чіпає `compiler/platform/units.ts` (F1 #675). | §5.2, перший абзац: умову виду в людській гілці перенести в перелік ПМ2 |
| Р-ПМ1-2 | Затверджено (chief-architect, 11.12). Команди очистки в коді немає (системна схема §6 лише описує її, правило «службового — ніколи» там уже є). ПМ1 її не будує й тесту очистки не має. | §3 рядок ПМ1: прибрати «команда очистки…» зі змісту й «готово, коли»; §5.2 «Деактивація»: правило для майбутньої команди |
| Р-ПМ1-3 | Затверджено (chief-architect з умовами m4-sk, 11.12). Один предикат «дієві не службові носії `fullAccess`» — похідна від `fullAccessHolderRows` з фільтром `user_kind NOT IN ('machine', 'system')` (агент рахується). Його кличуть три перевірки: `last-full-access` (`catalogCheck`, гілка `holders`) і `maintenance.holder-exists` у `restoreGlobalFullAccess` і `tenantFullAccess` (`schema/apply/rights-maintenance.ts`). `fullAccessHolderRows` лишається фактом без винятків. Без цього скоуп, де носій-людина став `invalid`, а лишився службовий носій, оператор не відновить. | спека прав §7 (і §5.2 спеки принципалів): «не службовий носій» замість «носій-людина»; рядок про `holder-exists` |
| Р-ПМ1-4 | Одне слово `provisionPrincipal` у `STANDARD_ACTIONS` і `PLATFORM_ACTIONS` (набір імен); дві сталі `KindAction` з різними ефектами: на довіднику членства — `dml: ["update"]`, заголовок — колонка користувача; на «Користувачах» — `dml: ["insert"]`, заголовок — ключ, найменування, `userKind`. | §5.2 «Платформна дія»: «два `KindAction`, ім'я — у `PLATFORM_ACTIONS`» |
| Р-ПМ1-5 | Глобальний рівень (`p_member IS NULL`) рядка черги `principal-provision` не ставить: набір порожній, суд тривіальний. | none (§5.2 крок 3 — порожній набір) |
| Р-ПМ1-6 | Відкрите запрошення на учаснику, якого провізують: наявний тригер запрошень скасовує його як `filled` із рядком журналу. Поведінку приймаємо, тест її фіксує. | §5.2 «Операція»: один рядок |
| Р-ПМ1-7 | `principals` входить у хеш моделі, як `invitations`: налаштування змінює згенерований SQL. | none |
| Р-ПМ1-8 | Нові перевірки тригера ефектів (правило членства, правило рівня) стоять перед виходом за відсутнім контекстом (`contextLines`); виняток — лише режим обслуговування виразом `maintenanceSql(provider)`. | none (§5.2 це вимагає) |
| Р-ПМ1-9 | **На затвердження.** Рядок результату `run`: рівень скоупу — рядок учасника після заповнення і `Change` `update` довідника членства (клієнт бачить нового користувача); глобальний — рядок `{ id }` без `Change` (рядок «Користувачів» адміністратору не видно, спека §6 «Відомі обмеження»). Задача 0 звіряє з `wireRunResultFor`; розбіжність — розвилка. | §5.2 «Операція»: рядок про результат |
| Р-ПМ1-10 | Агент: `OPERATION_VERBS` — `write`; `agentWriteRefusal` має явну гілку `provisionPrincipal` (контекст не `administerRights`, тож загальна гілка її не ловить); `server/agent/describe.ts` не показує операцію в `operations`/`verbs`. `designer` `data-command` відмовляє їй, як `issueInvitation`. | none |
| Р-ПМ1-13 | Затверджено попередньо (chief-architect, 11.12; чекає згоди m4-sk). Рядок прийнятого джерела членства чи призначень зі службовим користувачем (`user_kind IN ('machine', 'system')`) не дає ні членства, ні призначень. Один предикат-фільтр для кожного SQL-читача рядків джерел за користувачем: живі гілки (`myScopes` у `compiler/rights/functions.ts`, власники джерел призначень у `mineBody`/`whoBody`), джерела знімка (`compiler/rights/snapshot-sources.ts`) і гілки джерел носіїв (`compiler/rights/holders.ts`, гілки джерел у `fullAccessHolderRows`) — службовий через джерело не учасник, тож і не носій. Гілки системних каталогів `fullAccessHolderRows` не змінюються. | §5.2 спеки М9 («Правило членства»: рядок про джерела); спека прав §7 |
| Р-ПМ1-12 | Рішення за принципом (прийнято chief-architect 11.12). За принципом §5.1 «режим обслуговування службам недоступний» і Р-ПМ1-1 (fail-closed): дії обслуговування відмовляють службовому `p.user` (І15); `simetra.provision_user` не прив'язує identity до службового рядка (І14). | спека прав §7 / спека обслуговування: рядок `maintenance.service-user`; системна схема §7: рядок про `provision_user` |
| Р-ПМ1-11 | Помилки компілятора — нова родина `principals.*` (`users-required`, `rights-required`, `profile`) з текстом en/uk і підказкою. | none |

## Інтерфейси

| Дає ПМ1 | Кому | Форма |
| --- | --- | --- |
| `userKind` ∈ `human`, `agent`, `machine`, `system` | ПМ2, #458, #459 | одна стала T0 для значень і CHECK |
| `principals: { keyExpiresInDays, entryKeyExpiresInHours }` | ПМ2 | схема T0; межі 1…3650 і 1…168; ПМ1 лише валідує |
| `simetra.service_users(user_id PK, kind, scope_kind_id, scope, member)` | ПМ2 (замок `FOR NO KEY UPDATE`) | незмінний рядок; грантів немає |
| операція `provisionPrincipal`, `operations.provisionPrincipal` | застосунок, ПМ2, ПМ4 | §5.2 |
| код `principal.not-pending` | застосунок | T0 |
| DB-тести зі службовим актором через людську гілку | ПМ2 | ПМ2 додає умову виду в людську гілку й переводить ці тести на `principalSession`/`systemSession` |

Бере ПМ1: нічого з незлитої роботи.

## Інваріанти безпеки

Кожен — тест, що червоніє від названої мутації.

| # | Інваріант | Мутація, що робить тест червоним |
| --- | --- | --- |
| І1 | Звичайне `update` рядка учасника службовим користувачем — `effect` | прибрати з винятку умову дії й кореня контексту (лишити лише перевірку `simetra.service_users`) |
| І2 | Сирий SQL під `simetra_command` з підробленим контекстом `provisionPrincipal`, без рядка `simetra.service_users` — `effect` | прибрати з винятку умову «є рядок `simetra.service_users` з цим учасником»; або видати `simetra_command` `INSERT` на `simetra.service_users` |
| І3 | Пряма вставка чи заповнення членства службовим користувачем без контексту команди — `effect` | перенести перевірку після виходу `contextLines` |
| І4 | Самовставка службового актора, прийняття запрошення, творець кореня зі службовим актором — `effect` | звузити правило до `UPDATE` |
| І5 | Глобальне призначення службовому користувачу рівня скоупу — `effect` на вставці й зміні; з контейнером нескоупленого виду й без; після деактивації, позначки видалення й зняття позначки його учасника; прямим SQL без контексту | обмежити правило рядками без контейнера; брати рівень зі стану членства, а не з `simetra.service_users` |
| І6 | Службовий користувач без рядка `simetra.service_users` — `effect` на глобальному призначенні | замінити fail-closed на «немає рядка — пропустити» |
| І7 | Службовий користувач не має прав `everyUser`: `rights_mine` (живий і знімок початку) і `rights_detail_of` — усі йдуть через хвіст `everyUser` у `mineBody`. Рядок `everyUser` у `whoBody` (без суб'єкта, «будь-який користувач») не змінюється | прибрати умову виду з `mineBody` |
| І8 | Службовий носій `fullAccess` не рятує від `last-full-access` і не блокує `holder-exists` в обох діях обслуговування, але лишається носієм у ⊆ (призначення ширше за його права — `escalation`); носій-агент рахується | зняти фільтр зі спільного предиката — червоніють `last-full-access` і обидві `holder-exists`; перенести фільтр у `fullAccessHolderRows` — червоніє ⊆ |
| І9 | Провізія без `administerRights`, з `act`, на заповненому чи позначеному учаснику, повтор — відмови §5.2 | прибрати відповідну перевірку в ядрі **і** в `simetra.principal_provision` окремо (дві мутації) |
| І10 | Вузький адміністратор провізує учасника з ширшими призначеннями — `escalation` | не ставити ключ `principal-provision` у чергу; не генерувати гілку судді для ключа (`checkBody` видаляє рядок невідомого виду мовчки — тест мусить почервоніти); прибрати ключ з переліку кешу прав початку |
| І11 | Прямий виклик `simetra.principal_provision` під контекстом без права `update` на рядку учасника — `rights-context` | прибрати повторну перевірку права `update` у функції |
| І12 | Без `principals` каталог рантайму операції не має; T3 відмовляє до бази; правила І1–І8 діють | умовити таблицю чи правила налаштуванням `principals` |
| І14 | Службовий користувач не отримує рядка `simetra.identities`: провізія його не пише, а `simetra.provision_user` (`compiler/platform/units.ts`) не прив'язує identity до наявного рядка «Користувачів» службового виду (нині `ON CONFLICT (key) DO NOTHING` прив'язав би) — відмова | вставити рядок `identities` у `simetra.principal_provision`; прибрати перевірку виду з `simetra.provision_user` |
| І15 | Дії обслуговування прав відмовляють `p.user` службового виду до запису (новий код `maintenance.service-user`); пост-перевірка дієвості `restoreGlobalFullAccess`/`tenantFullAccess` — спільним предикатом Р-ПМ1-3 | прибрати передперевірку виду — `tenantFullAccess`/`member` зі службовим S пишуть членство й `fullAccess` |
| І16 | Службовий S, записаний у рядок прийнятого джерела членства (інший вид скоупу) чи глобального джерела призначень, не стає учасником, не має призначень і не рахується носієм — живе читання й знімок початку однаково | зняти фільтр з живої гілки — червоніє живе читання; зняти з джерела знімка — червоніє знімок (дві мутації) |
| І13 | Агент: `act` — `command.forbidden` до бази; `agentWriteRefusal` відмовляє без `rightsWrite`; `describe` операції не показує | прибрати явну гілку з `agentWriteRefusal` |

## Задачі

Задачі йдуть одна за одною. Команди — цільові форми; повні рівні — лише CI.

### Задача 0. Якорі й поправки спеки

- `orient --plan` цього плану; розбіжності якорів виправити в плані.
- Перевірити й записати в PR: (а) рушій схеми видає зміну CHECK `user_kind`
  на наявній базі (фікстура `plan` чи тест генератора, не живий `apply`);
  (б) аналіз джерел знімка (`compiler/rights/snapshot-sources.ts`) приймає
  читання `simetra.service_users` тригером ефектів, або що для цього
  потрібно; (в) форма рядка результату Р-ПМ1-9 проти `wireRunResultFor`
  (`model/runtime/envelope.ts`).
- Поправки спеки за Р-ПМ1-1…4, Р-ПМ1-6, Р-ПМ1-9, Р-ПМ1-12, Р-ПМ1-13 (Р-ПМ1-9 — після
  затвердження); `doc anchors`.
- Готово, коли: `orient --plan` без розбіжностей; поправки в тому самому PR.
- Перевірка: `doc anchors && doc lint`.

### Задача 1. T0: види, налаштування, дія, операція

- Файли: `model/kinds/catalog.ts` (`userPlatformColumns`; стала значень),
  `model/kinds/actions.ts`, `model/schemas/project.ts` (`principals`),
  `model/runtime/operation.ts` (`OBJECT_OPERATIONS` — у кінці;
  `OPERATION_EVENTS`; варіант `operationSchema`), `model/runtime/envelope.ts`
  (позиційний розбір `operationSchema.options`, `wireOperationSchema`),
  `model/runtime/catalog.ts` (`operations.provisionPrincipal` і перевірка
  «потрібен довідник членства чи «Користувачі»»), код `principal.not-pending`,
  `model/physical/snapshot.ts` (новий літерал `part` для
  `simetra.service_users`), `server/agent/verbs.ts`.
- Готово, коли: схема операції приймає форму §5.2 (`user` необов'язковий:
  T0 не знає об'єкта); `principals` поза межами — помилка схеми; кожен вичерпний
  перелік за `OBJECT_OPERATIONS` компілюється; `typecheck` зелений.
- Перевірка: `run-tests unit --changed`.

### Задача 2. T1: факти, помилки компілятора, каталог

- Після 1. Файли: `compiler/pipeline.ts`, `compiler/compile.ts` (факт
  `principals` у `CompiledScopeKind` за зразком `invitations`),
  `compiler/rights/invitations.ts` (`standardActionsOf` — дія на довідниках
  членства множини `invitationCapableKinds` без вимоги запрошень і на
  «Користувачах» за глобального рівня, лише з `principals`),
  `compiler/rights/contracts.ts` (`platformHeader` для «Користувачів»),
  `compiler/runtime-catalog.ts`, `compiler/rights/checks.ts`,
  `compiler/diagnostics.ts`, `compiler/messages.ts`.
- Готово, коли: `principals` без «Користувачів», без призначень, на
  `supabase` — відповідна помилка; каталог рантайму має
  `operations.provisionPrincipal` рівно на множині §5.2 і без `principals`
  не має; грант, що називає `provisionPrincipal`, — `rights.platform-action`;
  хеш моделі змінюється від `principals`.
- Перевірка: `run-tests unit --changed`.

### Задача 3. T1: правила, що діють завжди

- Після 2. Файли: `compiler/rights/admin-tables.ts` (`simetra.service_users`
  — для проєкту з «Користувачами» й призначеннями, незалежно від
  `principals`; новий вхід сигнатури; викликач — `compiler/stages/model.ts`), `compiler/rights/effects-units.ts`
  (правило членства, правило рівня глобальних «Призначень ролей» — за
  `rightsCatalogs` з `level.level === "global"`, порядок перед
  `contextLines`, Р-ПМ1-8), `compiler/rights/functions.ts` (умова виду лише в хвості `everyUser`
  `mineBody`; `whoBody` без змін), `compiler/platform/units.ts`
  (`simetra.provision_user`, І14 — текстовий конфлікт з F1 #675 можливий), `compiler/rights/guard-units.ts` (спільний предикат Р-ПМ1-3; гілка
  `holders` у `catalogCheck` кличе його), CHECK `user_kind`.
- Р-ПМ1-13: спершу перелік усіх SQL-читачів рядків джерел за користувачем
  (`orient`, grep `membershipSources`/`assignmentSources` у
  `compiler/rights/`) — у PR; кожен кличе один предикат. Проєкт для І16 —
  два види скоупу: без джерел і з прийнятим джерелом членства, плюс
  глобальне джерело призначень.
- Тестовий службовий актор — Р-ПМ1-1. Проєкт тестів І1–І8 і І12 — і з
  `principals`, і без нього.
- Готово, коли: І1, І3–І8, І12 (частина правил), І16 зелені й червоніють від
  своїх мутацій; наявні DB-сюїти `rights-guards`, `invitations-issue`,
  `invitations-accept`, `tenant-creation` зелені.
- Перевірка: `run-tests unit --changed`; `run-tests db --filter <новий
  файл>` і `--filter` кожної з чотирьох сюїт.

### Задача 4. T1: провізія

- Після 3. Файли: `compiler/catalog-command/units.ts` і `contracts.ts`
  (ядро рівня скоупу на довіднику членства, ядро глобального рівня на
  «Користувачах»; імена — у реєстрі згенерованих функцій
  `compiler/contracts.ts`), новий генератор
  `simetra.principal_provision` поряд з `invitation-put-units.ts`,
  `compiler/rights/guard-units.ts` (ключ `principal-provision`: вставка,
  перелік кешу прав початку в `checkBody`, суддя за зразком
  `invitationCheck` над живими призначеннями учасника, стан «до» порожній).
- Готово, коли: DB-тести «готово, коли» рядка ПМ1 про провізію зелені:
  провізія `machine` на учаснику, що очікує, і `system` на глобальному рівні;
  відмови І9; І2, І10, І11, І14; повтор `id` — `command.conflict`/`exists`;
  Р-ПМ1-6.
- Перевірка: `run-tests unit --changed`; `run-tests db --filter <файл
  провізії>`.

### Задача 5. T3: операція в `run`

- Після 4. Файли: `server/phase.ts` (фаза за зразком `runIssuePhase`,
  `callOf`, `contextOf`), `server/transaction.ts` (відмова `act` до бази),
  `server/batch-version.ts`, `server/response-budget.ts`,
  `server/data-handler.ts`, `server/agent/write-refusal.ts`,
  `server/agent/describe.ts`, `packages/designer/src/tools/data-tools.ts`.
- Готово, коли: T3 за фактом каталогу (довідник членства чи «Користувачі»)
  вимагає `user` на довіднику членства й відмовляє йому на «Користувачах»
  `command.invalid` до бази; пакет «учасник + провізія + призначення» в
  одному `run` проходить і повторюваний з тими самими id (повтор — `command.conflict`);
  рядок результату за Р-ПМ1-9; І13; без `principals` T3 відмовляє до бази.
- Перевірка: `run-tests unit --changed`; `run-tests db --filter <файл
  рантайму провізії>`.

### Задача 6. Обслуговування й замикання

- Після 5. Р-ПМ1-3: дві перевірки `holder-exists` і пост-перевірка
  дієвості в `schema/apply/rights-maintenance.ts` кличуть спільний предикат
  задачі 3; передперевірка виду `p.user` (Р-ПМ1-12); частина І8 про
  обслуговування й І15.
- Звірити перелік тестів із «готово, коли» рядка ПМ1 (з поправками Р-ПМ1-1,
  Р-ПМ1-2) — пункт за пунктом у тілі PR.
- Готово, коли: кожен пункт «готово, коли» має тест; `pr-gate` зелений;
  рівні без локального прогону — у CI.
- Перевірка: `run-tests db --filter rights-maintenance`; `run-tests unit
  --changed`.

## Завдання власника

none

## Підсумок аудиту

(після аудиту)
