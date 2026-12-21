# Маршрут прийнятої бази Supabase на профіль `postgres`: правила поверхонь, імпорт облікових записів, перший вхід

Issue: #494 — статус живе в GitHub (`track`), не в цьому файлі
Glossary: [`docs/GLOSSARY.md`](../../GLOSSARY.md) · ADR: [ADR-0179](../../adr/0179-supabase-base-adopted-on-postgres.md), [ADR-0180](../../adr/0180-account-import-without-passwords.md), [ADR-0048](../../adr/0048-account-deletion-invalidates-user.md), [ADR-0049](../../adr/0049-session-contract-current-user-id.md), [ADR-0094](../../adr/0094-policy-function-nullary-set.md), [ADR-0160](../../adr/0160-external-writer-outside-project.md)
Parent: [профіль `postgres`](2026-11-08-postgres-profile-design.md) (§4 «Ідентичність», §9 «Перехідного PostgREST немає»)
Mechanisms touched: [Шаблон host-а](../../architecture/host-template.md) «Сесія й claims»; провізія користувачів ([системна схема й користувачі](2026-10-07-system-schema-users-design.md) §5); тестовий вхід designer ([тестування споживача](2026-11-30-consumer-testing-design.md)); скіл `simetra-adoption` (`packages/designer/skills/simetra-adoption/SKILL.md`)

## 1. Мета

Застосунок, що живе на Supabase, переходить на профіль `postgres` одним
прийомом (ADR-0179): його схема стає `CustomTable` на чистому Postgres, його
користувачі — облікові записи Better Auth з тими самими UUID, а дані
лишаються прив'язаними до тих самих рядків «Користувачів». Кожна поверхня
Supabase має одне закрите правило переходу; платформа не тримає шимів
Supabase. Після роботи оператор має порядок кроків, команду імпорту
облікових записів і діагностики, що називають правильну заміну, а
імпортований користувач входить уперше без пароля.

## 2. Поза обсягом

- Дефекти зворотного кругу `introspect` на `postgres` (обгортка
  `current_user_id` з псевдонімом, схема розширення, `EXECUTE` ролей API) —
  #980.
- Форма перевірки запису для дослівних політик (`INSERT`, нові значення
  `UPDATE`) — #981; одне правило атома множини — #985.
- `USAGE` схеми застосунку в `policyRoles`, таблиці без одноколонкового
  uuid-ключа, сховище секретів замість Supabase Vault — #982 пп. 1, 3, 4.
- Байти файлів Storage і їхній перенос — порт файлів (#128).
- Сигнали прийнятих таблиць — після промоції (запис командами пише outbox).
- Переписування дампу споживача (трансформер) — робота споживача за
  правилами §5.1; платформа його не постачає.
- Ревізія всіх шляхів створення облікового запису й провізії (testing,
  імпорт, `dev-user`, службові користувачі, агенти) — окреме issue після
  цієї спеки; тут — лише спільне ядро для `createTestUser` і імпорту.

## 3. Блоки

Усі блоки — одна гілка й один PR #494; порядок задає «Залежить від».

| Блок | Обсяг | Готово, коли | Залежить від |
| --- | --- | --- | --- |
| М1 Ядро запису облікового запису | модуль ядра в `@simetrajs/designer` (§5.2); `createTestUser` переходить на нього | `createTestUser` пише лише через ядро; тест-сторож: рядок `better_auth."user"` у `packages/designer/src` створює лише ядро; unit і DB-тести ядра §5.2 зелені | — |
| М2 Імпорт облікових записів | відмова `provision_user` для недійсного користувача (генератор `packages/simetra/src/compiler/platform/units.ts`); `importAccounts` (§5.3), вхід `@simetrajs/designer/accounts`, скрипт шаблону `import-accounts.mjs` у `packages/create-simetra-app/template/scripts` | DB-тести §5.3 зелені на стеку `postgres` з таблицею справжньої міграції Better Auth | М1 (`writeAccount`, перевірка id) |
| М3 Охоронець прив'язки | `user.validateUserInfo` шаблону відмовляє прив'язці другого облікового запису провайдера (§5.4) | DB-тести §5.4 зелені, зокрема через `/sign-in/social` для імпортованого користувача | М2 (імпортований рядок у тестах) |
| М4 Діагностика функції сесії іншого профілю | компілятор: виклик функції провайдера, якої профіль не має, — власний код із заміною (§5.5) | unit-тести §5.5 зелені; мутація перевірки — червоний тест | — |
| М5 Документи маршруту | скіл `simetra-adoption` (розділ маршруту, запит вибірки облікових записів), документ шаблону про перший вхід, [Шаблон host-а](../../architecture/host-template.md) «Сесія й claims» | `doc anchors` і `doc lint` чисті; запит вибірки скілу називає лише поля `ImportedAccount` | М2, М3, М4 |

## 4. Інтерфейси

| Інтерфейс | Вид | Блок-власник | Споживачі | Де визначено |
| --- | --- | --- | --- | --- |
| `writeAccount` (внутрішній модуль designer) | API | М1 | `createTestUser`, `importAccounts` | §5.2 |
| перевірка id облікового запису (функція модуля ядра) | API | М1 | `importAccounts` (передперевірка) | §5.2 |
| `importAccounts`, `parseAccountsFile`, `ImportedAccount`, `AccountImportReport` | API (`@simetrajs/designer/accounts`) | М2 | скрипт шаблону, тести | §5.3 |
| файл облікових записів (JSON Lines, схема `ImportedAccount`) | формат файлу | М2 | оператор, запит вибірки скілу | §5.3 |
| `import-accounts.mjs` у `packages/create-simetra-app/template/scripts` | CLI шаблону | М2 | оператор | §5.3 |
| коди `accounts.id-not-accepted`, `accounts.id-not-kept` | повідомлення | М1 | `importAccounts`, `createTestUser`, оператор | §5.2 |
| інші коди `accounts.*` | повідомлення | М2 | оператор, агент | §5.3 |
| відмова провізії для недійсного користувача (SQLSTATE класу платформи) | поведінка БД | М2 | ядро (`accounts.user-invalid`), будь-який провайдер | §5.3; системна схема §5 |
| охоронець прив'язки в `authOptions` (`user.validateUserInfo`) | поведінка host-а | М3 | вхід користувача | §5.4 |
| `sql.provider-function-foreign` | діагностика компілятора | М4 | `introspect`, `check`, агент | §5.5 |

## 5. Блоки детально

### 5.1 Маршрут: порядок і правила поверхонь

**Порядок прийому** (оператор; кроки 1–3 — спека профілю `postgres` §4.2):

1. `simetra roles` від суперкористувача.
2. Міграція Better Auth від `simetra_auth`.
3. `simetra roles` ще раз (гранти власника на `better_auth."user"`).
4. `plan` → `apply` метаданих лише з `project.meta.json` і каталогу
   «Користувачі»: функція `current_user_id()` і тригери провізії
   генеруються лише з шаром «Користувачів» (`hasSessionUser`,
   `packages/simetra/src/compiler/platform/units.ts`).
5. Імпорт облікових записів (§5.3) від `simetra_auth`: тригер провізії дає
   рядки «Користувачів» з тими самими UUID.
6. Схема застосунку з дампу, переписана за таблицею нижче, від
   `simetra_owner`; дані — після неї.
7. `introspect` → `diff`. На чистому прийомі `diff` показує одну
   відмінність — заміну подання `simetra.kind_labels`: реєстр видів у базі
   ще знає лише «Користувачів».
8. `apply` закриває цю відмінність; повторний `diff` порожній — прийом
   завершено.

**Правила поверхонь Supabase** (закриті: поверхня поза таблицею — відмова
компілятора чи `introspect`, а не новий виняток):

| Поверхня | Правило |
| --- | --- |
| `auth.users` | облікові записи — імпорт §5.3; рядків `auth.*` у дампі немає |
| зовнішній ключ на `auth.users` | на ключ «Користувачів» з `ON DELETE NO ACTION` (чи `RESTRICT`); `CASCADE` і `SET NULL` не переносяться: рядок «Користувачів» не видаляється (ADR-0048), а `CustomTable` на таблицю виду інших дій не має (`customTable.fk-action-on-kind-table`) |
| зовнішній ключ на `better_auth."user"` | не пишеться (ADR-0048) |
| читання `auth.users` у SQL застосунку | немає: власник не має `SELECT` на `better_auth."user"`; поле облікового запису, потрібне SQL (email), застосунок тримає у власній колонці чи реквізиті «Користувачів» |
| `auth.uid()` | `(select simetra.current_user_id())` (ADR-0049); у `DEFAULT` параметра функції — голий виклик, бо Postgres не пускає туди підзапит |
| `auth.jwt()` | відповідника немає: claims `postgres` — лише `sub` і `is_anonymous` (ADR-0062); власні claims (тенант, можливості) переходять у дані застосунку, гілки на них знімаються |
| `auth.role()` | за значенням: `'authenticated'` → `(select simetra.current_user_id()) IS NOT NULL`; `'anon'` → `(select simetra.current_user_id()) IS NULL`; `'service_role'` — відповідника немає: гілка знімається, бо серверний клієнт оператора обходить RLS логіном з `BYPASSRLS` (ADR-0160). `current_user_id() IS NULL` ніколи не заміняє перевірку `service_role`: він істинний і для гостя, анонімної сесії й логіна оператора |
| хелпер політики з параметром користувача | знімається: він — оракул чужих прав (ADR-0094) |
| хелпер політики з параметром тенанта чи ресурсу | функція множини без параметрів за ADR-0094 і атом `<ключ> IN (SELECT f())`; перевірка запису — #981 |
| `service_role`, PostgREST, `.rpc()` | зовнішні клієнти оператора (ADR-0160): логін оператора з `BYPASSRLS` лише для сервера, не член ролей платформи; гранти ролям Supabase (`anon`, `authenticated`, `service_role`) і політики `TO service_role` не переносяться; знімаються потаблично з промоцією |
| гранти `anon` / `authenticated` | на `simetra_anon` / `simetra_user`, лише `SELECT`, `INSERT`, `UPDATE`, `DELETE`; `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` не переносяться |
| `ALTER DEFAULT PRIVILEGES` | не переносяться |
| Storage (`storage.objects`, бакети) | порт файлів (#128); політик на `storage.*` немає |
| Realtime (`realtime.broadcast_changes`, тригери `*_broadcast`, publication `supabase_realtime`) | прибираються; сигнали — після промоції |
| Supabase Vault | поза маршрутом (#982 п. 4) |
| розширення Supabase (`pg_cron`, `supabase_vault`, `pgtap`, `hypopg`, `index_advisor`, `pg_stat_statements`) | не переносяться; дозволене розширення — `WITH SCHEMA extensions` від суперкористувача до кроку 6 |
| `OWNER TO` у дампі | прибирається: власник об'єктів — роль сесії `simetra_owner` |

**Видалення облікового запису.** `auth.admin.deleteUser` з каскадом
зовнішніх ключів стає видаленням облікового запису Better Auth: тригер
недійсності видаляє `identities` і ставить `invalid` у «Користувачах»,
рядок «Користувачів» і дані, що на нього посилаються, лишаються
(ADR-0048). Поведінку тримають наявні тести
`packages/simetra/test/db/platform-users.postgres.db.test.ts`:
«deleting the account as Better Auth does removes the identity and keeps
the user invalid» і «a second insert of the same Better Auth id is 23505 on
its key and keeps one user» (UUID зберігається при вставці). Нового тесту
блок не додає.

### 5.2 М1 Ядро запису облікового запису

Новий модуль `accounts/write-account.ts` у `packages/designer/src`, не
експортується з пакета як окремий API. `writeAccount(ctx, account)` пише
один рядок `better_auth."user"` і, з паролем, обліковий запис `credential`
— одним записом у транзакції адаптера. Вхід: `id` (необов'язковий),
`email`, `name` (рядок, може бути порожнім), `emailVerified`, `createdAt`
(необов'язковий), `password` (необов'язковий), `deleted` (необов'язковий,
типово `false`). Контекст — частина `await auth.$context`, яку читає ядро
(структурний тип, як `TestingAuthContext`; Better Auth лише
devDependency designer).

Правила:

- `email` пишеться нижнім регістром.
- Заданий `id` — UUID версій 1–5 з варіантом RFC 9562 (`[89ab]` у 17-му
  символі): той самий регулярний вираз, з яким Better Auth 1.7.12 за
  `generateId: "uuid"` приймає явний id (`@better-auth/core`
  `dist/db/adapter/get-id-field.mjs`); інакше відмова
  `accounts.id-not-accepted` до будь-якого запису. Перевірка — експортована
  функція модуля, нею ж користується передперевірка імпорту (§5.3).
- Хеш пароля (`ctx.password.hash`) рахується до транзакції.
- Транзакція — `ctx.adapter.transaction(trx => …)`: вбудований адаптер
  Kysely на `pg.Pool` її має (`@better-auth/kysely-adapter@1.7.12`
  `createKyselyAdapter`: `transaction = true`, `db.transaction().execute`).
  Усередині — лише адаптер транзакції `trx`: `trx.create` рядка `user` з
  `forceAllowId`, звірка збереженого id із заданим, `trx.create` рядка
  `account` (`providerId: "credential"`, `accountId` і `userId` — id
  користувача, хеш, `createdAt` і `updatedAt` — поточний час: у Better Auth
  1.7.12 `account.updatedAt` не має типового значення, а колонка міграції
  — `NOT NULL`; ту саму форму пише `internalAdapter.linkAccount`) для
  пароля, `trx.delete` рядка `user` для `deleted`.
  `ctx.internalAdapter` усередині не кличеться: він бере адаптер зі сховища
  `AsyncLocalStorage`, яке ставить лише `runWithTransaction`, тож писав би
  іншим з'єднанням пулу (`@better-auth/core@1.7.12`
  `dist/context/transaction.mjs` `getCurrentAdapter`).
- `deleted`, коли рядок з цим `id` уже є, — лише `trx.delete` цього рядка.
- Розбіжність id — відмова `accounts.id-not-kept` і відкат транзакції:
  рядка не лишається.
- Тригери провізії й недійсності спрацьовують у тій самій транзакції: для
  `deleted` після коміту обліковий запис відсутній, а «Користувачі» мають
  рядок з `invalid` — проміжного дійсного стану ніхто не бачить.
- Охоронців бази ядро не має: перевірку бази розробника робить
  `createTestUser` (як зараз), перевірку цілі — `importAccounts`.
- Хуки Better Auth на створення користувача (`user.validateUserInfo`,
  `databaseHooks.user.create`) для запису ядра не виконуються — як і зараз
  у `createTestUser`.

Коди `accounts.id-not-accepted` і `accounts.id-not-kept` належать ядру.

**Тести.** Unit: id поза версіями 1–5 (версії 7, нульовий UUID і UUID
версії 4 з варіантом поза `[89ab]`) —
`accounts.id-not-accepted`, адаптер не викликано; адаптер транзакції, що
повертає інший id, — `accounts.id-not-kept`, і рядок `account` не
писався; email у верхньому регістрі пишеться нижнім. DB: `createTestUser`
через ядро дає користувача з обліковим записом `credential`, що входить
паролем (наявні тести testing зелені); відмова посеред транзакції (рядок
`account` з порушеним обмеженням) не лишає рядка `user`. Тест-сторож: у
`packages/designer/src` виклик `create` з `model: "user"` чи
`model: "account"` є лише в ядрі.

### 5.3 М2 Імпорт облікових записів

**Вхід** — файл JSON Lines, рядок — об'єкт `ImportedAccount` (zod,
`strict`): `id` (uuid), `email` (непорожній рядок), `name` (рядок чи
`null`), `emailVerified` (булеве), `createdAt` (ISO 8601 чи `null`),
`deleted` (булеве). Інших полів схема не приймає: хеш пароля, телефон і
метадані провайдера у файл не потрапляють навіть помилкою оператора.
Вибірку з `auth.users` дає запит скілу `simetra-adoption` (§5.6).

**Виклик.** `importAccounts({ auth, accounts })`: `auth` — екземпляр Better
Auth застосунку на пулі `simetra_auth` (як фабрика тестового входу), а
`accounts` — розібраний файл. `name: null` стає порожнім рядком
(`name` у Better Auth обов'язкове, `NOT NULL`); тригер провізії тоді
називає користувача за email (`nameSources`). Скрипт шаблону
`scripts/import-accounts.mjs --file <шлях>` бере DSN `simetra_auth` з
`SIMETRA_AUTH_DATABASE_URL` (та сама змінна, що в host-а), будує екземпляр
з `authSchemaOptions` (як `dev-user.mjs`, без реєстрації) і друкує звіт.

**Передперевірка — усе або нічого, до першого запису:**

| Код | Умова |
| --- | --- |
| `accounts.file-invalid` | рядок файлу не JSON чи не проходить схему (зокрема зайве поле, порожній email). Повідомлення несе лише номер рядка й імена полів; тексту парсера й жодного значення в ньому немає |
| `accounts.id-not-accepted` | `id` не UUID версій 1–5 — перевірка ядра §5.2 |
| `accounts.duplicate` | два рядки з одним `id` чи одним email (без регістру) |
| `accounts.provisioning-missing` | на `better_auth."user"` немає ввімкненого тригера провізії платформи (`simetra_provision_user`): спершу крок 4 порядку §5.1 |
| `accounts.email-taken` | email рядка вже має інший `id` у `better_auth."user"` |
| `accounts.id-taken` | `id` рядка вже є з іншим email |

Стан «Користувачів» передперевірка не бачить (`simetra_auth` прав на
`simetra` не має). Рядок без `deleted`, чий `id` у «Користувачах» уже
`invalid`, відмовляє під час запису: `provision_user` не прив'язує нової
ідентичності до недійсного користувача ([системна схема й
користувачі](2026-10-07-system-schema-users-design.md) §5 «Недійсні
користувачі»), транзакція рядка відкочується, ядро мапить SQLSTATE у
`accounts.user-invalid` (`id` і номер рядка, без email). Повернення людини
— спершу збереження «Користувачів» знімає `invalid`.

Повідомлення — за «Messages for agents»: що не так, правило, точна дія,
код. Email у повідомленнях і звіті немає — лише `id` і номер рядка.

**Запис**, по рядку, через `writeAccount` без пароля; кожен рядок — своя
транзакція ядра. Гілки — у такому порядку:

1. `deleted: true` — ядро пише рядок облікового запису й видаляє його в
   одній транзакції: тригер недійсності ставить `invalid` і видаляє
   `identities` (ADR-0048), тож у «Користувачах» є рядок з `invalid`, а
   облікового запису немає — зовнішні ключі даних на цей UUID не рвуться.
   Наявний обліковий запис з цим `id` (і тим самим email) ядро лише
   видаляє. Повтор завершеного рядка знову дає той
   самий стан: провізія не змінює наявного рядка «Користувачів»
   (`ON CONFLICT DO NOTHING`), а недійсність лишає `invalid`. Звіт —
   `deleted`.
2. `id` уже є з тим самим email — пропуск (`present`).
3. Інакше — запис з `emailVerified` з файлу; тригер провізії дає
   `identities` і рядок «Користувачів» з тим самим UUID. Звіт — `written`.

Обрив посеред файлу лишає завершені рядки й жодного напівзаписаного
(транзакція на рядок); повтор того самого файлу довершує імпорт.

**Звіт** (`AccountImportReport`): `written`, `present`, `deleted` — списки
`id`; `unverified` — `id` записаних з `emailVerified: false`: такий
користувач не ввійде соціальним входом (§5.4), а кодом на пошту — лише з
транспортом листів.

**Тести** (DB, стек `postgres`, таблиця справжньої міграції Better Auth
закріпленої версії, екземпляр з опціями шаблону, `SIMETRA_SIGN_UP` закрито):

1. Імпортований рядок має той самий `id` у `better_auth."user"`,
   `identities` і «Користувачах».
2. Імпортований користувач входить кодом на пошту (`/sign-in/email-otp`,
   лист — поштова скринька тестів) і отримує сесію з тим самим `id`;
   `current_user_id()` з claims цієї сесії дорівнює `id`.
3. Після імпорту в користувача немає облікового запису `credential`; вхід
   паролем (`/sign-in/email`) — відмова.
4. Повторний імпорт того самого файлу без рядків `deleted` — усі рядки
   `present`, у таблицях нічого не змінилось.
5. Кожен код передперевірки — відмова, і жодного запису (порожня таблиця
   після відмови на останньому рядку файлу); повідомлення не містить
   email.
6. `deleted: true` — облікового запису немає, рядок «Користувачів» є з
   `invalid`, а рядок даних із зовнішнім ключем на цей UUID вставляється;
   повтор — той самий стан. Рядок, імпортований раніше як `written`, у
   повторі з `deleted: true` — облікового запису немає, рядок
   «Користувачів» з `invalid`, у звіті `deleted`. Відмова самого `DELETE` рядка `deleted` на
   рівні бази (тестовий тригер `BEFORE DELETE`) не лишає ні рядка
   `better_auth."user"`, ні `identities`.
7. Файл з полем `encrypted_password` і файл з рядком, що не є JSON, —
   `accounts.file-invalid`; повідомлення не містить байтів рядка (ні
   значення поля, ні email).
8. `name: null` — обліковий запис записано, найменування користувача —
   email.
9. Рядок з `deleted: true`, потім той самий `id` з `deleted: false` —
   `accounts.user-invalid`, немає ні `better_auth."user"`, ні `identities`;
   після зняття `invalid` збереженням «Користувачів» той самий рядок
   записується, провізія проходить.

### 5.4 М3 Перший вхід і охоронець прив'язки

**Чинна поведінка Better Auth 1.7.12 у шаблоні**
(`dist/oauth2/link-account.mjs` `handleOAuthUserInfo`; `account.accountLinking`
шаблон не задає, `trustedProviders` порожній):

- соціальний вхід з email, що збігається з наявним користувачем без
  облікового запису цього провайдера, прив'язується неявно, лише коли
  email провайдера перевірений і локальний `emailVerified` — `true`;
  інакше — відмова «account not linked»;
- невідомий email за `disableSignUp` (`SIMETRA_SIGN_UP` закрито) —
  «signup disabled», нового користувача немає;
- код на пошту (`/sign-in/email-otp`) входить наявним користувачем і за
  `disableSignUp`; неперевірений рядок він робить перевіреним, відкликавши
  інший доступ (`revokeUnprovenAccountAccess`).

Неявна прив'язка лишається поведінкою за замовчуванням: опції, що її
вмикає, немає (ADR-0180). Соціальні провайдери в `trustedProviders` не
додаються.

**Охоронець.** `user.validateUserInfo` шаблону на дії `link-account`
відмовляє, коли користувач уже має обліковий запис того самого
`providerId` (`internalAdapter.findAccounts`). Це закриває прив'язку
другого облікового запису провайдера з іншим `sub` і тим самим email
(перевикористана адреса домену). Відмова — код `oauth_provider_already_linked`
у відповіді Better Auth і подія журналу без значень (скіл `tech-journal`).
Наявне правило `validateUserInfo` (запис з неперевіреною адресою не
створюється) лишається.

**Тести** (DB; потік id-token `/sign-in/social` з підміненою перевіркою
токена, як у `test/self-sign-up.db.test.ts`):

1. Google з перевіреним email імпортованого користувача → сесія з тим
   самим `id`, обліковий запис `google` прив'язано.
2. Google з неперевіреним email → відмова, облікового запису не додано —
   страж від майбутнього «Google у `trustedProviders`».
3. Email поза користувачами за закритої реєстрації → відмова, нового
   користувача немає.
4. Користувач уже має обліковий запис `google` з `sub` A; вхід Google з
   `sub` B і тим самим email → відмова охоронця, другого облікового запису
   немає. Мутація охоронця (зняти перевірку) — тест червоний.
5. Імпортований користувач з `emailVerified: false` і Google з перевіреним
   email → відмова (локальна адреса неперевірена).

### 5.5 М4 Діагностика функції сесії іншого профілю

Виклик функції з `PROVIDER_FUNCTIONS` іншого профілю, якої профіль проєкту
не має (на `postgres` — `auth.uid()`, `auth.jwt()`, `auth.role()`), у
будь-якому SQL застосунку — виразі, голові, тілі функції — дає один код
`sql.provider-function-foreign` замість загальних
`sql.expression-call-not-allowed` (вираз), `sql.head-not-allowed`
(конструкція `call` голови, `compiler/sql/heads.ts`) і
`sql.function-body-statement` (гілка `dynamicText` тіла:
`bodyStatementProblem` у `compiler/sql/function-body.ts`, предикат виклику
— `compiler/sql/command-context.ts`).
Повідомлення називає функцію й профіль; підказка — правило рядка
таблиці §5.1: для `auth.uid()` — `(select simetra.current_user_id())`;
для `auth.role()` — розбір за значенням, і `'service_role'` не заміняється
перевіркою на `NULL`; для `auth.jwt()` — claims профілю лише `sub` і
`is_anonymous`, власні claims — у дані застосунку. Перелік береться з `PROVIDER_FUNCTIONS`, а не з імен у коді
перевірки. Підказки `sql.expression-call-not-allowed` і `sql.head-not-allowed`
перестають наводити `auth.uid()` (`auth.jwt()`, `auth.role()`) прикладом
дозволеної функції без застереження про профіль.

**Тести** (unit): `auth.uid()` у політиці, у голові функції політики й у
тілі plpgsql на `postgres` — `sql.provider-function-foreign` з підказкою;
підказка для `auth.role()` називає випадок `'service_role'`; тексти
підказок `sql.expression-call-not-allowed` і `sql.head-not-allowed` не
наводять функцій `PROVIDER_FUNCTIONS` без застереження про профіль (підказка
`sql.function-body-statement` їх не називає й не змінюється);
той самий SQL на `supabase` — без цієї діагностики; функція з
`PROVIDER_FUNCTIONS` поза переліком іншого профілю — загальний код.

### 5.6 М5 Документи маршруту

- Скіл `simetra-adoption` (англійською): розділ «Adopting a Supabase
  database on `postgres`» — порядок §5.1, таблиця правил поверхонь,
  імпорт облікових записів і запит вибірки з `auth.users`: лише поля
  `ImportedAccount`; `email` нижнім регістром; `emailVerified` —
  `email_confirmed_at IS NOT NULL`; `name` — повне ім'я з метаданих
  користувача чи `null`; `deleted` — `deleted_at IS NOT NULL` чи бан, що
  ще діє; анонімні облікові записи не вибираються. Рядки даних, що
  посилаються на анонімний обліковий запис, оператор видаляє до кроку 6;
  обліковий запис без email — відмова файлу, рішення оператора. Файл
  облікових записів несе персональні дані: його не комітять і видаляють
  після імпорту.
- Документ шаблону про вхід (`packages/create-simetra-app/template/README.md`
  розділ входу): імпортований користувач входить соціальним входом з
  неявною прив'язкою чи кодом на пошту; продакшн з кодом на пошту потребує
  транспорту листів.
- [Шаблон host-а](../../architecture/host-template.md) «Сесія й claims»: чинна поведінка
  неявної прив'язки й охоронець §5.4.

## 6. Безпека й цілісність даних

- **Паролі.** Схема файлу закрита: хеш пароля не проходить
  (`accounts.file-invalid`, тест 7 §5.3). Імпорт не створює облікового
  запису `credential` (тест 3).
- **Повернення заблокованого.** Новий обліковий запис з id недійсного
  користувача не отримує ідентичності — відмова провізії для будь-якого
  провайдера й шляху (тест 9 §5.3).
- **Ідентичність.** Збережений `id` — інваріант ядра з відмовою
  `accounts.id-not-kept` і відкатом; зовнішні ключі даних посилаються на той самий
  UUID. Email чужого `id` — відмова `accounts.email-taken` до запису.
- **Захоплення облікового запису.** Неявна прив'язка вимагає перевіреного
  email з обох боків; охоронець §5.4 відмовляє прив'язці другого облікового
  запису провайдера; `trustedProviders` для соціальних провайдерів не
  вмикаються (ADR-0180).
- **Недійсні.** Видалений чи заблокований у джерелі обліковий запис стає
  `invalid` штатним тригером недійсності: `current_user_id()` для нього —
  `NULL` (ADR-0049).
- **Секрет.** DSN `simetra_auth` — той самий секрет, що вже тримає host;
  імпорт не потребує DSN власника чи суперкористувача.
- **Персональні дані.** Email і текст рядка файлу не потрапляють у звіт,
  повідомлення й події журналу; файл облікових записів — приватний матеріал оператора, у репо
  фікстури синтетичні.
- **Звуження й розширення прав маршруту** — політики `TO PUBLIC`, гранти
  `anon` на запис, act-as за claims — рішення застосунку під час
  переписування. Правила §5.1 не розширюють доступу: гілки `auth.jwt()`
  знімаються (вужче), а `auth.role() = 'service_role'` не заміняється
  перевіркою `current_user_id() IS NULL`, яка пустила б гостя.
- **Обрив імпорту.** Рядок — одна транзакція ядра; рядок `deleted`
  пишеться й видаляється в ній, тож заблокований у джерелі користувач ні
  на мить не має дійсного облікового запису.

## 7. Відкриті питання

Немає: рішення власника 21.12 (переїзд, паролі, перший вхід, PostgREST) —
ADR-0179 і ADR-0180.
