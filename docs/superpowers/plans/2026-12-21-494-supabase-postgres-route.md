# План #494: маршрут прийнятої бази Supabase на `postgres` — ядро запису облікового запису, імпорт, охоронець прив'язки, діагностика

Статус: чернетка автора; приймає chief-architect. Гілка `issue-494-postgres-route`, worktree `.worktrees/494-postgres-route`.
Якорі: на `main` (0e2085fb1) і спеці цієї гілки; незлитої роботи план не потребує.
Спільні ресурси: DB-тести беруть вільний стек пулу `postgres` через `run-tests db`; стек не зупиняти, об'єктів інших прогонів не чіпати; бази й ролі тестів — через run-tag (`runTag`, `testDatabaseName`).
Лише CI: повні рівні `unit`, `db`, `e2e` (у профілі `ci: true`) і job `packaging` (`pnpm test:packaging`, пакувальний тест входу `./accounts`); `db-supabase` блок не запускає (ADR-0117). Локально — лише цільові `run-tests … --filter`/`--changed`; повного рівня жодна задача не запускає.

## Мета / Архітектура / Спека

**Мета.** Оператор переносить облікові записи прийнятої бази Supabase в Better Auth зі збереженим UUID і без паролів; імпортований користувач уперше входить Google-прив'язкою за перевіреним email чи кодом на пошту; компілятор на `postgres` називає правильну заміну `auth.uid()`/`auth.jwt()`/`auth.role()`.

**Архітектура.** Рядок `better_auth."user"` (і `account` з паролем) пише одне ядро designer `writeAccount` у транзакції адаптера Better Auth; його кличуть `createTestUser` (охоронці бази розробника) і `importAccounts` (передперевірка цілі й файлу). Провізію дає наявний тригер (ADR-0047) — нового шляху провізії немає. Охоронець прив'язки — у `authOptions` шаблону. Діагностика — один код у трьох наявних суддях компілятора.

**Спека.** [`2026-12-21-supabase-postgres-route-design.md`](../specs/2026-12-21-supabase-postgres-route-design.md): §3 блоки М1–М5, §4 інтерфейси, §5.2 ядро, §5.3 імпорт, §5.4 охоронець, §5.5 діагностика, §5.6 документи, §6 безпека. ADR-0178, ADR-0179.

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
| Р-494-2 | Новий вхід пакета `@simetrajs/designer/accounts` (`exports`, `publishConfig.exports`, `tsdown` entry і `dts`) з `importAccounts`, `ImportedAccount`, `AccountImportReport`, `parseAccountsFile`; ядро `writeAccount` не експортується | немає (§4) |
| Р-494-3 | Скрипт `import-accounts.mjs` у `template/scripts` — поза збіркою, як `dev-user.mjs`; оператор запускає його з checkout-у застосунку з devDependencies (`@simetrajs/designer` — devDependency шаблону) | немає (§5.3) |
| Р-494-4 | DB-тести ядра й відмов імпорту — у designer на інфрі `prepareRunTemplate`/`createRunDatabase`; тести входу (код на пошту, Google) — у шаблоні з `authOptions` шаблону, за зразком `test/sign-in-code.db.test.ts` і `test/self-sign-up.db.test.ts` | немає |
| Р-494-5 | Тест-сторож форми: рядок `account` (`credential`) і рядок `user`, записані ядром, порівнюються за набором колонок і типами значень із рядками, записаними штатно Better Auth (`internalAdapter.createUser` + `linkAccount`) на тій самій базі — оновлення Better Auth, що змінює форму, червонить тест (вимога chief-architect) | немає |
| Р-494-6 | Тест-сторож «одне місце запису»: AST- чи текстовий скан `packages/designer/src` — `create`/`delete` з `model: "user"` чи `"account"` лише в модулі ядра (за зразком `test/identity-lint.test.ts`) | немає (§5.2) |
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
| функції провайдера в SQL | наявний `PROVIDER_FUNCTIONS`, судді `heads.ts`, `command-context.ts`/`function-body.ts`, вирази — нова спільна перевірка «функція іншого профілю» | `orient PROVIDER_FUNCTIONS` |
| звіт і повідомлення CLI | наявна форма `TestingError` (код + текст) → новий клас помилки `accounts.*` тієї самої форми | `orient TestingError` |

## Інваріанти безпеки

| Інваріант | Тест | Мутація, що його червонить |
| --- | --- | --- |
| Хеш пароля не проходить у файл | `parseAccountsFile` з полем `encrypted_password` → `accounts.file-invalid` | зняти `.strict()` схеми |
| Повідомлення не несе значень рядка | відмова на рядку з email і хешем: текст помилки не містить жодного з них, ні тексту `JSON.parse` | передати `error.message` парсера в повідомлення |
| Імпорт не створює `credential` | після імпорту в `account` немає рядка користувача; `/sign-in/email` — відмова | передати `password` з імпорту в ядро |
| Збережений id = заданий | адаптер, що повертає інший id → `accounts.id-not-kept`, рядка немає; UUID v7, нульовий, v4 з варіантом поза `[89ab]` → `accounts.id-not-accepted` до запису | прибрати звірку; послабити регекс до `[0-9a-f]` у версії чи варіанті |
| Заблокований у джерелі не має вікна доступу | обрив після `create` рядка `deleted` у транзакції → рядка `user` немає; повний прохід → облікового запису немає, «Користувачі» `invalid` | винести `delete` з транзакції |
| Email чужого id — відмова до запису | файл з email наявного іншого `id` → `accounts.email-taken`, таблиця без змін | прибрати перевірку email |
| Прив'язка другого облікового запису провайдера | користувач з `google` `sub` A, вхід Google `sub` B, той самий email → відмова охоронця, другого `account` немає | зняти гілку `link-account` охоронця |
| Неперевірений email Google не прив'язується | Google з `email_verified: false` для імпортованого → відмова, `account` не додано | додати `google` у `trustedProviders` |
| Локально неперевірений не прив'язується | імпортований з `emailVerified: false`, Google з перевіреним → відмова | `requireLocalEmailVerified: false` |
| Невідомий email за закритої реєстрації | → відмова, нового `user` немає | `disableSignUp: false` для провайдера |
| `auth.role()` не стає `IS NULL` для `service_role` | підказка `sql.provider-function-foreign` для `auth.role()` називає `service_role` | спростити підказку до одного правила `IS NULL` |

## Задачі

| # | Задача | Файли / модулі | Готово, коли | Після | Перевірка |
| --- | --- | --- | --- | --- | --- |
| 0 | Якорі | план, спека | `orient --plan` і `doc anchors` плану чисті; розбіжності з кодом виправлено в плані чи спеці (поправка спеки — у цій задачі) | — | `orient --plan docs/superpowers/plans/2026-12-21-494-supabase-postgres-route.md` |
| 1 | Ядро `writeAccount` і перевірка id | нова тека `accounts` у `packages/designer/src` (ядро, перевірка id, клас помилки `accounts.*`) | unit-тести §5.2 спеки й рядки «Збережений id» таблиці інваріантів зелені; DB: відкат при відмові посеред транзакції не лишає `user`; тест-сторож форми Р-494-5 зелений | 0 | `run-tests unit --filter packages/designer/src/accounts`; `run-tests db --filter accounts-core` (новий DB-тест у `packages/designer/src/__tests__`) |
| 2 | `createTestUser` на ядрі | `packages/designer/src/testing/identity.ts`, `auth-pool.ts` (тип контексту), тест-сторож Р-494-6 | `createTestUser` не кличе `adapter.create`/`linkAccount` напряму; наявні `identity.db.test.ts`, `testing-runtime.db.test.ts`, `testing-signal-stand.db.test.ts` зелені; сторож Р-494-6 зелений і червоніє на доданому `adapter.create({ model: "user" })` поза ядром | 1 | `run-tests db --filter packages/designer/src/__tests__/identity.db.test.ts`; `run-tests unit --changed` |
| 3 | Push і draft PR | — | `pr-gate open --draft` з `Closes #494`; тіло — блоки й розвилки | 2 | `pr-gate open --draft` |
| 4 | `importAccounts` і вхід `./accounts` | нова тека `accounts` у `packages/designer/src` (схема файлу, передперевірка, запис, звіт), `package.json` `exports`/`publishConfig`, `tsdown.config.ts`, пакувальний тест входу | DB-тести §5.3 спеки 1, 4–8 і інваріанти «Хеш», «Повідомлення», «Заблокований», «Email чужого id» зелені в designer; `accounts.provisioning-missing` на базі без тригера; пакувальний тест імпортує `@simetrajs/designer/accounts` з тарбола | 2 | `run-tests unit --filter packages/designer/src/accounts`; `run-tests db --filter accounts-import` (новий DB-тест там само); пакування — лише CI (job `packaging`, `pnpm test:packaging`) |
| 5 | Скрипт шаблону й вхід імпортованого | `template/scripts/import-accounts.mjs`; DB-тест шаблону | скрипт читає `SIMETRA_AUTH_DATABASE_URL` і `--file`, друкує звіт без email; тести §5.3 спеки 2–3 (код на пошту → сесія з тим самим `id`, `current_user_id()` з її claims = `id`; немає `credential`, `/sign-in/email` — відмова) зелені | 4 | `run-tests db --filter import-accounts` (новий DB-тест у `packages/create-simetra-app/template/test`) |
| 6 | Охоронець прив'язки | `template/src/server/auth.ts` (`validateUserInfo`), подія журналу host-а, DB-тест шаблону | тести §5.4 спеки 1–5 і чотири рядки прив'язки таблиці інваріантів зелені; наявні `self-sign-up.db.test.ts`, `auth-options.test.ts`, `auth-config.test.ts` зелені | 5 | `run-tests db --filter oauth-link` (новий DB-тест там само); `run-tests unit --changed` |
| 7 | Діагностика `sql.provider-function-foreign` | `packages/simetra/src/compiler/messages.ts`, судді `sql/heads.ts`, `sql/function-body.ts`/`sql/command-context.ts`, суддя виразів (`sql.expression-call-not-allowed`) | unit-тести §5.5 спеки зелені; мутація «перевірка за іменем `auth.uid` замість `PROVIDER_FUNCTIONS`» — тест з іншою функцією переліку червоний; наявні тести компілятора зелені | 0 | `run-tests unit --filter packages/simetra/src/compiler`; `pnpm metadata:check` |
| 8 | Документи | скіл `simetra-adoption` (розділ маршруту, запит вибірки, PII файлу), `packages/create-simetra-app/template/README.md` (перший вхід імпортованого), `docs/architecture/host-template.md` «Сесія й claims» | `doc anchors` і `doc lint` чисті; запит вибірки називає лише поля `ImportedAccount` | 5, 6, 7 | `doc anchors`; `doc lint` |
| 9 | Фінальне рев'ю | гілка | `agent-kit:landed-review` лінзами безпеки (Opus) і тестів; знахідки закрито | 8 | `pr-gate` CI зелений |

Задача 7 не залежить від 1–6 і йде паралельно лише в окремому worktree; в одному checkout — після 6 (виконавці з комітами — послідовно).

## Задачі власника

Немає.

## Підсумок аудиту

(пише автор після аудиту)
