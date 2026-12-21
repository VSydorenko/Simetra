# Маршрут прийнятої бази Supabase на профіль `postgres`: правила поверхонь, імпорт облікових записів, перший вхід

Issue: #494 — статус живе в GitHub (`track`), не в цьому файлі
Glossary: [`docs/GLOSSARY.md`](../../GLOSSARY.md) · ADR: [ADR-0178](../../adr/0178-supabase-base-adopted-on-postgres.md), [ADR-0179](../../adr/0179-account-import-without-passwords.md), [ADR-0048](../../adr/0048-account-deletion-invalidates-user.md), [ADR-0049](../../adr/0049-session-contract-current-user-id.md), [ADR-0094](../../adr/0094-policy-function-nullary-set.md), [ADR-0160](../../adr/0160-external-writer-outside-project.md)
Parent: [профіль `postgres`](2026-11-08-postgres-profile-design.md) (§4 «Ідентичність», §9 «Перехідного PostgREST немає»)
Mechanisms touched: [Шаблон host-а](../../architecture/host-template.md) «Сесія й claims»; провізія користувачів ([системна схема й користувачі](2026-10-07-system-schema-users-design.md) §5); тестовий вхід designer ([тестування споживача](2026-11-30-consumer-testing-design.md)); скіл `simetra-adoption` (`packages/designer/skills/simetra-adoption/SKILL.md`)

## 1. Мета

Застосунок, що живе на Supabase, переходить на профіль `postgres` одним
прийомом (ADR-0178): його схема стає `CustomTable` на чистому Postgres, його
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
| М2 Імпорт облікових записів | `importAccounts` (§5.3), вхід `@simetrajs/designer/accounts`, скрипт шаблону `import-accounts.mjs` у `packages/create-simetra-app/template/scripts` | DB-тести §5.3 зелені на стеку `postgres` з таблицею справжньої міграції Better Auth | М1 (`writeAccount`) |
| М3 Охоронець прив'язки | `user.validateUserInfo` шаблону відмовляє прив'язці другого облікового запису провайдера (§5.4) | DB-тести §5.4 зелені, зокрема через `/sign-in/social` для імпортованого користувача | М2 (імпортований рядок у тестах) |
| М4 Діагностика функції сесії іншого профілю | компілятор: виклик функції провайдера, якої профіль не має, — власний код із заміною (§5.5) | unit-тести §5.5 зелені; мутація перевірки — червоний тест | — |
| М5 Документи маршруту | скіл `simetra-adoption` (розділ маршруту, запит вибірки облікових записів), документ шаблону про перший вхід, [Шаблон host-а](../../architecture/host-template.md) «Сесія й claims» | `doc anchors` і `doc lint` чисті; запит вибірки скілу називає лише поля `ImportedAccount` | М2, М3, М4 |

## 4. Інтерфейси

| Інтерфейс | Вид | Блок-власник | Споживачі | Де визначено |
| --- | --- | --- | --- | --- |
| `writeAccount` (внутрішній модуль designer) | API | М1 | `createTestUser`, `importAccounts` | §5.2 |
| `importAccounts`, `ImportedAccount`, `AccountImportReport` | API (`@simetrajs/designer/accounts`) | М2 | скрипт шаблону, тести | §5.3 |
| файл облікових записів (JSON Lines, схема `ImportedAccount`) | формат файлу | М2 | оператор, запит вибірки скілу | §5.3 |
| `import-accounts.mjs` у `packages/create-simetra-app/template/scripts` | CLI шаблону | М2 | оператор | §5.3 |
| коди `accounts.*` | повідомлення | М2 | оператор, агент | §5.3 |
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
7. `introspect` → `diff` → `apply`. Після кроку 7 `diff` показує заміну
   подання `simetra.kind_labels`: реєстр видів у базі ще знає лише
   «Користувачів». Цю відмінність закриває наступний `apply`; іншої
   відмінності чистий прийом не дає.

**Правила поверхонь Supabase** (закриті: поверхня поза таблицею — відмова
компілятора чи `introspect`, а не новий виняток):

| Поверхня | Правило |
| --- | --- |
| `auth.users` | облікові записи — імпорт §5.3; рядків `auth.*` у дампі немає |
| зовнішній ключ на `auth.users` | на ключ «Користувачів» з `ON DELETE NO ACTION` (чи `RESTRICT`); `CASCADE` і `SET NULL` не переносяться: рядок «Користувачів» не видаляється (ADR-0048), а `CustomTable` на таблицю виду інших дій не має (`customTable.fk-action-on-kind-table`) |
| зовнішній ключ на `better_auth."user"` | не пишеться (ADR-0048) |
| читання `auth.users` у SQL застосунку | немає: власник не має `SELECT` на `better_auth."user"`; поле облікового запису, потрібне SQL (email), застосунок тримає у власній колонці чи реквізиті «Користувачів» |
| `auth.uid()` | `(select simetra.current_user_id())` (ADR-0049); у `DEFAULT` параметра функції — голий виклик, бо Postgres не пускає туди підзапит |
| `auth.jwt()`, `auth.role()` | відповідника немає: claims `postgres` — лише `sub` і `is_anonymous` (ADR-0062). Роль — за `(select simetra.current_user_id()) IS NULL`; власні claims (тенант, можливості) переходять у дані застосунку |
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

Новий модуль `accounts/write-account.ts` у `packages/designer/src`, не експортується
з пакета як окремий API. `writeAccount(ctx, account)` пише один рядок
`better_auth."user"` адаптером Better Auth (`ctx.adapter.create` з
`forceAllowId`), а з `password` — ще обліковий запис `credential`
(`ctx.internalAdapter.linkAccount` з `ctx.password.hash`). Вхід:
`id` (необов'язковий), `email`, `name`, `emailVerified`, `createdAt`
(необов'язковий), `password` (необов'язковий). Контекст — частина
`await auth.$context`, яку читає ядро (структурний тип, як
`TestingAuthContext`; Better Auth не залежність designer).

Правила:

- `email` пишеться нижнім регістром.
- Заданий `id` — UUID версій 1–5 (шаблон, з яким Better Auth 1.7.12 приймає
  явний id, `@better-auth/core` `dist/db/adapter/get-id-field.mjs`);
  інакше відмова `accounts.id-not-accepted` до запису.
- Після запису ядро звіряє збережений id із заданим. Розбіжність —
  відмова `accounts.id-not-kept`; запис і звірка йдуть в одній транзакції
  адаптера (`ctx.adapter.transaction`), тож розбіжність не лишає рядка
  (наявність транзакції у вбудованого адаптера Kysely для `pg.Pool` —
  unverified, перевіряє план; без неї — звірка до запису неможлива, і план
  повертається розвилкою).
- Охоронців бази ядро не має: перевірку бази розробника робить
  `createTestUser` (як зараз), перевірку цілі — `importAccounts`.
- Хуки Better Auth на створення користувача (`user.validateUserInfo`,
  `databaseHooks.user.create`) для запису ядра не виконуються — як і зараз
  у `createTestUser`.

**Тести.** Unit: id поза версіями 1–5 (наприклад версії 7 і нульовий UUID)
— `accounts.id-not-accepted`, адаптер не викликано; адаптер, що повертає
інший id, — `accounts.id-not-kept`; email у верхньому регістрі пишеться
нижнім. DB: `createTestUser` після переходу дає той самий рядок і вхід
паролем, що й раніше (наявні тести testing зелені). Тест-сторож: у
`packages/designer/src` виклик `adapter.create` з `model: "user"` є лише в
ядрі.

### 5.3 М2 Імпорт облікових записів

**Вхід** — файл JSON Lines, рядок — об'єкт `ImportedAccount` (zod,
`strict`): `id` (uuid), `email` (непорожній рядок), `name` (рядок чи
`null`), `emailVerified` (булеве), `createdAt` (ISO 8601 чи `null`),
`deleted` (булеве). Інших полів схема не приймає: хеш пароля, телефон і
метадані провайдера у файл не потрапляють навіть помилкою оператора.
Вибірку з `auth.users` дає запит скілу `simetra-adoption` (§5.6).

**Виклик.** `importAccounts({ auth, accounts })`: `auth` — екземпляр Better
Auth застосунку на пулі `simetra_auth` (як фабрика тестового входу), а
`accounts` — розібраний файл. Скрипт шаблону
`scripts/import-accounts.mjs --file <шлях>` бере DSN `simetra_auth` з
`SIMETRA_AUTH_DATABASE_URL` (та сама змінна, що в host-а), будує екземпляр
з `authSchemaOptions` (як `dev-user.mjs`, без реєстрації) і друкує звіт.

**Передперевірка — усе або нічого, до першого запису:**

| Код | Умова |
| --- | --- |
| `accounts.file-invalid` | рядок файлу не JSON чи не проходить схему (зокрема зайве поле, порожній email) — з номером рядка |
| `accounts.id-not-accepted` | `id` не UUID версій 1–5 |
| `accounts.duplicate` | два рядки з одним `id` чи одним email (без регістру) |
| `accounts.provisioning-missing` | на `better_auth."user"` немає ввімкненого тригера провізії платформи (`simetra_provision_user`): спершу крок 4 порядку §5.1 |
| `accounts.email-taken` | email рядка вже має інший `id` у `better_auth."user"` |
| `accounts.id-taken` | `id` рядка вже є з іншим email |

Повідомлення — за «Messages for agents»: що не так, правило, точна дія,
код. Email у повідомленнях і звіті немає — лише `id` і номер рядка.

**Запис**, по рядку, через `writeAccount` без пароля:

- `id` уже є з тим самим email — пропуск (`present`): повторний імпорт
  ідемпотентний;
- `id` немає — запис з `emailVerified` з файлу; тригер провізії дає
  `identities` і рядок «Користувачів» з тим самим UUID;
- `deleted: true` — після запису рядок облікового запису видаляється
  адаптером, як `deleteUser`: тригер недійсності ставить `invalid` і
  видаляє `identities` (ADR-0048). Наявний рядок з `deleted: true` теж
  видаляється, тож перерваний імпорт довершується повтором. Повтор
  завершеного рядка `deleted` знову дає стан «облікового запису немає,
  користувач `invalid`»: провізія не змінює наявного рядка «Користувачів»
  (`ON CONFLICT DO NOTHING`).

Обрив посеред запису лишає записані рядки; повтор того самого файлу
довершує імпорт.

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
4. Повторний імпорт того самого файлу — усі рядки `present`, у таблицях
   нічого не змінилось.
5. Кожен код передперевірки — відмова, і жодного запису (порожня таблиця
   після відмови на останньому рядку файлу).
6. `deleted: true` — облікового запису немає, рядок «Користувачів» є з
   `invalid`; повтор — той самий стан.
7. Файл з полем `encrypted_password` — `accounts.file-invalid`.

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
вмикає, немає (ADR-0179). Соціальні провайдери в `trustedProviders` не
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
`sql.expression-call-not-allowed` і `sql.function-body-statement`.
Повідомлення називає функцію й профіль; підказка: для `auth.uid()` —
`(select simetra.current_user_id())`, для `auth.jwt()` і `auth.role()` —
claims профілю лише `sub` і `is_anonymous`, роль — за
`(select simetra.current_user_id()) IS NULL`, власні claims — у дані
застосунку. Перелік береться з `PROVIDER_FUNCTIONS`, а не з імен у коді
перевірки. Підказка `sql.expression-call-not-allowed` перестає наводити
`auth.uid()` прикладом дозволеної функції без застереження про профіль.

**Тести** (unit): `auth.uid()` у політиці, у голові функції політики й у
тілі plpgsql на `postgres` — `sql.provider-function-foreign` з підказкою;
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
  обліковий запис без email — відмова файлу, рішення оператора.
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
- **Ідентичність.** Збережений `id` — інваріант ядра з відмовою
  `accounts.id-not-kept`; зовнішні ключі даних посилаються на той самий
  UUID. Email чужого `id` — відмова `accounts.email-taken` до запису.
- **Захоплення облікового запису.** Неявна прив'язка вимагає перевіреного
  email з обох боків; охоронець §5.4 відмовляє прив'язці другого облікового
  запису провайдера; `trustedProviders` для соціальних провайдерів не
  вмикаються (ADR-0179).
- **Недійсні.** Видалений чи заблокований у джерелі обліковий запис стає
  `invalid` штатним тригером недійсності: `current_user_id()` для нього —
  `NULL` (ADR-0049).
- **Секрет.** DSN `simetra_auth` — той самий секрет, що вже тримає host;
  імпорт не потребує DSN власника чи суперкористувача.
- **Персональні дані.** Email не потрапляє у звіт, повідомлення й події
  журналу; файл облікових записів — приватний матеріал оператора, у репо
  фікстури синтетичні.
- **Звуження й розширення прав маршруту** — політики `TO PUBLIC`, гранти
  `anon` на запис, act-as за claims — рішення застосунку під час
  переписування; правила §5.1 не розширюють доступу: `auth.jwt()` без
  відповідника робить такі гілки вужчими, а не ширшими.

## 7. Відкриті питання

Немає: рішення власника 21.12 (переїзд, паролі, перший вхід, PostgREST) —
ADR-0178 і ADR-0179.
