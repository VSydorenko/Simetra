# План ПМ2 «Ключі й сесія службового користувача» (#708)

## Заголовок

- **Статус:** чернетка на приймання chief-architect (вона ж — архітекторка зони прав).
- **Блок:** #708 віхи М9, після ПМ1 (#713, #714) і ПМ1b (#723). Перед ПМ3 (#709) і ПМ4 (#710).
- **Якорі:** `main` на `6c99248de` (ПМ1 і ПМ1b злито). Незлитої роботи план не бере.
- **Зона:** права й ідентичність — повна строгість (ADR-0153): кожен інваріант має тест, який названа мутація робить червоним.
- **Перевірки лише в CI:** усі рівні профілю мають `ci: true` (`unit`, `db`, `e2e`, шаблон). Кожна задача закінчується цільовими `run-tests … --filter <файл>` чи `--changed`; повних локальних прогонів немає. `db-supabase` — лише з рішення власника.
- **Спільні ресурси:** стеки пулу postgres — лише через `run-tests db`. DB-тести нічого не лишають і називають об'єкти через хелпери тегів прогону. Профіль `supabase` заморожено: нових `*.supabase.db.test.ts` немає.
- **Робочий шлях:** виконавці пишуть лише у worktree `/home/vsydorenko/Simetra/.worktrees/708-pm2-exec`, з абсолютними шляхами. В основний checkout не пишуть.

## Мета

Після ПМ1 службовий користувач (`machine`, `system`) існує, але сесії не має: `current_user_id()` знає лише людську гілку. ПМ2 дає:
1. сховище ключів принципала `simetra.principal_keys` і операції видачі, входу, відкликання й читання ключів;
2. сесію принципала-машини за постійним ключем і сесію системного виконавця;
3. гілки `current_user_id()` для `machine` і `system` та умову виду `human`/`agent` у людській гілці.

Готово, коли виконано рядок ПМ2 таблиці блоків спеки принципалів §3 з поправками цього плану (Р-ПМ2-6 — квитанція).

## Архітектура

Ярус за ярусом: T0 — поля claims з відмовами схеми, операції ключів, рядок видачі (Р-ПМ2-5), коди `principal.*`, поля каталогу; T1 — таблиця `simetra.principal_keys` у `rightsAdminTables` поряд із `simetra.service_users`, причина винятку знімка `principalKeys`, гілки `current_user_id()` (`currentUserFunction`), функції ключів у новому `compiler/rights/principal-key-units.ts` (Р-ПМ2-9), політика `keyIssuer` (Р-ПМ2-1); T3 — фази операцій ключів за зразком `runIssuePhase`, методи `CommandRuntime` за зразком `acceptInvitation`, ключ — 32 байти криптостійкого генератора, `smk_` + base64url, у базу лише `sha256` (ADR-0162). Claims у базу йдуть через один серіалізатор T3 (Р-ПМ2-13).

**Тести.** Наявні DB-тести діють від службового користувача через людську гілку: `serviceUser` (`test/db/rights-seed.ts`) створює його через `signUp`, з рядком `simetra.identities`, а claims — `claimsFor("user", id)`. Умова виду в людській гілці робить ці сесії `NULL`, і тести «службовий бачить лише своє» стали б зеленими з хибної причини. Тому міграція фікстур на службові claims — у тій самій задачі, що умова виду (задача 2, І-ПМ2-12).

## Спека

- [Спека принципалів](../specs/2026-12-11-m9-principals-design.md) §3 (рядок ПМ2), §4 (інтерфейси), §5.1, §5.5, §6.
- [Частина ключів](../specs/2026-12-11-m9-principal-keys-design.md) §5.3, §5.4. §5.6 — лише межа з ПМ3.
- [Спека прав](../specs/2026-10-17-rights-design.md) §7: будівник носіїв і таблиця політик, класифікація читачів і модель загроз стража.
- ADR-0161, ADR-0162, ADR-0163.

## Глобальні обмеження

- Наявні тести зелені без послаблення очікувань. Послаблення оракула чи допуску — розвилка архітекторці.
- Зміна SQL T1 (`current_user_id()` змінюється в кожному проєкті з «Користувачами») — перегенерація каталогів шаблону `packages/create-simetra-app/template/generated` у тому самому коміті (урок ПМ1 3).
- Перед кожним комітом `run-tests unit --changed` зелений; таймаут під навантаженням — перезапуск поодинці перед висновком.
- Ключ, ключ входу й `sha256` ключа не потрапляють у лог, текст помилки, `Defect`, сигнал, журнал прав і вивід тестів (І-ПМ2-9).
- Граматику стража (`reader-service-level.ts`) не розширювати. Нове здорове місце — іменована форма з причиною лише через розвилку архітекторці.
- Друга знахідка одного класу у виконанні — спершу питання «чи це правило форми?» (ESLint чи діагностика `sql.*`); якщо це друга копія механізму — вузький запуск `agent-kit:mechanism-review` для цієї ділянки, висновок — розвилка архітекторці.
- Докази в тілі PR: `run-tests <level> --filter <файл> --at <rev до виправлення>` для кожного регресійного тесту й таблиця `run-tests --mutations` для мутацій таблиці інваріантів.
- Поза обсягом: ПМ3 (#709, ключ черги `issuer` на `COMMIT` споживання), ПМ4 (#710), #725 (ключ `scopePin`), #752, квитанції (#111).

## Рішення

Усі рішення затверджено chief-architect 14.12.

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-ПМ2-1 | **Політика `keyIssuer`** — рядок `HOLDER_POLICIES`: без `machine`, `system` лишається; її предикат над актором — єдиний власник правила «принципал-машина не видає ключів». `principal_enroll` судить видавця живо `holderRows("keyIssuer", { fullAccess: true }, …)`; `principal_key_put` — рядком `rights_tx_holders` актора на рівні принципала **і** предикатом політики на акторі (`rights_tx_holders` заповнюють `holderRows("all")` і `<вид>_root_creator`; вид незмінний, тож предикат рівний живому й знімку). Рукописної перевірки виду немає. Функція суду видавця — інтерфейс для ПМ3. | ключі §5.3; прав §7 |
| Р-ПМ2-2 | **Функції ідентичності поза доменом стража**: `current_user_id()` і `simetra.principal_session` читають лише «Користувачів», `simetra.identities`, `simetra.principal_keys`. Їх тримають DB-тести І-ПМ2-1…І-ПМ2-7. Одиниці ПМ2 у домені класифікуються наявними класами; новий клас чи причина — розвилка архітекторці. | прав §7 — рядок |
| Р-ПМ2-3 | **Гілка — за наявністю ключа claims** (`?`, як `current_pin`). Значення не тієї форми, обидва службові ключі, будь-яка нерозібрана гілка — `NULL`. Охорона наявності службових ключів — і в `subjectUserFunction` (проєкт без «Користувачів»). Генератор спільний для профілів: вихід `supabase` теж змінюється, `db-supabase` — лише з рішення власника. | ключі §5.4 |
| Р-ПМ2-4 | **`act`, `pin` і claim анонімності `true` у службовій гілці — `NULL` і в базі**, не лише відмова схеми: `current_pin()` після F1 читає `pin` будь-якого актора. | ключі §5.4 |
| Р-ПМ2-5 | **Рядки видачі — закрита множина за дією** в T0 (`issueInvitation` → `{ secret, expiresAt }`, `issuePrincipalKey` → `{ keyId, key, kind, expiresAt }`, `key` — `smk_` + 43 символи base64url) для `wireRunResultFor`, `data-handler` (без кодека) і `fitRunResult` (бюджет рядка видачі не ріже). Ядро T4 операцій видачі не шле — поза ПМ2. `revokePrincipalKey` — позиція `null`; предикат «без рядка» — закрита таблиця T0 «дія → умова» (`provisionPrincipal` — без `user`, `revokePrincipalKey` — завжди) замість спільного `op.user === undefined`, одне джерело для T0, T3 і T4 (вимога client-data-architect). | ключі §5.3; П4-B §4.5 |
| Р-ПМ2-6 | **Квитанція** — #111: квитанцій у коді немає (план `2026-12-07-m5a-receipts.md` не почато). Рядок Р-КВ-7 плану квитанцій: збережений результат видачі ключа — `{ keyId, kind, expiresAt }`; DB-тест — у #111. | рядок ПМ2 спеки принципалів §3; Р-КВ-7 |
| Р-ПМ2-7 | **Доступність.** Без `operations.issuePrincipalKey` «Користувачів» T3 відмовляє `command.invalid` до бази операціям ключів, `principalEnroll`, `principalKeys`, `principalSession` (функцій немає — `42883`) і `systemSession` (без «Користувачів» `sub` пройшов би як є). | ключі §5.3 |
| Р-ПМ2-8 | **`ctx.run` відмовляє операціям ключів** (`command.invalid`): ключ не йде в код хука, а виняток хука платформа журналює (`hook-context.ts`). Ключі — лише верхній рівень `run`; пакет реєстрації — один `run`. | ключі §5.3 |
| Р-ПМ2-9 | **`principal_key_put`, `principal_enroll` — функції проєкту** з тілом від моделі, як `simetra.principal_provision`: модуль `compiler/rights/principal-key-units.ts`, лише з `principals`; `EXECUTE` лише `simetra_command`, `SECURITY DEFINER`, `search_path = ''`. Суд «інший актор» у відкликанні й читанні — `scopeAdministerRights`/`globalAdministerRights` рівня з `simetra.service_users`, правами початку. Видача, відкликання й читання відмовляють `act` і в базі (`ACT_CLAIM_SQL`; спека принципалів §6). `simetra.principal_keys` живе завжди. | немає |
| Р-ПМ2-10 | **Фікстури службових сесій**: `machine` — рядок `simetra.principal_keys` від власника і `{ sub, principal_key, is_anonymous: false }`; `system` — `{ sub, system: true, is_anonymous: false }`; рядка `simetra.identities` службовому немає; фікстури оголошують `principals`. | немає |
| Р-ПМ2-11 | **Claims у функціях ключів — лише іменованими фрагментами**: `ACT_CLAIM_SQL` і новий фрагмент хешу ключа сесії (`principal.own-session-key`), без сирого `->>`. Самовидача перевіряє `current_user_id() = p_user` **окремим оператором після замка** (І-ПМ2-14). Правило компілятора про читачів claims — #703. | немає |
| Р-ПМ2-12 | **Оракули, які змінює спека.** (1) `scope-pin-rights.db.test.ts`, «a stray pin only narrows a service actor's…»: замінює DB-випадок І-ПМ2-4 (службові claims з `pin` — `NULL` під обома ролями); «без `pin` — лише скоуп факту» — на службових claims. (2) `service-users.db.test.ts`, половина «without principals»: випадки від службового актора — лише в «with principals»; тут — перевірки від власника й сирим SQL, «службові claims — `NULL`», «людські claims службового рядка з ідентичністю — `NULL`» (мутація «умова виду лише з `principals`» — червоне). Єдині винятки з І-ПМ2-12. | немає |
| Р-ПМ2-13 | **Один серіалізатор claims у T3** замість шести місць (`claimsOf` і три `JSON.stringify(session)` у `server/transaction.ts`; `run` і `attachFile` схеми не судять). Відмови службових claims — одна функція T0 для схеми й серіалізатора; анонімна команда йде, як сьогодні. Правило форми: unit-тест «серіалізація claims у `server/` — лише в серіалізаторі». | немає |
| Р-ПМ2-14 | **Відоме обмеження до ПМ3:** пониження видавця між судом у `principal_enroll` і `COMMIT` входу ловить ключ черги `issuer` ПМ3 (#709, таблиця блоків спеки §3); вікно — коротка транзакція входу. | немає |

## Механізми блоку

| Концепт | Наявний механізм | Запит `orient` | Новий → задача |
| --- | --- | --- | --- |
| таблиця ключів `simetra.principal_keys` | `compiler/rights/admin-tables.ts:serviceUsersTable` у `rightsAdminTables` | `orient rightsAdminTables` | — (рядок таблиці тим самим будівником), 2 |
| виняток знімка `principalKeys` | `compiler/rights/snapshot-sources.ts:SnapshotExemptReason` | `orient SnapshotExemptReason` | — (нова причина в закритому союзі), 2 |
| гілки `current_user_id()` і охорона наявності ключів | `compiler/platform/units.ts:currentUserFunction`, `subjectUserFunction`; форма `?` — `currentPinFunction` | `orient currentUserFunction` | — , 2 |
| політика носіїв `keyIssuer` | `compiler/rights/holders.ts:HOLDER_POLICIES`, `holderRows` | `orient holderRows` | — (рядок закритої таблиці), 3 |
| суд видавця видачі (права початку) | `compiler/rights/guard-units.ts:userHolders`, `rightsSnapshotLines` (як `invitation_put`) | `orient userHolders` | — , 3 |
| `administerRights` рівня у відкликанні й читанні | `compiler/rights/functions.ts:scopeAdministerRights`, `globalAdministerRights` | `orient scopeAdministerRights` | — , 3 |
| функції ключів `simetra.principal_*` | `compiler/rights/principal-provision-units.ts:principalProvisionFunction`; ядро — `catalog-command/units.ts:principalProvisionMemberFunction` | `orient principalProvisionFunction` | новий модуль `principal-key-units.ts` за тим самим зразком, 3 |
| claims у функціях ключів | `compiler/rights/invitation-put-units.ts:ACT_CLAIM_SQL` | `orient ACT_CLAIM_SQL` | новий фрагмент хешу ключа сесії поряд з `ACT_CLAIM_SQL` (Р-ПМ2-11), 3 |
| генерація ключа | `server/invitation-secret.ts:newInvitationSecret` | `orient newInvitationSecret` | — (той самий генератор, префікс `smk_`), 4 |
| фази операцій ключів | `server/phase.ts:runIssuePhase`, `runPhase` | `orient runIssuePhase` | — , 4 |
| методи `CommandRuntime` ключів | `server/runtime.ts:acceptInvitation` | `orient acceptInvitation` | — , 4 |
| серіалізатор claims | `server/runtime.ts:claimsOf`; вид сесії — `sessionKind` | `orient claimsOf --max 6` | один серіалізатор замість шести місць (Р-ПМ2-13), 1, 4 |
| рядки видачі | `model/runtime/envelope.ts:wireRunResultFor`, `model/runtime/result.ts:invitationIssueSchema` | `orient wireRunResultFor` | закрита множина за дією замість гілки `issueInvitation` (Р-ПМ2-5), 1 |
| позиції «без рядка» | `model/runtime/envelope.ts:ROWLESS_ACTIONS`, `isRowlessOperation` | `orient isRowlessOperation` | таблиця «дія → умова» замість спільного `user === undefined` (Р-ПМ2-5), 1 |
| коди помилок бази й мапінг | `model/runtime/core.ts:COMMAND_CORE_ERRORS`, `server/errors.ts:mapDatabaseError` | `orient COMMAND_CORE_ERRORS`; `orient mapDatabaseError` | — , 1, 4 |
| сховати від агента | `server/agent/verbs.ts:OPERATION_VERBS`; `designer/src/tools/data-tools.ts:dataCommandTool` | `orient OPERATION_VERBS`; `orient dataCommandTool` | — , 1, 4 |
| поля каталогу операцій | `model/runtime/catalog.ts:runtimeOperationTargetSchema` | `orient runtimeOperationTargetSchema` | — , 1 |
| службові сесії фікстур | `test/db/rights-seed.ts:serviceUser` | `orient serviceUser` | — (хелпер змінює claims), 2 |

## Інтерфейси

| Дає ПМ2 | Кому |
| --- | --- |
| `simetra.principal_enroll` і функція суду видавця ключа входу (Р-ПМ2-1) | ПМ3 ставить після кроку 4 ключ черги `issuer` і бере суддю як є |
| `principalEnroll`, `principalSession`, `principalKeys`, операції ключів | ПМ4, застосунок |
| `systemSession(userId)` | #458, #459 |
| рядок видачі ключа в закритій множині Р-ПМ2-5 | #111 (схема збереженого результату) |

Бере: від ПМ1 — `userKind` `machine`/`system`, `principals`, `simetra.service_users`, `provisionPrincipal`; від ПМ1b — `HOLDER_POLICIES`, `holderRows`, `RIGHTS_READERS` і страж.

## Інваріанти безпеки

Тест кожного інваріанту — у задачі з колонки «Задача». Мутація названа словами; виконавець проганяє її на закоміченому дереві й повертає код.

| # | Інваріант | Тест і мутація | Шар | Задача |
| --- | --- | --- | --- | --- |
| І-ПМ2-1 | Машинна гілка дає id лише за живим постійним ключем: відкликаний, прострочений, ключ входу, невідомий хеш — `NULL` | DB: кожен випадок — `NULL`, наступний `run` — `command.unauthenticated`. Мутації: прибрати умову `revoked_at IS NULL`; прибрати `expires_at > now()`; прибрати `kind = 'permanent'` — кожна червона | база | 2, 4 |
| І-ПМ2-2 | `sub` ≠ власник ключа — `NULL` | DB: claims з ключем принципала A і `sub` = B. Мутація: прибрати порівняння `sub` з `user_id` ключа → червоне | база | 2 |
| І-ПМ2-3 | Вид рядка «Користувачів» ≠ вид гілки — `NULL`: `principal_key` для не `machine`, `system` для не `system`, людська гілка для `machine`/`system` | DB: ключ на рядку `human`; `system: true` з `sub` людини й `machine`; людські claims з `sub` службового, якому власник вставив рядок `simetra.identities` (без нього людська гілка й так дає `NULL`, і мутація не червоніє). Мутації: прибрати умову виду в кожній гілці окремо → червоне | база | 2 |
| І-ПМ2-4 | `act`, `pin` чи claim анонімності провайдера `true` разом зі службовим claim — відмова схеми **і** `NULL` у базі (Р-ПМ2-4); обидва службові claims разом — відмова схеми й `NULL`; відмова діє на кожному вході T3, `run` і `attachFile` теж (Р-ПМ2-13) | unit схеми + DB гілок. Мутації: прибрати відмову схеми → unit червоний; серіалізувати claims у `run` повз серіалізатор → unit червоний; прибрати перевірку `act`, потім `pin`, потім анонімності — окремо в машинній і системній гілці → DB червоний | T0, база | 1, 2 |
| І-ПМ2-5 | Недійсний користувач (`invalid`) — `NULL` у кожній гілці, людській теж (не повторити #703) | DB: позначити `invalid` принципала, системного й людину → наступний `run` — `command.unauthenticated`. Мутація: прибрати умову `invalid` окремо в машинній і системній гілці → червоне | база | 2, 4 |
| І-ПМ2-6 | Нерозібрана гілка — `NULL` (Р-ПМ2-3) | DB: `sub` — людина з рядком `simetra.identities`, а `principal_key` = JSON `null`, число, не hex; `system` = `false`, `"true"` — `NULL`. Мутація: вибір гілки за `->>` замість `?` → claims ідуть у людську гілку й дають людину → червоне | база | 2 |
| І-ПМ2-7 | Без `principals` службових гілок немає, а claims з `principal_key` чи `system` дають `NULL`, не людину | unit форми: без `principals` тіло має охорону наявності службових ключів і не має гілок ключа. DB: проєкт без `principals`, живий ключ у таблиці; службові claims — `NULL`; `sub` людини з ідентичністю й `principal_key` — `NULL`; проєкт без «Користувачів»: `{ sub, system: true }` — `NULL`. Мутації: генерувати гілки завжди → червоне; прибрати охорону наявності ключів → червоне | T1, база | 2 |
| І-ПМ2-8 | Видавець ключа входу — дієвий носій `fullAccess` рівня принципала за політикою `keyIssuer` | DB-матриця видавців (задача 5). Мутації: політика `all` замість `keyIssuer` на шляху видачі → носій `machine` видає → червоне; та сама мутація у вході → червоне | база | 3, 5 |
| І-ПМ2-9 | Ключ не лежить ніде, крім результату | DB-скан після видачі, входу, сесії й відкликання: сирий ключ і ключ входу — ні в жодній колонці жодної таблиці бази (текстове приведення рядків), ні в записах `log`, ні в тексті помилок, ні в outbox. Мутації: записати ключ у будь-яку колонку бази; передати ключ у `log` чи в текст помилки — кожна червона | T3, база | 5 |
| І-ПМ2-10 | Сесія з `act` ключів не видає, не відкликає й не читає; каталог агента їх не показує | unit T3 + DB: `command.forbidden` до бази; запобіжник запису агента судить як запис прав; `OPERATION_VERBS` ховає обидві; прямий виклик трьох функцій під claims з `act` людини, що без `act` пройшла б (носій `fullAccess` рівня для видачі, `administerRights` рівня для відкликання й читання), — відмова бази (Р-ПМ2-9); `data-command` designer відмовляє обом операціям ключів до з'єднання. Мутації: прибрати відмову `act` у фазі → червоне; прибрати `ACT_CLAIM_SQL` з функції → DB червоний | T3, база | 1, 3, 4 |
| І-ПМ2-11 | Вхід споживає ключ входу рівно раз і перев'язує | DB: два паралельні входи одним ключем — один успіх; вхід паралельно з відкликанням усіх чи з новою видачею — постійного ключа з відкликаного входу немає; після входу живий лише новий постійний ключ. Мутація: споживання без умови `revoked_at IS NULL` в `UPDATE` → червоне | база | 5 |
| І-ПМ2-12 | Тести службового актора не зеленіють з хибної причини | Кожен мігрований файл має позитивний випадок службового актора (бачить чи пише своє). Набір імен тестів до й після міграції однаковий. Винятки — лише Р-ПМ2-12. Мутація: повернути фікстурі людські claims → позитивні випадки червоні | тести | 2 |
| І-ПМ2-13 | Відкликання й читання ключів іншим актором — лише з `administerRights` рівня принципала | DB: актор без `administerRights`; з `administerRights` іншого скоупу; глобального рівня для принципала рівня скоупу — `no-right` для відкликання й `principalKeys`; з `administerRights` рівня — успіх. Мутації: прибрати умову `administerRights` → червоне; судити будь-який рівень замість рівня `simetra.service_users` → червоне | база | 3, 5 |
| І-ПМ2-14 | Самовидача не переживає паралельного відкликання всіх чи перев'язки входом | DB: відкликання всіх (окремо — `principalEnroll`) тримає замок принципала й комітить, поки самовидача чекає на замку; самовидача — `command.unauthenticated`, живого ключа з неї немає. Зворотний порядок: видача (самовидача чи ключ входу) тримає замок, відкликання всіх чекає — після обох живого ключа немає. Тест перевіряє точний код і відсутність живого ключа. Мутації: обчислити актора до замка; прибрати повторну перевірку `current_user_id() = p_user`; узяти замок у `principal_key_revoke` після `UPDATE` чи не брати — кожна червона | база | 3, 5 |

## Задачі

| # | Задача | Модулі | Готово, коли | Після | Команда |
| --- | --- | --- | --- | --- | --- |
| 0 | Якорі й поправки спек | план; спеки ключів §5.3, §5.4; спека прав §7; план квитанцій Р-КВ-7 | `orient --plan` і `doc anchors` без розбіжностей (або розбіжність — розвилка); поправки Р-ПМ2-1…Р-ПМ2-7 внесено; `doc lint` зелений | — | `doc anchors`; `doc lint` |
| 1 | T0: claims, операції, рядок видачі, коди, каталог | `model/runtime/session.ts` (і предикат відмов службових claims), `operation.ts`, `envelope.ts`, `result.ts`, `catalog.ts`, `errors.ts`, `core.ts` (`COMMAND_CORE_ERRORS`: `errcode` кодів бази, зразок `principalNotPending`); `server/agent/verbs.ts`, `write-refusal.ts`, `errors.ts` (вичерпні `AGENT_OUTCOMES`, `HINTS`); `server/batch-version.ts`; `server/phase.ts` — лише заглушки `internal` у вичерпному `switch` (зразок `provisionPrincipal`); `model/runtime/catalog-compatibility.ts` | unit: схема claims (типи, відмови І-ПМ2-4) з мутацією; операції й форма передачі; закрита множина рядків видачі Р-ПМ2-5 у `wireRunResultFor` (рядок видачі на чужій позиції — відмова); предикат «без рядка» — таблиця за дією: `revokePrincipalKey` з `user` і без — `null` прийнято, `provisionPrincipal` з `user` — ні (мутація: повернути спільне `op.user === undefined` → червоне); каталог: поля лише на «Користувачах»; `OPERATION_VERBS` ховає обидві; нові поля підпадають під `operations: "equal"` `OBJECT_COMPATIBILITY_RULES` без зміни коду — тест суду сумісності на них | 0 | `run-tests unit --changed` |
| 2 | T1: таблиця, гілки `current_user_id()`, виняток знімка, міграція фікстур | `compiler/rights/admin-tables.ts`, `compiler/platform/units.ts`, `compiler/rights/snapshot-sources.ts`; `test/db/rights-seed.ts` і файли з `serviceUser(` (`rights-analysis`, `rights-functions`, `service-users`), `scope-pin-rights` (Р-ПМ2-12) та інші DB-тести, що ставлять `user_kind` службового (`grep` `user_kind` по `packages/simetra/test/db` і `packages/designer/src/__tests__`) | unit: форма таблиці (CHECK виду й довжини хешу, `UNIQUE`, індекс живих); форма гілок; аналіз джерел знімка приймає `current_user_id()` з `principal_keys` (причина `principalKeys`), без неї — `rights.snapshot-source-unknown`; DB: І-ПМ2-1…І-ПМ2-7 на рівні гілок; міграція І-ПМ2-12; шаблон перегенеровано | 1 | `run-tests unit --changed`; `run-tests db --filter packages/simetra/test/db/<файл>` для кожного зміненого DB-файлу |
| 3 | T1: функції ключів і політика `keyIssuer` | `compiler/rights/holders.ts`, новий `principal-key-units.ts`, `principal-names.ts`, `compiler/runtime-catalog.ts`, `compiler/rights/reader-table.ts`, збирання одиниць прав | unit: тест політики `keyIssuer` (носій `machine` випадає, `system` лишається) з мутацією; форма п'яти функцій (`SECURITY DEFINER`, `search_path = ''`, `EXECUTE` лише `simetra_command`, замок рядка `simetra.service_users` першим кроком); каталог дає операції ключів лише з `principals`; страж `rights-readers` зелений наявними класами (Р-ПМ2-2); шаблон перегенеровано | 2 | `run-tests unit --changed` |
| 4 | T3: операції й методи ключів | `server/phase.ts`, `server/hook-context.ts`, `server/runtime.ts`, `server/transaction.ts` (серіалізатор Р-ПМ2-13), `server/errors.ts` (мапінг кодів бази на публічні), `server/data-handler.ts`, `server/response-budget.ts`, модуль генерації ключа поряд із `server/invitation-secret.ts`; `packages/designer/src/tools/data-tools.ts` (`data-command` відмовляє `issuePrincipalKey` і `revokePrincipalKey` за будь-яких прапорців, як `issueInvitation`: ключ ліг би в результат, який читає модель) | DB (designer, зразок `principals-runtime.db.test.ts`): функціональні випадки рядка ПМ2 — видача (самовидача, ключ входу), вхід і перев'язка, сесія й `run` у скоупі принципала (чужого не видно, `createdBy` = принципал), відкликання (свій ключ, усі, `principal.own-session-key`, чужий `keyId` — `no-right`), `principalKeys` без хешу і з відмовою сторонньому актору, принципал іншого виду чи недійсний — `principal.not-machine`, нова видача ключа входу відкликає попередній, ключ входу після строку й повторне споживання — `principal.invalid-key`, `principalSession` з ключем входу — `principal.invalid-key`, видача носієм `fullAccess` в окремій транзакції без інших записів — успіх, `ctx.run` з операцією ключа — `command.invalid` (Р-ПМ2-8, мутація: прибрати відмову → червоне), кожен вхід T3 відмовляє службовим claims з `act` (Р-ПМ2-13), ключ не за форматом — без звернення до бази, `systemSession` для `machine`/`human` — `command.unauthenticated`, доступність Р-ПМ2-7, пакет реєстрації творцем кореня — одна транзакція; unit T3 для відмов до бази | 3 | `run-tests unit --changed`; `run-tests db --filter packages/designer/src/__tests__/<файл>` |
| 5 | DB: матриця видавців, паралельність, скан ключа | нові DB-тести в `packages/simetra/test/db/` і `packages/designer/src/__tests__/` | матриця видавців (І-ПМ2-8): адміністратор без `fullAccess`, кастомна роль на архетипі з `fullAccess`, неактивне членство чи призначення, носій іншого скоупу чи глобального рівня, носій `system` (успіх), носій `machine`, службовий без рядка `simetra.service_users` — `no-right`; видавець втратив `fullAccess` до входу — вхід відмовляє; межа двох постійних ключів (третій — `principal.key-limit`; два сплилі — новий видається); паралельність І-ПМ2-11, видача/видача, І-ПМ2-14; І-ПМ2-13; відкрита транзакція принципала не блокує відкликання всіх; І-ПМ2-9; кожна мутація з таблиці інваріантів проведена й записана в звіті задачі | 4 | `run-tests db --filter <файл>` для кожного нового файлу |

Ваги: 0 — тривіальна; 1–5 — ризикові (ідентичність, права, SQL, транзакції).

## Задача 0 — деталі

- `orient --plan docs/superpowers/plans/2026-12-14-m9-pm2-keys-session.md` і `doc anchors` на гілці виконання. Розбіжність якоря з кодом, що змінює рішення, — розвилка архітекторці до коду.
- Поправки: ключі §5.3 — Р-ПМ2-1 (назва `keyIssuer`, форма суду на видачі), Р-ПМ2-5 (рядок `revokePrincipalKey` — `null`), Р-ПМ2-7; ключі §5.4 — Р-ПМ2-3, Р-ПМ2-4 у таблиці гілок; прав §7 — `keyIssuer` у переліку політик і рядок Р-ПМ2-2 про функції ідентичності поза доменом стража; план квитанцій Р-КВ-7 — рядок видачі ключа (Р-ПМ2-6); спека принципалів §3, рядок ПМ2 — «ні в квитанції» переходить у #111 (Р-ПМ2-6); П4-B §4.5 — `revokePrincipalKey` у наборі позицій `null` (Р-ПМ2-5); ключі §5.3 — операції ключів лише верхнього рівня `run` (Р-ПМ2-8). Усі рішення затверджено.

## Задачі власника

Немає.

## Підсумок аудиту

Раунд 1 — Opus «план проти спеки й коду» і Opus «безпека»: 12 різних знахідок (4 major, з них 1 безпекова; 8 minor), прийнято 11, відхилено 1 («відмова `act` у відкликанні й читанні поза спекою» — її вимагає спека принципалів §6). Безпекова major — самовидача без перевірки ключа сесії після замка (І-ПМ2-14). Інші major — оракули Р-ПМ2-12 і суд відкликання й читання (І-ПМ2-13). Раунд 2 (Opus на diff) — 4 minor прийнято: зворотний порядок замка, викликач із правами в І-ПМ2-10, умова виду без `principals`, відмова `data-command`. Codex (крок 5 скіла `plan`, лінза безпеки; звіт `.agents/briefs/708-pm2-keys/codex-plan-report.json`) — 3 major і 1 minor, усі звірено з кодом. Прийнято: claims повз суд схеми в `run`/`attachFile` (Р-ПМ2-13), ключ у хуку (Р-ПМ2-8), claim анонімності (І-ПМ2-4). Відоме обмеження: вікно суду видавця до ПМ3 (Р-ПМ2-14). Правки Codex — одним раундом без повторного прогону; разом із ними — предикат «без рядка» за дією й розділ «Механізми блоку». Підсумок: 0 blocker, 0 відкритих безпекових major.
