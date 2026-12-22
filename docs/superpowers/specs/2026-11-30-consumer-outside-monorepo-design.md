# Споживач поза монорепо: запрошення, права контейнера, тестовий вхід

Issue: #501 — статус лише в GitHub (`track`), не в цьому файлі.
Глосарій: [`docs/GLOSSARY.md`](../../GLOSSARY.md) · ADR:
[ADR-0149](../../adr/0149-invitation-acceptance-named-path.md),
[ADR-0150](../../adr/0150-container-implicit-own-row-read.md),
[ADR-0151](../../adr/0151-container-binding-chain.md),
[ADR-0152](../../adr/0152-consumer-testing-entry.md).
Частини: спека [запрошень](2026-11-30-invitations-design.md), спека [прав контейнера](2026-11-30-container-rights-design.md), спека
[тестового входу](2026-11-30-consumer-testing-design.md). Огляд тримає мету, блоки, інтерфейси й малі блоки Н1 і Г1.
Уточнює спеку прав `4bf37418b:docs/superpowers/specs/2026-10-17-rights-design.md` §2 (Рх21), §3, §4.1, §4.3, §4.6, §5.1,
§5.2, §7, Додаток А, спеку П4 `13a014d4c:docs/superpowers/specs/2026-10-26-p4-runtime-design.md` §6.1, §6.3, §6.4, §6.6, §6.15,
§6.16, спеку П4-B `23821e1c7:docs/superpowers/specs/2026-11-05-p4-b-client-data-design.md` §9.1, [спеку
системної схеми й користувачів](2026-10-07-system-schema-users-design.md) С6,
§8, [спеку промоції](2026-10-06-promotion-design.md) §9.8, [спеку публічної
частини](2026-11-25-public-app-part-design.md) §2 і [спеку
П4-D](2026-11-08-p4-d-hosts-design.md) §5.5; правила, що стали хибними,
переписано на місці, а в частинах — механізми.

## 1. Мета

Застосунок-споживач поза монорепо ставить Simetra з npm, тримає схему в
продакшні й дані пише командами. Йому бракує п'яти речей платформи: вступу
людини до тенанта за запрошенням, читання контейнера власниками ролей у ньому
й прив'язки до контейнера через кілька об'єктів, публічного тестового входу,
назв ролей для екрана призначення і документованих маркерів стану подання для
e2e. Після цієї спеки кожна з них — механізм платформи з правилом, тестом і
власником, а застосунок не пише їх сам.

## 2. Поза спекою

- Надсилання листа із запрошенням — код застосунку через його порт пошти
  ([спека публічної частини](2026-11-25-public-app-part-design.md) §5.5);
  платформа віддає секрет один раз (спека [запрошень](2026-11-30-invitations-design.md) §4).
- Попередній перегляд запрошення за секретом (назва тенанта до прийняття) —
  немає: секрет служить лише прийняттю (ADR-0149).
- Вихід учасника зі скоупу, недійсність учасника — окремо
  ([спека системної схеми](2026-10-07-system-schema-users-design.md) §12).
- Хук застосунку на подію «учасник прийняв запрошення» — з першим запитом;
  подію несе журнал запрошень (спека [запрошень](2026-11-30-invitations-design.md) §6).
- Прибирання старих записів журналу запрошень — разом із регламентними
  завданнями П3.
- Шляхи довільної довжини для `ownership` і `access` — лише `containerBinding`
  отримує ланцюжок (спека [прав контейнера](2026-11-30-container-rights-design.md) §2); `ownership` і `access` лишаються
  з двома кроками.
- `description` ролі й набору прав — разом з екраном матриці ролей.
- Стек розробника споживача й вимоги до кластера — #503; шаблон поза
  монорепо й `db:setup` споживача — #502.

## 3. Блоки

| Блок | Обсяг | Готово, коли | Залежить від |
| --- | --- | --- | --- |
| З1. Запрошення | закриття прямої вставки чужого учасника; таблиці `simetra.invitations` і `simetra.invitation_journal`; ядро видачі й функція `invitation_put` з набором видачі й ключем ⊆ `invitation`; ядро `<t>_delete`, грант `DELETE` і `operations.delete` довідника членства виду з запрошеннями; функція прийняття з винятком ⊆ і дія `acceptInvitation` у реєстрі; налаштування проєкту `invitations`; операції T3 `issueInvitation`, `acceptInvitation`, читання `workspaces`; коди помилок; компілятор і каталог (спека [запрошень](2026-11-30-invitations-design.md)) | тести §9 спеки [запрошень](2026-11-30-invitations-design.md) зелені, зокрема три мутації червоні | — |
| К1. Права контейнера | скіл споживача `packages/designer/skills/simetra-metadata/references/people-and-rights.md` (форма прив'язки); `rights_container_held`, неявне читання власного рядка контейнера (`rightsPredicates`, політика, пояснення, поле знімка клієнта, обчислювач T4); `containerBinding` — один реквізит, ланцюжок з копіями; тригер переприв'язування; вкладений контейнер (спека [прав контейнера](2026-11-30-container-rights-design.md)) | тести §4 спеки [прав контейнера](2026-11-30-container-rights-design.md) зелені, зокрема конкурентне переприв'язування в ланцюжку з трьох рівнів і еквівалентність обчислювача T4; гейт планів ([Права](../../architecture/rights.md) «Форма предиката») на ланцюжку | — |
| Т1. Тестовий вхід | вхід `@simetrajs/designer/testing`: мапа `exports` і вхід збірки designer з типами; шаблон і база на прогін, користувач, рантайм від імені користувача, учасник в обхід запрошення, сесія, скринька пошти, стенд сигналів, перевірка бази розробника; транспорт скриньки e2e-збірки шаблону; заборони production (спека [тестового входу](2026-11-30-consumer-testing-design.md)) | `pnpm test:packaging` (з `publint` і `attw`): стороння тека-споживач імпортує вхід і проходить сценарій §5 спеки [тестового входу](2026-11-30-consumer-testing-design.md); негативні тести §4 і §5 там же зелені | З1 (`workspaces`, коди), Г1 (`VIEW_SELECTORS`), #502 (`db:setup` споживача), #503 (стек розробника) |
| Н1. Назви ролей | `title` у `Role` і `RightsSet` (T0); розділи `roles` і `rightsSets` у спільній частині каталогу (§5.4) | unit T0 і T1: `title` необов'язковий, хеш знімка проєкту без `title` незмінний; `client-catalog.json` несе розділи; `kernelHash` незмінний | — |
| Г1. Маркери подання | `data-hydrated` ставить T6; `data-view-state` і `data-writes` на `[data-region]` ставлять хости T5 (§5.5) | unit T5 і T6 на атрибути; e2e шаблону чекає маркерів замість таймерів у `settle` | — |

## 4. Інтерфейси

| Інтерфейс | Вид | Блок-власник | Споживачі | Де визначено |
| --- | --- | --- | --- | --- |
| `simetra.invitations`, `simetra.invitation_journal`, `simetra.invitation_journal_of` | таблиці, SQL | З1 | — | спека [запрошень](2026-11-30-invitations-design.md) §2 |
| операція `issueInvitation` (`operationSchema` T0, форма передачі); методи T3 `acceptInvitation`, `workspaces` | API T0/T3 | З1 | Т1, застосунок | спека [запрошень](2026-11-30-invitations-design.md) §4, §5, §7 |
| коди `invitation.*` | помилки | З1 | Т1, застосунок | спека [запрошень](2026-11-30-invitations-design.md) §4, §5 |
| `invitations` у `project.meta.json` | файл | З1 | — | спека [запрошень](2026-11-30-invitations-design.md) §1 |
| дія `acceptInvitation` довідника членства | реєстр видів | З1 | — | спека [запрошень](2026-11-30-invitations-design.md) §5 |
| `operations.issueInvitation`, `operations.delete` довідника членства, прапорець `invitations` каталогу рантайму | файл | З1 | Т1 (`createTestRuntime` бере каталог) | спека [запрошень](2026-11-30-invitations-design.md) §8 |
| `simetra.rights_container_held`; поле `heldContainers` знімка прав клієнта | SQL, схема T0 | К1 | T4 (обчислювач) | спека [прав контейнера](2026-11-30-container-rights-design.md) §1 |
| політика `<t>_read_as_container` і рядок пояснення `read_as_container` | SQL | К1 | — | спека [прав контейнера](2026-11-30-container-rights-design.md) §1 |
| форма `containerBinding` (один реквізит) | схема T0 | К1 | — | спека [прав контейнера](2026-11-30-container-rights-design.md) §2 |
| вхід `@simetrajs/designer/testing` | API пакета | Т1 | застосунок | спека [тестового входу](2026-11-30-consumer-testing-design.md) §2 |
| формат скриньки пошти (`SIMETRA_TEST_MAIL_FILE`) | файл | Т1 | транспорт e2e-збірки шаблону | спека [тестового входу](2026-11-30-consumer-testing-design.md) §2 |
| `assertDevelopmentDatabase` | API пакета | Т1 | запобіжник даних designer, скрипти шаблону | спека [тестового входу](2026-11-30-consumer-testing-design.md) §3 |
| `title` ролі й набору прав; розділи каталогу `roles`, `rightsSets` | схема T0, файл | Н1 | T5 (екран призначення) | §5.4 |
| атрибути `data-hydrated`, `data-view-state`, `data-writes` | DOM | Г1 | Т1 (`VIEW_SELECTORS`), e2e застосунку | §5.5 |

## 5. Блоки докладно

### 5.1 З1. Запрошення

Частина: [запрошення](2026-11-30-invitations-design.md).

### 5.2 К1. Права контейнера

Частина: [права контейнера](2026-11-30-container-rights-design.md).

### 5.3 Т1. Тестовий вхід

Частина: [тестовий вхід](2026-11-30-consumer-testing-design.md).

### 5.4 Н1. Назви ролей

- T0: `Role` і `RightsSet` мають необов'язковий `title: LocalizedString`
  (`packages/simetra/src/model/schemas/rights.ts`). Без значення за
  замовчуванням: хеш знімка проєкту без `title` не змінюється. `description`
  лишається відкладеним (§2).
- Каталог: обидва каталоги — `runtimeCatalogSchema`
  (`packages/simetra/src/model/runtime/catalog.ts`) і `clientCatalogSchema`
  (`packages/simetra/src/model/runtime/client-catalog.ts`) — отримують
  однакові поля верхнього рівня `roles: [{ id, name, title?, level, order?,
  assignable, fullAccess }]` і `rightsSets: [{ id, name, title? }]`
  (`level` — `global`, `everyUser`, `{ scopeKind: <id> }` чи
  `{ container: <id> }`); порядок — за `order`, ролі без `order` — у кінці, далі за
  `name` (каталог віддзеркалює метадані: позицію не вигадує); полів немає в
  проєкті без ролей. `kernelHash` записів об'єктів вони не змінюють.
- Екран призначення показує `title` мовою інтерфейсу, без нього — `name`.
  Рядок «Ролей» несе UUID архетипу, тож назву архетипу клієнт бере з
  `roles` за `id`.

### 5.5 Г1. Маркери стану подання

Документований контракт DOM для тестів застосунку; атрибути є й у
production-збірці. Глобали оракула (`window.__oracle*`) лишаються лише в
e2e-збірці ([спека П4-D](2026-11-08-p4-d-hosts-design.md) §5.5).

| Атрибут | Де | Значення | Хто ставить |
| --- | --- | --- | --- |
| `data-hydrated="true"` | `<html>` | раз, після кінця гідратації | T6: `markHydrated` оболонки (`packages/simetra/src/shell/hydration.ts`), яку кличе ефект гідратації кореня шаблону (`visibility.ts`) |
| `data-view-state` | `[data-region="list"]` і `[data-region="card"]` (внутрішні області картки — ні) | стан вибірки ([ядро даних клієнта](../../architecture/client-data.md) «Стани рядка й правило стабільності»): `loading` — вибірка `loading` (даних ще немає); `refreshing` — вибірка `refreshing`; `ready` — решта | хости T5 (`packages/simetra/src/ui/view-markers.ts`) |
| `data-writes` | ті самі області | `pending` — хоч один рядок області в стані `pending` чи `unknown` ([ядро даних клієнта](../../architecture/client-data.md) «Стани рядка й правило стабільності»); інакше `idle` | хости T5 (`packages/simetra/src/ui/view-markers.ts`) |

Рядки лишаються з `data-state` (§5.5 спеки П4-D). Тест чекає селектора
`html[data-hydrated] [data-region="list"][data-view-state="ready"][data-writes="idle"]`
замість таймера.

## 6. Безпека й цілісність даних

Безпека запрошень, прав контейнера й тестового входу — у розділах безпеки
їхніх частин. Блок Н1 відкриває клієнту лише метадані ролей (імена, назви,
рівні), які й так видно з контракту прав; блок Г1 даних рядків не додає.

**Наслідки для наявних застосунків.** Ядро `delete` довідника членства виду
з запрошеннями робить чинними наявні гранти `delete` на ньому (спека
[запрошень](2026-11-30-invitations-design.md) §4).

## 7. Відкриті питання

Немає.
