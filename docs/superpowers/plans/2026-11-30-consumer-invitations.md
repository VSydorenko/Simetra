# План З1: запрошення до тенанта (#523)

## 1. Заголовок

- **Блок:** З1 «Запрошення», issue #523; спека-огляд #501.
- **Приймає:** архітекторка `m4-sk-architect`; кожну частину окремо.
- **Виконання:** свіжі сесії Opus (зона безпеки), частини послідовно:
  A1 → A2 → B. Частина — свій PR `Closes #523` лише в останньої (B); A1 і
  A2 — `Refs #523`.
- **Якорі після:** немає незлитих залежностей; база — `main` 94240e4.
- **Спільні ресурси:** стеки пулу `postgres` спільні — DB-прогони лише через
  `run-tests db --filter …`; чужих стеків не зупиняти.
- **Лише CI:** повні рівні `unit` і `db` (у профілі `ci: true`); локально —
  лише цільові форми задач. Рівень `db-supabase` блок не чіпає (ADR-0117).

## 2. Мета · Архітектура · Спека

**Мета.** Людина з глобальним обліковим записом стає учасником тенанта за
секретом, який видав адміністратор; адміністратор не додає людину без згоди.

**Архітектура.** Сховище й функції — у схемі `simetra` (генерує T1 з
`compiler/rights/*`); видача — ядро довідника членства під контекстом
`update` плюс definer-функція; прийняття — definer-функція з другим названим
винятком із ⊆ за зразком функції гранту творця тенанта
(`compiler/rights/root-creator-units.ts`); T3 дає операцію `issueInvitation`
у `run` і методи `acceptInvitation`, `workspaces`.

**Спека.** [Запрошення](../specs/2026-11-30-invitations-design.md) §1–§10;
огляд [споживача поза монорепо](../specs/2026-11-30-consumer-outside-monorepo-design.md)
§3, §4; [спека прав](../specs/2026-10-17-rights-design.md) §5.1, §7;
[спека П4](../specs/2026-10-26-p4-runtime-design.md) §6.4, §6.6, §6.13,
§6.16; ADR-0149.

## 3. Глобальні обмеження

- Генерований SQL перевіряють тести генератора й DB-тести; агент не
  застосовує SQL до живої бази.
- Кожен DB-тест лишає стек чистим (теги прогону, `test/db/connection.ts`).
- Нові діагностики — у `COMPILER_RULES` (`compiler/diagnostics.ts`) з текстом
  у `compiler/messages.ts`; англійською.
- Наявні тести прав (`rights-guards`, `tenant-creation`, `membership`)
  лишаються зеленими без послаблення оракулів; послаблення — розвилка до
  архітекторки.
- Секрет запрошення не потрапляє в лог, текст помилки, журнал і базу.

## 4. Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-З1-1 | Один генератор входів фактів за id призначень — «входи набору видачі»: рядки `typed`, `containers`, `deltas`, `holders` для переліку призначень учасника, що очікує (без актора: власники `fullAccess` — за архетипом призначення, не за `h.actor`), з тими самими фільтрами дієвості, що `liveInputs` (`compiler/rights/functions.ts`). Його кличе функція прийняття (дописування у входи знімка). Суд видачі = суд ключа `assignment`; фільтр існування контейнера й фільтри дієвості живого шляху до суду видачі не застосовуються: ключ перевірки `invitation` на `COMMIT` судить набір видачі тією самою формою, що ключ `assignment` (`assignmentGrantSet` за id набору; «до» — ∅, порівняння — `escalationSql` проти кешу `rights_tx_start`). `rightsFactRows` не годиться: він прив'язаний до поточного користувача. Рядок `rights_tx_scopes` (скоуп, учасник, `catalog = true`) функція прийняття дописує сама, як функція гранту творця тенанта | спека запрошень §4, крок 4 — внесено в цьому PR |
| Р-З1-2 | `acceptInvitation` — дія реєстру видів з ознакою «платформна». Ознаку читає одне місце — `allowedActions`/`levelActions` (`compiler/rights/expand.ts`): її не розгортають `grantAll`, `withAction`, `fullAccess`, і її немає в домені рівня (`levelDomain`, `functions.ts`). Ефект «лише колонка користувача» — реквізит застосунку, тож заголовок ефекту резолвиться в контракті (`compiler/rights/contracts.ts`) через
`membershipUserOf` (`compiler/stages/model.ts`), а не через `canonicalHeader` стандартних реквізитів. Слово додається до `STANDARD_ACTIONS`; схема `withAction` (`model/schemas/rights.ts`) і `role-checks.ts` дають на нього `rights.platform-action` | немає |
| Р-З1-3 | `invitation_accept` — одна функція на проєкт, гілка на кожен вид скоупу з запрошеннями; модуль поруч із `root-creator-units.ts`, генерується з `catalog-command/units.ts`, як `rootCreatorFunction`; відповідь — `jsonb`; виняток лише `rights-context` | немає |
| Р-З1-4 | Ліміт спроб — стала компілятора `INVITATION_FAILED_LIMIT` (10 за годину), літерал у тілі функції | немає |
| Р-З1-5 | Маршрут шаблону бере секрет із фрагмента URL і шле тілом `POST` лише після явної дії користувача | спека запрошень §5 — внесено в цьому PR |
| Р-З1-6 | Квитанцій `mutationId` у T3 ще немає; правило «квитанція без секрету» належить блоку квитанцій | спека запрошень §9, П4-B §7.4 — внесено в цьому PR |
| Р-З1-7 | Видача в сесії з `act` — `command.forbidden` у T3; запобіжник запису агента (`server/agent/write-refusal.ts`) судить `issueInvitation` як запис прав, а мапа дієслів агента (`server/agent/verbs.ts`, `OPERATION_VERBS`) дає їй дієслово запису прав; інструменти даних designer (`packages/designer/src/tools/data-tools.ts`) відмовляють `issueInvitation` за будь-яких прапорців; `invitation_put` перевіряє `act` ще раз | спека запрошень §4 — внесено в цьому PR |
| Р-З1-8 | `acceptInvitation(session, secret, origin)` і `workspaces(session, origin)` беруть `RequestOrigin`; T3 першою кличе `checkRequestOrigin` (`server/origin.ts`); `inProcess` прийняттю відмовляє; Server Functions шаблону йдуть через `guardRequest` (`template/src/server/request-guard.ts`) | спека запрошень §5, §7 — внесено в цьому PR |
| Р-З1-10 | Видача в T3 — окрема фаза (`server/phase.ts`): без хуків, без декодування рядка каталогу, без запису в набір змін і без сигналу; звичайна `runPhase` для неї не годиться | немає |
| Р-З1-9 | Результат `issueInvitation` — окремий варіант рядка операції в `CommandResult` (`model/runtime/result.ts`) і в результаті форми передачі (`model/runtime/wire.ts`, `server/data-handler.ts`), поза урізанням бюджету відповіді (`server/response-budget.ts`) | спека запрошень §4 — внесено в цьому PR |

## 5. Інтерфейси

| Дає блок | Кому | Форма |
| --- | --- | --- |
| операція `{ action: "issueInvitation", object, id }` і її рядок результату `{ secret, expiresAt }` | T4, застосунок, Т1 | `model/runtime/operation.ts`, `envelope.ts`, `result.ts`, `wire.ts` |
| `runtime.acceptInvitation(session, secret, origin)` → `{ scopeKind, scope, member }` | host, Т1 | `server/runtime.ts` |
| `runtime.workspaces(session, origin)` → `[{ scopeKind, scope, member, root }]` | host, Т1 | `server/runtime.ts` |
| коди `invitation.invalid`, `invitation.already-member`, `invitation.rate-limited`, `invitation.not-pending` | застосунок, Т1 | `model/runtime/core.ts` (відмови SQL), `model/runtime/errors.ts` |
| `invitations` у `project.meta.json`; прапорець і операції каталогу рантайму | T3, Т1 | `model/schemas/project.ts`, `model/runtime/catalog.ts`, `client-catalog.ts`, `compiler/runtime-catalog.ts` |

Бере блок: функції фактів, знімок актора й черга перевірок прав
(`compiler/rights/guard-units.ts`, `functions.ts`, `actor-snapshot.ts`),
ядра довідника (`compiler/catalog-command/*`), тригер ефектів
(`compiler/rights/effects-units.ts`), перевірку походження (`server/origin.ts`).

## 6. Інваріанти безпеки

Кожен тримає тест (DB на профілі `postgres`, де не сказано інше), що червоніє
на названій мутації.

| # | Інваріант | Мутація, на якій тест червоний |
| --- | --- | --- |
| І1 | Прийняття переносить у права початку рівно набір видачі одного учасника | дописати у входи знімка всі призначення скоупу (чи всі живі призначення учасника замість набору видачі) |
| І2 | Видачу судить ⊆ зі станом «до» = ∅ | «до» ключа `invitation` — перший образ журналу прав (адміністратор прав без ролі власника перевидає запрошення з роллю власника — проходить) |
| І3 | Зміна призначень, кастомної ролі чи дельти після видачі робить секрет недійсним | порівнювати набір видачі без відбитка дельт (зміна дельти в режимі обслуговування проходить) |
| І4 | Понад 10 невдалих спроб на годину — `rate-limited` без пошуку секрету й без рядка журналу | прибрати перевірку ліміту; писати рядок на `rate-limited` |
| І5 | Невідомий, сплилий, використаний, змінений секрет — один код | окремий код для `expired` |
| І6 | Під командою рядок членства вставляється лише з порожнім користувачем чи з актором | прибрати умову вставки в тригері ефектів |
| І7 | Прийняття відмовляє анонімній сесії, сесії з `act` і транзакції з наявним знімком актора | прибрати перевірку `act`; прибрати перевірку заголовків знімка на вході |
| І8 | `delete` довідника членства видаляє лише рядок учасника, що очікує | прибрати умову «користувач порожній» |
| І9 | Секрет не потрапляє в базу, журнал, лог і текст помилки; хеш не потрапляє в журнал | писати секрет чи хеш у журнал (пошук рядка секрету й хешу в рядках `simetra.*` і захопленому лозі) |
| І10 | `invitation_journal_of` читає лише власник `administerRights` скоупу; ролі застосунку не мають грантів на таблиці запрошень; `EXECUTE` лише `simetra_command` — функції видачі, `invitation_put` і прийняття; функція журналу — як `rights_journal_of` (ролі аналізу, спека прав §5.1) | прибрати гейт; видати `SELECT` ролі запиту |
| І11 | Паралельна зміна набору видачі не переноситься в права прийнятого | крок 5 без `FOR SHARE` і без обох звірок набору (кроку 5 і повторної після кроку 8) — зміна, що тримала рядок до виклику, прийнята з новою роллю |
| І12 | Видача в сесії з `act` — `command.forbidden` (unit T3 і DB); запобіжник `agentWriteRefusal` з `rightsWrite: false` відмовляє пакету з `issueInvitation` (unit) | прибрати перевірку `act` у T3 і в `invitation_put`; прибрати гілку `issueInvitation` з `agentWriteRefusal` |
| І13 | Прийняття з чужого походження чи `inProcess` — відмова до бази (unit T3) | прибрати `checkRequestOrigin` з `acceptInvitation` |
| І14 | Інструмент даних designer не виконує `issueInvitation` ні з `--agent`, ні без нього, ні з `--allow-rights-write` (DB-тест designer) | прибрати відмову з інструмента даних |
| І15 | Рядок результату видачі не губиться урізанням бюджету відповіді; видача не дає змін і сигналу | урізати рядок видачі разом з іншими у `fitRunResult`; пустити видачу звичайною фазою |

## 7. Частини

| Частина | Обсяг | Готово, коли |
| --- | --- | --- |
| A1. Видача (DB, T1) | задачі 0–4 | `run-tests db --filter invitations-issue` і цільові `unit` зелені; І2, І3 (видача), І6, І8, І10, І12 (DB) — мутації червоні |
| A2. Прийняття (DB, T1) | задача 5 | `run-tests db --filter invitations-accept` зелений; І1, І3, І4, І5, І7, І9 (база), І11 — мутації червоні |
| B. T0, T3, шаблон | задачі 6–8 | цільові `unit` зелені; DB-тест T3 наскрізь зелений; І9 (лог і помилки), І12 (T3), І13, І14, І15 — мутації червоні |

## 8. Задачі

| # | Задача | Модулі | Готово, коли | Після | Перевірка |
| --- | --- | --- | --- | --- | --- |
| 0 | Якорі | план | `orient --plan` і `doc anchors` без розбіжностей; розбіжність — архітекторці | — | `doc anchors` |
| 1 | Модель і компілятор | `model/schemas/project.ts` (`invitations.expiresInHours` 1…8760, без значення за замовчуванням); дія `acceptInvitation` за Р-З1-2 (`model/kinds/actions.ts`, `catalog.ts`, `compiler/rights/expand.ts`, `contracts.ts`, `model/schemas/rights.ts`, `compiler/rights/role-checks.ts`); `compiler/catalog-command/contracts.ts` (`actionsOf`: `delete` довідника членства виду з запрошеннями) і `compiler/access-units.ts` (грант `DELETE`); `compiler/diagnostics.ts`, `messages.ts` (`rights.invitations-unused`, `rights.invitation-subscription`, `rights.platform-action`); `compiler/stages/links.ts` (SQL-підписка на `UPDATE` довідника членства — наявна перевірка судить лише `WRITE_EVENTS`, тож подію `UPDATE` треба розрізнити) | unit: схема відмовляє поза межами; хеш знімка проєкту без ключа незмінний; три діагностики, зокрема `withAction` з `acceptInvitation`; `grantAll`/`fullAccess` не дають `acceptInvitation`; `operations.delete` лише на довіднику членства виду з запрошеннями; компіляція проєкту з довідником членства не падає | 0 | `run-tests unit --changed` |
| 2 | Правила тригера ефектів | `compiler/rights/effects-units.ts` (`membershipChecks`: вставка — користувач порожній чи актор; `DELETE` — лише порожній користувач; дія `acceptInvitation` — лише колонка користувача) | DB: І6, І8 і `effect` на чужій вставці; творець тенанта й режим обслуговування проходять (`tenant-creation.db.test.ts` зелений); наявний DB-тест, що вставляє чужого учасника під командою, — розвилка архітекторці, не послаблення | 1 | `run-tests db --filter invitations-issue` |
| 3 | Сховище й існування | `compiler/rights/admin-tables.ts` (`invitations`, `invitation_journal`, індекс спроб, без грантів ролям застосунку), функція `invitation_journal_of` (гейт як `rights_journal_of`), тригери існування на довіднику членства | DB: І10; видалення учасника → запис зник, журнал `cancelled`/`deleted`; заповнення в режимі обслуговування → `cancelled`/`filled` | 1 | `run-tests db --filter invitations-issue` |
| 4 | Видача | генератор входів набору видачі (Р-З1-1) у `compiler/rights/functions.ts`; ядро `<членство>_invitation_issue` (`compiler/catalog-command/units.ts`); definer `invitation_put` (модуль поруч із `root-creator-units.ts`): контекст, відмова `act`, знімок факту `rights`, набір видачі з відбитками дельт, журнал; ключ `invitation` у `guard-units.ts`; відмова `not-pending` — запис у `COMMAND_CORE_ERRORS` (`model/runtime/core.ts`) | DB: видача й повторна видача; `not-pending`; `no-right` без `administerRights`; І2 (власник проходить, адміністратор прав без ролі власника — `escalation`); видача в одному пакеті зі створенням учасника й призначень проходить; І12 на рівні бази | 2, 3 | `run-tests db --filter invitations-issue` |
| 5 | Прийняття | функція `invitation_accept` (Р-З1-3, Р-З1-4; новий модуль поруч із `root-creator-units.ts`): кроки 1–10 спеки §5; входи знімка — генератором Р-З1-1; відповіді значенням | DB: сценарії спеки §9 (роль рівня скоупу, контейнерна, кастомна, з `fullAccess`; сплилий, невідомий, використаний, змінений; ліміт; `already-member` у ліміті; паралельне призначення — `escalation`); мутації І1, І3, І4, І5, І7, І11 червоні | 4 | `run-tests db --filter invitations-accept` |
| 6 | Контракти T0 і каталог | `model/runtime/operation.ts`, `envelope.ts` (варіант `issueInvitation`), `result.ts` і `wire.ts` (варіант рядка результату, Р-З1-9), `model/runtime/errors.ts` (чотири коди), `model/runtime/catalog.ts` і `client-catalog.ts` (`invitations: true`, `operations.issueInvitation`, `operations.delete`), `compiler/runtime-catalog.ts` | unit: форма передачі запиту й результату туди й назад; каталог несе операції лише на довіднику членства виду з запрошеннями; `kernelHash` інших записів незмінний | 4 | `run-tests unit --changed` |
| 7 | T3 | `server/runtime.ts`, `server/phase.ts`, `server/errors.ts`, `server/data-handler.ts`, `server/response-budget.ts`, `server/agent/write-refusal.ts`, `server/agent/verbs.ts`; `packages/designer/src/tools/data-tools.ts`: окрема фаза видачі (Р-З1-10); генерація секрету (`crypto.randomBytes(32)`, base64url), хеш, виклик ядра, відмова `act`; рядок результату поза урізанням; `acceptInvitation` з `checkRequestOrigin` і власною транзакцією, фіксація відповіді `failed` і мапінг кодів; `workspaces` над `rights_my_scopes()` і читанням кореня під claims | DB-тест T3 наскрізь (`invitations-runtime`): видача через обробник даних повертає секрет → прийняття → наступна команда за роллю; unit: І12 (T3), І13, І15 (великий змішаний пакет понад бюджет — рядки каталогу урізано, рядок видачі лишився; `changes` порожні, сигналу немає); DB designer: І14; І9 — секрету немає в захопленому лозі й тексті помилки | 5, 6 | `run-tests db --filter invitations-runtime`, `run-tests db --filter data-tools`, `run-tests unit --changed` |
| 8 | Шаблон | `packages/create-simetra-app/template/src/server/` — Server Functions `acceptInvitation` і `workspaces` через `guardRequest`; маршрут прийняття за Р-З1-5 | unit шаблону: секрет — з тіла `POST`, не з URL; виклик лише після дії користувача; лінт шаблону зелений | 7 | `run-tests unit --changed` |

Нотатки виконавиці:

- Порядок кроків функції прийняття, межі транзакції й форму відповідей бери
  зі спеки §5 дослівно; відхилення — розвилка до архітекторки.
- Тест І11 — дві сесії; синхронізуй точкою в тесті, а не таймером.
- Метаданих довідника членства з запрошеннями в шаблоні може не бути —
  фікстуру для DB-тестів бери з `test/db/fixtures`, шаблону не змінюй.

## 9. Задача 0

Перед A1: `orient --plan docs/superpowers/plans/2026-11-30-consumer-invitations.md`
і звірка якорів §4, §5, §8 з кодом; розбіжність — виправити план у тій самій
гілці й сказати архітекторці. Поправки спеки за Р-З1-5…Р-З1-9 уже внесено в
PR цього плану.

## 10. Задачі власника

Немає.

## 11. Підсумок аудиту

Раунд 1 — дві лінзи Opus: «план проти спеки й коду» (3 major, 2 minor) і
«безпека й старе покоління» (2 безпекові major, 2 minor). Виправлено: генератор
входів набору видачі (Р-З1-1), механізм платформної дії (Р-З1-2), рядок
результату видачі (Р-З1-9), коди відмов SQL у `core.ts`, відмова `act` на
видачі (Р-З1-7), походження запиту прийняття (Р-З1-8), власник правила
квитанції (Р-З1-6); відкликання видавця записано в спеці як прийняте
обмеження. Дві безпекові major у зоні запрошень — `codex-audit`: 3 major, 1
minor, усі прийнято (MCP `data-command` без `act`, мапа дієслів агента, окрема
фаза видачі Р-З1-10, тест бюджету відповіді). Раунд 2 — Opus «безпека» на diff:
0 blocker, 0 major, 1 minor (тест гілки `agentWriteRefusal`, додано до І12) і
розбіжність фільтрів входів зі спекою §5 (виправлено в спеці). Спростованих
знахідок немає. Підсумок: 0 blocker, 0 безпекових major.
