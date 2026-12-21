# План #494: маршрут прийнятої бази Supabase на `postgres` — ядро запису облікового запису, імпорт, охоронець прив'язки, діагностика

Статус: чернетка автора; приймає chief-architect. Гілка `issue-494-postgres-route`, worktree `.worktrees/494-postgres-route`.
Якорі: на `main` (0e2085fb1) і спеці цієї гілки; незлитої роботи план не потребує.
Спільні ресурси: DB-тести беруть вільний стек пулу `postgres` через `run-tests db`; стек не зупиняти, об'єктів інших прогонів не чіпати; бази й ролі тестів — через run-tag (`runTag`, `testDatabaseName`).
Лише CI: повні рівні `unit`, `db`, `e2e` (у профілі `ci: true`) і job `packaging` (`pnpm test:packaging`, пакувальний тест входу `./accounts`); `db-supabase` блок не запускає (ADR-0117). Локально — лише цільові `run-tests … --filter`/`--changed`; повного рівня жодна задача не запускає.

## Мета / Архітектура / Спека

**Мета.** Оператор переносить облікові записи прийнятої бази Supabase в Better Auth зі збереженим UUID і без паролів; імпортований користувач уперше входить Google-прив'язкою за перевіреним email чи кодом на пошту; компілятор на `postgres` називає правильну заміну `auth.uid()`/`auth.jwt()`/`auth.role()`.

**Архітектура.** Рядок `better_auth."user"` (і `account` з паролем) пише одне ядро designer `writeAccount` у транзакції адаптера Better Auth; його кличуть `createTestUser` (охоронці бази розробника) і `importAccounts` (передперевірка цілі й файлу). Провізію дає наявний тригер (ADR-0047) — нового шляху провізії немає. Охоронець прив'язки — у `authOptions` шаблону. Діагностика — один код у трьох наявних суддях компілятора.

**Спека.** [`2026-12-21-supabase-postgres-route-design.md`](../specs/2026-12-21-supabase-postgres-route-design.md): §3 блоки М1–М5, §4 інтерфейси, §5.2 ядро, §5.3 імпорт, §5.4 охоронець, §5.5 діагностика, §5.6 документи, §6 безпека. ADR-0179, ADR-0180.

## Глобальні обмеження

- Better Auth `1.7.12` (пін шаблону й designer devDependency); факти бібліотеки — з published code (`pkg-src better-auth@1.7.12`, `@better-auth/core@1.7.12`, `@better-auth/kysely-adapter@1.7.12`), не з документації.
- `better-auth` лишається devDependency designer: ядро й імпорт працюють зі структурним типом контексту (як `TestingAuthContext`), без runtime-імпорту `better-auth`.
- Повідомлення нових кодів — за «Messages for agents» (що, правило, дія, код); email і значення рядка файлу не потрапляють у повідомлення, звіт і журнал.
- Наявні тести testing і шаблону лишаються зеленими; фікстури синтетичні, без даних споживача.
- Мови: коментарі коду — українською (чому); повідомлення, JSDoc експорту, скіл — англійською.

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-494-1 | Вхід імпорту — файл JSON Lines зі строгою zod-схемою `ImportedAccount` (затверджено chief-architect, розвилка 3) | немає (§5.3) |
| Р-494-2 | Новий вхід пакета `@simetrajs/designer/accounts` (`exports`, `publishConfig.exports`, `tsdown` entry і `dts`) з `importAccounts`, `ImportedAccount`, `AccountImportReport`, `parseAccountsFile` (розбір файлу окремо від запису: скрипт шаблону читає файл, а `importAccounts` приймає розібрані рядки); ядро `writeAccount` не експортується | §4: додати `parseAccountsFile` — задача 0 |
| Р-494-3 | Скрипт `import-accounts.mjs` у `template/scripts` — поза збіркою, як `dev-user.mjs`; оператор запускає його з checkout-у застосунку з devDependencies (`@simetrajs/designer` — devDependency шаблону) | немає (§5.3) |
| Р-494-4 | DB-тести ядра й відмов імпорту — у designer на інфрі `prepareRunTemplate`/`createRunDatabase`; тести входу (код на пошту, Google) — у шаблоні з `authOptions` шаблону, за зразком `test/sign-in-code.db.test.ts` і `test/self-sign-up.db.test.ts` | немає |
| Р-494-5 | Тест-сторож форми: рядок `account` (`credential`) і рядок `user`, записані ядром, порівнюються за набором колонок і типами значень із рядками, записаними штатно Better Auth (`internalAdapter.createUser` + `linkAccount`) на тій самій базі — оновлення Better Auth, що змінює форму, червонить тест (вимога chief-architect). Еталонні рядки пише екземпляр фабрики без `user.validateUserInfo` (`appAuth(pool, { user: {} })`): поза endpoint-ом `createUser` з цим хуком відмовляє `validation_context_missing` (`better-auth@1.7.12` `dist/db/internal-adapter.mjs` `createUser`) | немає |
| Р-494-6 | Тест-сторож «одне місце запису»: AST- чи текстовий скан `packages/designer/src` — `create`/`delete` з `model: "user"` чи `"account"` лише в модулі ядра (за зразком `test/identity-lint.test.ts`) | немає (§5.2) |
| Р-494-8 | `provision_user` відмовляє, коли нова ідентичність іде до наявного рядка «Користувачі» з `invalid` (розвилка 4, рішення chief-architect): власний запис у таблиці помилок ядра (`packages/simetra/src/model/runtime/core.ts`, поряд із `forbidden`) з SQLSTATE класу платформи, який визнає `sqlstateOf` (`model/runtime/operator-cause.ts`); перевірка — після вставки «Користувачів», поряд із перевіркою службового користувача, тож гілка наявної ідентичності її не проходить | системна схема §5 «Недійсні користувачі», ADR-0047 Consequences, маршрут §5.3 — внесено в задачі 0 |
| Р-494-7 | Охоронець прив'язки читає облікові записи через `ctx.context.internalAdapter.findAccounts(userId)` усередині `user.validateUserInfo` (гілка `source.action === "link-account"`); подія журналу — `host`-подія шаблону без значень (скіл `tech-journal`) | немає (§5.4) |

## Інтерфейси

Дає блок (§4 спеки): `writeAccount` і перевірка id (внутрішні, designer); `importAccounts`, `parseAccountsFile`, `ImportedAccount`, `AccountImportReport` (`@simetrajs/designer/accounts`); файл JSON Lines; `import-accounts.mjs`; коди `accounts.*`; охоронець у `authOptions`; `sql.provider-function-foreign`. Бере: тригери провізії й недійсності на `better_auth."user"` (`packages/simetra/src/compiler/platform/units.ts`), `PROVIDER_FUNCTIONS` (`packages/simetra/src/model/schemas/project.ts`), `authSchemaOptions` (`template/scripts/auth-options.mjs`).

## Механізми блоку

| Поняття блоку | Механізм | Запит `orient` |
| --- | --- | --- |
| запис облікового запису поза відкритими маршрутами | наявний `createTestUser` → спільне ядро `writeAccount` (нове, одне) | `orient createTestUser` |
| провізія імпортованого | наявний тригер `simetra_provision_user` → `provision_user` | `orient provisionFunction` |
| недійсність видаленого в джерелі | наявний тригер `simetra_invalidate_user` | `orient onRemovedFunction` |
| перевірка бази перед записом | наявні `assertDevelopmentDatabase` (testing); для імпорту — нова передперевірка цілі (тригер провізії ввімкнено) | `orient assertDevelopmentDatabase` |
| охоронець прив'язки | наявний `user.validateUserInfo` шаблону (нова гілка `link-account`) | `orient authOptions` |
| функції провайдера в SQL | наявний `PROVIDER_FUNCTIONS`, судді `sql/heads.ts`, `sql/command-context.ts`/`sql/function-body.ts`, `sql/expression-calls.ts` (`expressionCallDiagnostic`), реєстр `COMPILER_RULES` (`compiler/diagnostics.ts`) — нова спільна перевірка «функція іншого профілю» | `orient PROVIDER_FUNCTIONS`; `orient expressionCallDiagnostic` |
| звіт і повідомлення CLI | наявна форма `TestingError` (код + текст) → новий клас помилки `accounts.*` тієї самої форми | `orient TestingError` |

## Інваріанти безпеки

| Інваріант | Тест | Мутація, що його червонить |
| --- | --- | --- |
| Хеш пароля не проходить у файл | `parseAccountsFile` з полем `encrypted_password` → `accounts.file-invalid` | зняти `.strict()` схеми |
| Повідомлення не несе значень рядка | відмова на рядку з email і хешем: текст помилки не містить жодного з них, ні тексту `JSON.parse` | передати `error.message` парсера в повідомлення |
| Імпорт не створює `credential` | після імпорту в `account` немає рядка користувача; `/sign-in/email` — відмова | передати `password` з імпорту в ядро |
| Збережений id = заданий | адаптер, що повертає інший id → `accounts.id-not-kept`, рядка немає; UUID v7, нульовий, v4 з варіантом поза `[89ab]` → `accounts.id-not-accepted` до запису | прибрати звірку; послабити регекс до `[0-9a-f]` у версії чи варіанті |
| Заблокований у джерелі не має вікна доступу | відмова самого `DELETE` на рівні бази для свіжого id без рядка «Користувачів»: тестовий тригер `BEFORE DELETE` на `better_auth."user"` кидає помилку для id рядка (SQLSTATE тригера, не Р-494-8) → імпорт рядка відмовляє, немає ні рядка `user`, ні `identities`; повний прохід → облікового запису немає, «Користувачі» `invalid` | винести `delete` з транзакції (тоді `create` уже закомічено — рядок лишається) |
| Email чужого id — відмова до запису | файл з email наявного іншого `id` → `accounts.email-taken`, таблиця без змін | прибрати перевірку email |
| Прив'язка другого облікового запису провайдера | користувач з `google` `sub` A, вхід Google `sub` B, той самий email → відмова охоронця, другого `account` немає | зняти гілку `link-account` охоронця |
| Неперевірений email Google не прив'язується | Google з `email_verified: false` для імпортованого → відмова, `account` не додано | додати `google` у `trustedProviders` |
| Локально неперевірений не прив'язується | імпортований з `emailVerified: false`, Google з перевіреним → відмова | `requireLocalEmailVerified: false` |
| Невідомий email за закритої реєстрації | email провайдера перевірений (`emailVerified: true`, інакше відмовляє й правило `create-user`) → відмова, нового `user` немає | `disableSignUp: false` для провайдера |
| Новий обліковий запис з id недійсного користувача не отримує ідентичності | DB (`packages/simetra/test/db/platform-users.postgres.db.test.ts`): «Користувач» `invalid` без ідентичності, вставка `better_auth."user"` з тим самим id від ролі `auth` → відмова з новим SQLSTATE, немає ні рядка `user`, ні `identities`; після `invalid = false` та сама вставка провізує; designer: тест 9 §5.3 | прибрати перевірку `invalid` з `provision_user` |
| `auth.role()` не стає `IS NULL` для `service_role` | підказка `sql.provider-function-foreign` для `auth.role()` називає `service_role` | спростити підказку до одного правила `IS NULL` |

## Задачі

### Задача 0 — Якорі й поправки спеки

- **Файли:** план, спека
- **Готово, коли:** `orient --plan` і `doc anchors` плану чисті; поправки спеки за рішеннями плану (Р-494-2: §4 `parseAccountsFile`; §5.3 тест 6 — відмова `DELETE` тестовим тригером; Р-494-8: §5.3, §6, системна схема §5, ADR-0047) уже внесено автором плану — задача лише звіряє
- **Після:** —
- **Перевірка:** `orient --plan docs/superpowers/plans/2026-12-21-494-supabase-postgres-route.md`

### Задача 1 — Ядро `writeAccount` і перевірка id

- **Файли:** нова тека `accounts` у `packages/designer/src` (ядро, перевірка id, клас помилки `accounts.*`)
- **Готово, коли:** unit-тести §5.2 спеки й рядки «Збережений id» таблиці інваріантів зелені; DB: відкат при відмові посеред транзакції не лишає `user`; тест-сторож форми Р-494-5 зелений
- **Після:** 0
- **Перевірка:** `run-tests unit --filter packages/designer/src/accounts`; `run-tests db --filter accounts-core` (новий DB-тест у `packages/designer/src/__tests__`)

### Задача 2 — `createTestUser` на ядрі

- **Файли:** `packages/designer/src/testing/identity.ts`, `auth-pool.ts` (тип контексту), тест-сторож Р-494-6
- **Готово, коли:** `createTestUser` не кличе `adapter.create`/`linkAccount` напряму; наявні `identity.db.test.ts`, `testing-runtime.db.test.ts`, `testing-signal-stand.db.test.ts` зелені; сторож Р-494-6 зелений і червоніє на доданому `adapter.create({ model: "user" })` поза ядром
- **Після:** 1
- **Перевірка:** `run-tests db --filter packages/designer/src/__tests__/identity.db.test.ts`; `run-tests unit --changed`

### Задача 2a — Відмова провізії для недійсного

- **Файли:** `packages/simetra/src/compiler/platform/units.ts` (`provisionFunction`), таблиця помилок ядра, тести генератора й фікстури, згенеровані файли, що несуть SQL платформного шару (перегенерувати командою репо)
- **Готово, коли:** рядок інваріанта «Новий обліковий запис з id недійсного» зелений; наявні тести `platform-users.postgres.db.test.ts` і генератора зелені; `pnpm metadata:check` чистий
- **Після:** 0
- **Перевірка:** `run-tests unit --filter packages/simetra/src/compiler`; `run-tests db --filter platform-users.postgres`

### Задача 3 — Push і draft PR

- **Файли:** —
- **Готово, коли:** перед push: номери ADR — вільні з `origin/main` (`doc adr-free`), `git merge origin/main`, `doc anchors && doc lint`; `pr-gate open --draft` з `Closes #494`; тіло — блоки й розвилки
- **Після:** 2, 2a
- **Перевірка:** `pr-gate open --draft`

### Задача 4 — `importAccounts` і вхід `./accounts` (SQLSTATE Р-494-8: рядок без `deleted` → `accounts.user-invalid`; рядок `deleted` → досягнутий стан, звіт `deleted`)

- **Файли:** нова тека `accounts` у `packages/designer/src` (схема файлу, передперевірка, запис, звіт), `package.json` `exports`/`publishConfig`, `tsdown.config.ts`, пакувальний тест входу
- **Готово, коли:** DB-тести §5.3 спеки 1, 4–9 і інваріанти «Хеш», «Повідомлення», «Заблокований», «Email чужого id» зелені в designer; `accounts.provisioning-missing` на базі без тригера; пакувальний тест імпортує `@simetrajs/designer/accounts` з тарбола; наявна перевірка ключів `exports` у `packages/designer/test/packaging/published-packages.pack.test.ts` («ships the testing entry and keeps bin unchanged») знає `./accounts`, тарбол несе `dist/accounts/index.js` і `.d.ts`
- **Після:** 2
- **Перевірка:** `run-tests unit --filter packages/designer/src/accounts`; `run-tests db --filter accounts-import` (новий DB-тест там само); пакування — лише CI (job `packaging`, `pnpm test:packaging`)

### Задача 5 — Скрипт шаблону й вхід імпортованого

- **Файли:** `template/scripts/import-accounts.mjs`; DB-тест шаблону
- **Готово, коли:** скрипт читає `SIMETRA_AUTH_DATABASE_URL` і `--file`, друкує звіт без email; тести §5.3 спеки 2–3 (код на пошту → сесія з тим самим `id`, `current_user_id()` з її claims = `id`; немає `credential`, `/sign-in/email` — відмова) зелені
- **Після:** 4
- **Перевірка:** `run-tests db --filter import-accounts` (новий DB-тест у `packages/create-simetra-app/template/test`)

### Задача 6 — Охоронець прив'язки

- **Файли:** `template/src/server/auth.ts` (`validateUserInfo`), подія журналу host-а, DB-тест шаблону
- **Готово, коли:** тести §5.4 спеки 1–5 і чотири рядки прив'язки таблиці інваріантів зелені; наявні `self-sign-up.db.test.ts`, `auth-options.test.ts`, `auth-config.test.ts` зелені
- **Після:** 5
- **Перевірка:** `run-tests db --filter oauth-link` (новий DB-тест там само); `run-tests unit --changed`

### Задача 7 — Діагностика `sql.provider-function-foreign`

- **Файли:** `packages/simetra/src/compiler/messages.ts`, `compiler/diagnostics.ts` (`COMPILER_RULES`), судді `sql/heads.ts`, `sql/function-body.ts`/`sql/command-context.ts`, `sql/expression-calls.ts`
- **Готово, коли:** unit-тести §5.5 спеки зелені; мутація «перевірка за іменем `auth.uid` замість `PROVIDER_FUNCTIONS`» — тест з іншою функцією переліку червоний; наявні тести компілятора зелені
- **Після:** 0
- **Перевірка:** `run-tests unit --filter packages/simetra/src/compiler`; `pnpm metadata:check`

### Задача 8 — Документи

- **Файли:** скіл `simetra-adoption` (розділ маршруту, запит вибірки, PII файлу; перший вхід без транспорту листів — Google з неявною прив'язкою, код на пошту — лише з транспортом), `packages/create-simetra-app/template/README.md` (перший вхід імпортованого), `docs/architecture/host-template.md` «Сесія й claims»
- **Готово, коли:** `doc anchors` і `doc lint` чисті; запит вибірки називає лише поля `ImportedAccount`
- **Після:** 5, 6, 7
- **Перевірка:** `doc anchors`; `doc lint`

### Задача 9 — Фінальне рев'ю

- **Файли:** гілка
- **Готово, коли:** `agent-kit:landed-review` лінзами безпеки (Opus) і тестів; знахідки закрито; потім `codex-audit` на код (умова приймання: дві security major раунду 1 у зоні ідентичності), знахідки перевірено; підсумок Codex — рядок у тілі PR
- **Після:** 8
- **Перевірка:** `pr-gate` CI зелений

Задача 7 не залежить від 1–6 і йде паралельно лише в окремому worktree; в одному checkout — після 6 (виконавці з комітами — послідовно).

## Задачі власника

Немає.

## Підсумок аудиту

Раунд 1 — дві лінзи паралельно: «план проти спеки й коду» (Opus) і «безпека й старе покоління» (Opus). Перша дала 4 minor (наявна перевірка `exports` у пакувальному тесті, еталонні рядки Р-494-5 поза endpoint-ом, `parseAccountsFile` поза §4, суддя `expression-calls.ts`) — внесено. Друга — 2 security major: тест вікна `deleted` не червонів на своїй мутації (тепер відмова `DELETE` тестовим тригером) і повторний імпорт відновлював ідентичність поруч із недійсним користувачем (розвилка 4 → Р-494-8, рішення chief-architect: відмова `provision_user`). Раунд 2 (Opus, diff) — 1 blocker: після Р-494-8 повтор рядка `deleted` відмовляв (тепер відмова — досягнутий стан, звіт `deleted`) і 1 minor (тест вікна на свіжому id) — внесено. Раунд 3 (Opus, вузький diff) — 0 знахідок. Підсумок: 0 blocker, 0 security major; Codex не запускався — security major раунду 1 закрито рішенням моделі, раунди 2–3 Opus його перевірили. Спростованих знахідок немає. Лишається неперевіреним до коду: чи адаптер Kysely передає `code` помилки pg із `transaction().execute` — задача 4 перевіряє тестом 9.
