# Профіль провайдера `postgres`: ролі, ідентичність, outbox, файли, стек

> **Ухвалено:** 2026-11-08, рішення — архітекторка. Закриває
> відкриті питання §5 [спеки профілів провайдера](2026-10-23-provider-profiles-design.md).
> **Напрям власника (2026-11-08,
> [ADR-0084](../../adr/0084-postgres-profile-primary.md)).** Профіль `postgres` — основний: чистий
> Postgres 17, Centrifugo (сигнали), Garage (файли), Better Auth
> (ідентичність). Профіль `supabase` лишається. Realtime — частина стеку з
> першого дня в **обох** профілях; транспорт сигналу один — outbox →
> вбудований PG-споживач Centrifugo → канал з токеном від сервера. Supabase
> Realtime не використовується й у профілі `supabase`.
> **Межа з редакцією 3 спеки П4-B.** Формат сигналу, канали,
> `signal_topic_allowed` в обох режимах, `runtime.authorizeChannels`,
> політика `INSERT` на outbox у режимі відправки, порт каналу з `recovered`
> і приймач — у спеці П4-B (редакція 3). Ця спека дає транспорт під ними:
> таблицю outbox, споживача, з'єднання, конфіг Centrifugo, підпис токена.
> **Шляхи:** без префікса — це репо.

---

## 1. Мета й критерії

Спека профілів (ПП1–ПП7) ухвалила форму профілю `postgres`, але лишила
механізми її §5 відкритими. Ця спека дає їм правило, причину, вплив на код
і тест, а також стек розробки й CI для обох профілів і порядок блоків.

**Критерії успіху:**

1. Застосунок на `postgres` запускається без жодного компонента Supabase:
   Postgres 17 з contrib, Garage, Better Auth у host-і; Centrifugo поруч зі стендом застосунку.
2. Застосунок перемикається між профілями зміною `database.provider` і
   переходом даних; метадані й модулі не змінюються (ПП1).
3. Шлях сигналу однаковий в обох профілях: та сама таблиця outbox, той самий
   споживач, ті самі канали й токени.
4. DB-тести платформи йдуть на стеку `postgres` типово; на стеку `supabase`
   лишаються регресійні набори прийому й пресета провайдера.

## 2. Рішення

| № | Рішення | Чому |
| --- | --- | --- |
| ПГ1 | **Ролі запиту `postgres` створює платформа:** `simetra_user` (запит користувача) і `simetra_anon` (анонімна сесія, гість), обидві `NOLOGIN NOINHERIT`; `simetra_runtime` — член обох з `SET`. Сервісної ролі профіль не має: `PROVIDER_API_ROLES.postgres.service` — `null` (§3) | [ADR-0087](../../adr/0087-postgres-profile-roles.md) |
| ПГ2 | **Роль-власник `simetra_owner`:** `LOGIN NOSUPERUSER NOINHERIT BYPASSRLS CREATEDB NOCREATEROLE NOREPLICATION`; від неї йде застосування. План у профілі `postgres` відмовляє `plan.owner-not-bypassrls`, коли роль застосування не має `BYPASSRLS` і не суперкористувач (§3.3) | [ADR-0087](../../adr/0087-postgres-profile-roles.md) |
| ПГ3 | **Кластерні ролі створює один крок `simetra roles` від суперкористувача;** далі `simetra_owner` суперкористувача не потребує (§3.4) | [ADR-0087](../../adr/0087-postgres-profile-roles.md) |
| ПГ4 | **Пресет ідентичності Better Auth** — запис даних `PROVIDER_IDENTITY_SOURCES.postgres`: схема `better_auth`, таблиця `user`, ключ `id` типу uuid, імена `name` → `email`, анонімність `isAnonymous`, без м'якого видалення, ключ провайдера `better-auth` (§4) | [ADR-0062](../../adr/0062-identity-provider-as-preset.md) |
| ПГ5 | **Claims із сесії Better Auth формує host:** `{ sub: user.id, is_anonymous }`; JWT для бази немає, claims ставить `set_config` (§4.4) | [ADR-0062](../../adr/0062-identity-provider-as-preset.md) |
| ПГ6 | **Outbox — `simetra.signal_outbox` у форматі споживача Centrifugo**, один розділ, `id bigserial`, тригер `NOTIFY` рівня оператора; однакова в обох профілях (§5) | [ADR-0083](../../adr/0083-realtime-one-transport-outbox-centrifugo.md) |
| ПГ7 | **Споживач outbox — логін `simetra_signals`** з `SELECT` і `DELETE` лише на outbox через групову роль `simetra_signal_consumer` (членство `SET`, роль ставить `ALTER ROLE … SET role`); обидва DSN споживача — пряме з'єднання або пулер у сесійному режимі, transaction-режим заборонено (§5.3) | [ADR-0088](../../adr/0088-centrifugo-namespaces-tokens-port.md) |
| ПГ8 | **Простори Centrifugo `simetra`, `simetra-rights`, `simetra-user`** з історією й `force_recovery`; клієнт не публікує, не читає історію й не підписується без токена (§6) | [ADR-0088](../../adr/0088-centrifugo-namespaces-tokens-port.md) |
| ПГ9 | **Токени Centrifugo — EdDSA (Ed25519), ключі через JWKS host-а**, з `kid` і правилом перекриття під час ротації; TTL токена каналу 5 хв, з'єднання — 15 хв (§6.3) | [ADR-0088](../../adr/0088-centrifugo-namespaces-tokens-port.md) |
| ПГ10 | **Порт сервера сигналів вузький — лише видача токенів** (з'єднання, канал) і JWKS; публікації йдуть через outbox, присутності немає (§7) | [ADR-0088](../../adr/0088-centrifugo-namespaces-tokens-port.md) |
| ПГ11 | **Порт сховища файлів** `FileStore` (put, get, delete) зі структурним адаптером S3; файл — рядок об'єкта з властивістю `storage`; ключ виводиться з id об'єкта й рядка (`o/<об'єкт>/<id>`) і в рядку не зберігається; розмір і тип пише лише платформа — тригер вкладення із запису `simetra.file_attach`, який кличе лише роль `simetra_files` (§3.1, §8); облік обсягу — тригер у транзакції запису рядка (§8) | [ADR-0060](../../adr/0060-files-row-plus-store-port.md) |
| ПГ12 | **Перехідного PostgREST у `postgres` немає.** Джерело читання — лише Server Function (ПП2) (§9) | [ADR-0058](../../adr/0058-read-source-by-profile.md) |
| ПГ13 | **Стек розробки й CI `postgres` — docker compose:** Postgres 17 (образ репо з pgTAP і `plpgsql_check`), Garage; Centrifugo у стеку немає (§10.1); команди `pnpm db:pg:*`; DB-тести типово йдуть на ньому; стек `supabase` заморожено — лише ручний прогін (§10, ADR-0117) | [ADR-0063](../../adr/0063-tests-without-provider-cli.md) |

## 3. Ролі

### 3.1 Склад ролей профілю

| Роль | Атрибути | Членство | Хто створює |
| --- | --- | --- | --- |
| `simetra_owner` | `LOGIN NOSUPERUSER NOINHERIT BYPASSRLS CREATEDB NOCREATEROLE NOREPLICATION` | — | `roles` від суперкористувача |
| `simetra_command` | `NOLOGIN NOINHERIT` | без змін | `roles` |
| `simetra_runtime` | `LOGIN NOINHERIT` | `simetra_command`, `simetra_files`, `simetra_user` і `simetra_anon`, усі `WITH INHERIT FALSE, SET TRUE` | `roles` |
| `simetra_user` | `NOLOGIN NOINHERIT` | — | `roles` |
| `simetra_anon` | `NOLOGIN NOINHERIT` | — | `roles` |
| `simetra_signal_consumer` | `NOLOGIN NOINHERIT` | — | `roles` |
| `simetra_files` | `NOLOGIN NOINHERIT` | — | `roles`; блок ПГ-5 |
| `simetra_signals` | `LOGIN NOINHERIT`; `ALTER ROLE simetra_signals SET role = 'simetra_signal_consumer'` | `simetra_signal_consumer` `WITH INHERIT FALSE, SET TRUE` | `roles`, в обох профілях |
| `simetra_auth` | `LOGIN NOINHERIT` | — | `roles`; власник схем `better_auth` і `agent_oauth` (сервер авторизації агентів, П4-F §5.4) |

Правила:

- Імена — дані T0 (`packages/simetra/src/model/schemas/project.ts`):
  - `PROVIDER_API_ROLES.postgres = { user: "simetra_user", anonymous: "simetra_anon", service: null }`;
  - `LOGIN_ROLE_REQUEST_PURPOSES.postgres = ["user", "anonymous"]`;
  - `PLATFORM_ROLES` дістає `signalConsumer: "simetra_signal_consumer"`;
  - `PLATFORM_ROLES` дістає `files: "simetra_files"` (блок ПГ-5). На
    відміну від `signalConsumer`, це **не** призначення гранту: генератор
    сховища сам пише їй `USAGE ON SCHEMA simetra` і `EXECUTE` явним
    `GRANT` після `executeGrants(signature, [], provider)`, тож декларація
    застосунку її не адресує. Виключення «ключ `PLATFORM_ROLES`, не
    призначення» (тип `PlatformRolePurpose` і фільтр `callersOfRole`) стає
    однією сталою T0. `LOGIN_ROLE_PARENTS.runtime` дістає `files`
    (`INHERIT FALSE, SET TRUE`): `supabase/roles.sql` — адитивно, `postgres`
    — `simetra roles`; `inspect()` доводить `SET LOCAL ROLE simetra_files`,
    як для `simetra_command`, тож рантайм без цього членства не
    стартує;
  - `PLATFORM_LOGIN_ROLES` дістає `signals: "simetra_signals"` (в обох
    профілях);
  - нова мапа T0 `LOGIN_ROLE_PARENTS` — дозволені батьки кожної ролі входу
    платформи: `runtime` — `simetra_command` і ролі запиту за
    `LOGIN_ROLE_REQUEST_PURPOSES`; рядок `signals` — лише
    `simetra_signal_consumer`. Гейт ролей (`platformRoleRefusals`,
    `checkRoles`) звіряє кожну роль входу за її рядком, а не за
    спільною множиною; `PlatformRoleSet.login` стає переліком. Без цього
    `simetra_signals` з членством у `simetra_command` пройшов би гейт, і
    витік DSN споживача дав би роль команд;
  - `PROVIDER_LOGIN_ROLES.postgres = ["simetra_auth"]`;
  - нова мапа `PROVIDER_OWNER_ROLES = { supabase: "postgres", postgres: "simetra_owner" }`
    — очікувана роль застосування.
- Паролі ставить оператор поза платформою (спека П4 §6.2): секретів
  платформа не тримає.
- Інваріанти членства спеки П4 §6.2 діють без змін і для `simetra_user`:
  `simetra_command` і роль запиту не члени одна одної; з ролі запиту не
  досяжна роль з `ADMIN` на ролі платформи чи з `SUPERUSER`.
- `simetra_signals` — роль входу у формі пари гейта ролей
  (`INHERIT FALSE, SET TRUE`, як `simetra_runtime`). Centrifugo не вміє
  `SET ROLE`, тож групу ставить налаштування ролі
  `ALTER ROLE simetra_signals SET role = 'simetra_signal_consumer'`: воно
  діє з першого оператора сесії. Без налаштування споживач лишається під
  роллю без привілеїв і падає `permission denied` — fail-closed. Гранти, як
  і раніше, не видаються ролям входу (`GrantPurpose` без ролей входу).
  Звірка `roles` перевіряє й налаштування ролі (`pg_db_role_setting`).
- **Кластер на застосунок.** Ролі кластерні, а імена фіксовані, тож логін
  одного застосунку (`simetra_auth`, `simetra_signals`, `simetra_runtime`)
  мав би ту саму владу в базі іншого застосунку того самого кластера. Тому в
  профілі `postgres` продовий кластер тримає одну базу застосунку Simetra.
  `roles` закріплює це двома кроками:
  - на цільовій базі — `REVOKE CONNECT … FROM PUBLIC` і адресний
    `GRANT CONNECT` ролям входу Simetra;
  - якщо роль входу Simetra вже має **явний** (не через `PUBLIC`) `CONNECT`
    до іншої бази — це база іншого застосунку, і `roles` відмовляє
    `roles.shared-cluster` з переліком баз.

  Службова база `postgres`, шаблони й тіні мають лише `CONNECT` для
  `PUBLIC` і перевірку не зачіпають. База іншого застосунку Simetra завжди
  має явні гранти, бо її готував той самий `roles`, тож перевірка її
  бачить. Сторонню базу з `CONNECT` для `PUBLIC` роль Simetra відкриває,
  але грантів на її об'єкти не має; це поза межею правила. Спільний стек розробки й тестів цього правила не порушує: тести
  працюють на тегованих іменах ролей (`packages/simetra/test/db/connection.ts`).
  Бази `pnpm demo` і e2e (`prepareDatabase`) тримають те саме правило: `CONNECT` відкликано в `PUBLIC` і виданий лише логінам застосунку (auth, runtime, споживач сигналів; власник і суперкористувач підключаються без гранта). Логіни тих самих імен іншого застосунку Simetra на тому ж стеку підключаються, бо імена загальні для кластера; їх розділяє відкрите рішення про імена ролей платформи на спільному кластері (#354): імена з префіксом застосунку або один застосунок на кластер з перевіркою в `roles`. База `pnpm demo`, створена до цього правила, лишає `CONNECT` у `PUBLIC`, доки її не перестворено командою `pnpm demo:drop`.
  Імена ролей із префіксом застосунку — окреме рішення разом із ролями
  `supabase` (там ролі провайдера теж фіксовані).
- **Зовнішній письменник** ([ADR-0160](../../adr/0160-external-writer-outside-project.md)).
  Застосунок, що пише таблиці бази Simetra власним логіном, — не роль
  платформи й не роль проєкту: `project.meta.json` його не оголошує, `roles`
  його не створює.
  - Логін і `CONNECT` дає оператор (суперкористувач: `simetra_owner` —
    `NOCREATEROLE`) одним скриптом після `roles`: `CREATE ROLE … LOGIN` і
    `GRANT CONNECT ON DATABASE <ціль>`. `roles` на наступних запусках
    відкликає `CONNECT` лише в `PUBLIC`, адресний грант логіну лишається.
  - Копія бази застосунку в тому самому кластері не підтримується: копія
    `CREATE DATABASE … TEMPLATE` гранти рівня бази не копіює й відкрита
    `PUBLIC` (`CONNECT`, `TEMPORARY`), а `roles`, яким торкається копії чи
    `CONNECT` логінів Simetra до неї, відмовляє `roles.shared-cluster` (правило
    «кластер на застосунок»). Інше середовище — новий кластер (dump/restore) і
    той самий порядок: `roles` → скрипт оператора → `plan`.
  - Табличний грант логіну на `CustomTable` — оголошення, не борг (спека П2 §8.6, ADR-0160); грант рівня бази в борг не
    входить: компілятор його відхиляє ([спека П2](2026-09-28-p2-metamodel-compiler-design.md)
    §8.3). Ручні гранти поза проєктом `plan` відкликає (каталожний гейт).
  - Логін має існувати до `plan`: `plan` до тіні перевіряє кожну роль, яку
    називає бажаний SQL, і без неї відмовляє `plan.role-missing`
    ([спека designer](2026-10-02-simetra-designer-design.md) §3.2).
  - Порядок збирання нової бази: `roles` → міграція Better Auth → `roles` →
    логіни зовнішніх письменників і `CONNECT` → `plan`/`apply`.
  - Групова роль для зовнішніх логінів не вводиться: сторонній член ролі
    платформи — відмова гейта ролей (`plan.platform-role-shape`), а `CONNECT`
    через членство діє лише з `INHERIT`.
  - Покроковий опис для споживача — `docs/external-writer.md` шаблону
    застосунку (блок Б3 [спеки М2p](2026-12-11-m2p-host-compatibility-design.md)).

**Тип `ProviderApiRoles`.** Поле `service` стає `string | null`. Генератор
грантів пропускає отримувача `null`: функції множини скоупу й сесії не
дістають `EXECUTE` для сервісної ролі, бо її немає. Значення
`publicRead` (`authenticated`, `anon` у
`packages/simetra/src/model/schemas/public-read.ts`) — мітки призначення в
метаданих, а не імена ролей: генератор мапить їх на `PROVIDER_API_ROLES`
профілю. Перейменування міток не потрібне й у цю спеку не входить.

**Вплив на код:**

- `project.ts` — дані вище;
- `platform-roles.ts` — `platformRoleSet` за профілем, створення ролей
  запиту, власника й споживача, дозволений батько `simetra_signals`,
  налаштування ролі, `DEFAULT_REQUEST_NAMES` без `null`;
- отримувач `null` пропускають усі споживачі `service`:
  `compiler/access-units.ts`, `compiler/platform/units.ts`
  (`SESSION_ROLES`), `schema/apply/plan.ts`
  (`plan.service-role-access-lost`),
  `packages/simetra/src/schema/apply/promotion/access.ts`,
  `packages/designer/src/io/data.ts` (`dataGuardFactsParams`). Повний
  перелік дає `grep -rn "\.service\b" packages/*/src` перед блоком.

**Тест:** DB-тест `roles` на тегованих іменах — атрибути й рядки
`pg_auth_members` кожної пари за таблицею вище; повторний запуск нічого не
змінює; `simetra_runtime` без `SET ROLE` не читає таблиці виду; гейт ролей
відмовляє на `simetra_user` з членом-посередником з `CREATEROLE`.

### 3.2 Гранти ролей запиту

Генератор грантів (`tableGrants`, `executeGrants`) працює за призначенням,
тож у `postgres` він видає ті самі гранти, що й у `supabase`, але
отримувачам `simetra_user` і `simetra_anon`. Окремого коду профілю немає.
Додаткові гранти профілю — лише для outbox (§5.2).

### 3.3 Власник з `BYPASSRLS`

**Правило.** У профілі `postgres` роль застосування — `simetra_owner`. Вона
володіє схемою `simetra`, схемами застосунку й усіма керованими об'єктами
(платформна спека §6.7). На вході плану й застосування T2 читає атрибути
`current_user`; без `rolbypassrls` і без `rolsuper` — відмова
`plan.owner-not-bypassrls` з порадою `ALTER ROLE … BYPASSRLS` від
суперкористувача. Ще до цього `current_user` зі спільних входів сервісів
провайдера (`PROVIDER_LOGIN_ROLES` профілю моделі; у `postgres` —
`simetra_auth`) дає відмову `plan.owner-provider-login` навіть з
`BYPASSRLS` чи суперкористувачем: власником об'єктів застосунку став би вхід,
під яким працюють сервіси. Порада — власний вхід мігратора. Те саме рішення
діє на плані, застосуванні й репетиції. Перелік входів Supabase — усі ролі
`LOGIN` закріпленого образу, крім ролі-власника `postgres` (нею працюють
мігратор і пулер Supavisor) і входів платформи; тест стеку падає на кожній
іншій ролі входу, якої немає ні в переліку, ні серед винятків з причиною.
Сесії Auth, Storage й Realtime входять ролями переліку, а `authenticator`
(PostgREST) — член ролей запиту API. Входи, які є лише на хостингу
провайдера, локальний стек не показує — це залишковий ризик переліку.
Суперкористувач як роль плану й застосування лишається дозволеним
(самостійно розгорнутий мігратор).

**Причина.** Definer-функції платформи йдуть із `SET row_security = off`
(функції прав, `rights_bump`, функції сигналів, обхід ієрархії). Postgres
у такому режимі не пропускає RLS мовчки: запит до відношення, на яке діє
чужа політика, падає `42501`. Власник таблиці RLS обходить сам, але не на
прийнятих таблицях-джерелах з іншим власником (спека прав §4.7) і не на
таблицях з `FORCE ROW LEVEL SECURITY`. У Supabase роль `postgres` має
`BYPASSRLS`; без того самого атрибута в `postgres` профілі ті самі функції
поводились би інакше. Fail-closed лишається: функція відмовляє, а не читає
порожню множину.

**Вплив на код:** перевірка в `packages/simetra/src/schema/apply/plan.ts`
за даними профілю (у профілі `supabase` вона теж діє: роль `postgres`
проходить); діагностика в `compiler/messages.ts`.

**Тест:** DB-тест — план від тегованої ролі-власника без `BYPASSRLS` дає
`plan.owner-not-bypassrls` до першого кроку; з атрибутом — план іде.

### 3.4 Хто створює ролі

- `simetra roles` у профілі `postgres` виконує суперкористувач (DSN
  оператора). Інструмент створює відсутні ролі §3.1, звіряє наявні, видає
  адресні гранти на `better_auth` (§4.2) і готує шаблон тіней з
  `plpgsql_check` (§3.5). Повторний запуск ідемпотентний.
  Наявній ролі входу, якій бракує обов'язкового батька профілю, `roles`
  додає членство в формі пари `WITH INHERIT FALSE, SET TRUE`; зайвий батько,
  інша форма членства й інші атрибути лишаються відмовою
  (`plan.platform-role-shape`).
- **Сесія суперкористувача захищена від об'єктів власника.** База належить
  `simetra_owner`, тож він може поставити `search_path` на базу чи
  покласти в `public` функцію з іменем вбудованої; суперкористувач `roles`
  виконав би її (клас CVE-2018-1058). Тому `roles` першим оператором ставить
  `SET search_path = pg_catalog, pg_temp`, кваліфікує кожне ім'я в своєму
  SQL і відмовляє `roles.unsafe-schema`, коли схема `extensions` належить
  не суперкористувачу. Тест: власник ставить `search_path` бази й кладе
  `public.format`; наступний `roles` цієї функції не викликає.
- **Шаблон перевіряється до довіри.** Шаблон, яким володіє не
  суперкористувач, що приймає з'єднання або закритий (`NOT datallowconn`),
  але не позначений `datistemplate`, `roles` відхиляє `roles.unsafe-template`:
  закритий не-шаблон не можна оглянути без з'єднання, а підключення до нього
  суперкористувачем віддало б сесію його вмісту.
- **`roles` лікує заявлений стан.** На кожному запуску `roles` заново видає
  `REVOKE`/`GRANT CONNECT` на цільовій базі й `ALTER ROLE … SET search_path`
  на рівні ролі; повторний запуск нічого не створює, а розбіжність у цих
  налаштуваннях виправляє. Інший `search_path` ролі `simetra_auth` для цієї
  бази `roles` не виправляє, а відхиляє (`roles.unsafe-schema`, §4.2 крок 2).
- **Залишковий ризик.** Власник бази може поставити `local_preload_libraries`
  на свою базу: бібліотеки вантажаться з `$libdir/plugins` під час
  з'єднання, раніше за будь-який пролог, тож `roles` цього не зупиняє.
  Каталог `$libdir/plugins` тримає чистим адміністратор сервера.
- `plan` і `apply` від суперкористувача не вимагають: `simetra_owner` має
  `CREATEDB` для co-located тіні (платформна спека §6.2).
- **Цільова база належить `simetra_owner`.** `roles` створює її
  (`CREATE DATABASE … OWNER simetra_owner`) або звіряє власника наявної;
  інший власник — відмова `roles.database-owner`. Причина: з Postgres 15
  схемою `public` володіє `pg_database_owner`, а схеми `simetra` і
  застосунку власник створює правом `CREATE` на базу.
- **Колляція бази й шаблону — ICU `en-US`.** `roles` створює цільову базу й
  `simetra_template` з `template0` з `LOCALE_PROVIDER icu ICU_LOCALE 'en-US'`
  (`PROVIDER_DATABASE_LOCALES` у `packages/simetra/src/schema/engine/provider/presets.ts`);
  тіні, копії доказу й теговані тестові бази успадковують її від шаблону.
  Причина: обчислювач фільтра на клієнті порівнює рядки колатором `en-US`
  (спека П4-B §4.2), і порядок рядків у базі та на клієнті мусить
  збігатися. Наявну базу чи шаблон з іншою колляцією (зокрема з правилами
  ICU, `daticurules`) — і створені
  платформою, і базу споживача — `roles` не перестворює й не видаляє, а
  відхиляє `roles.database-locale` у фазі читання, до будь-якого запису:
  колляцію бази не змінити `ALTER`-ом, а перестворення втратило б дані.
  Підказка відмови описує ручний шлях: дамп, видалення, повторний `roles`,
  відновлення (для шаблону — лише видалення й повторний `roles`).
- `roles` без суперкористувача у `postgres` відмовляє
  `roles.superuser-required` і нічого не створює: половина ролей без
  `BYPASSRLS` мовчки змінила б поведінку прав.
- **Розширення перевіряється наперед.** Коли фаза запису ставитиме
  `plpgsql_check` (§3.5) — його немає в цільовій базі чи в незапечатаному
  шаблоні, або бази чи шаблону ще немає, — фаза читання звіряє
  `pg_available_extensions` сервера. Розширення, якого сервер не пропонує, —
  відмова `roles.extension-unavailable` з параметром `extension` до
  будь-якого запису; підказка називає пакет сервера. Причина: сирий
  `CREATE EXTENSION` упав би посеред фази запису, коли ролі й база вже
  створені, і не сказав би, чого бракує. Наявність у базі читається з
  `pg_extension` самої бази, доступність — з представлення кластера.
- **Паролі розробника — опція `devPasswords`.** `roles` з нею ставить
  пароль кожній ролі входу профілю, яку створює цей запуск (власник,
  `simetra_auth`, `simetra_runtime`, `simetra_signals`; імена — з даних T0),
  у транзакції її створення: `ALTER ROLE … PASSWORD` рядком `E'…'`.
  Значення — зі змінних `SIMETRA_OWNER_DEV_PASSWORD`,
  `SIMETRA_AUTH_DEV_PASSWORD`, `SIMETRA_RUNTIME_DEV_PASSWORD`,
  `SIMETRA_SIGNALS_DEV_PASSWORD` середовища запуску, ніколи з входу
  інструмента; у вивід, структурований результат і діагностики потрапляють
  лише імена ролей і змінних. Наявна роль свого пароля не змінює. Відмови —
  до будь-якого з'єднання: змінна не задана чи порожня —
  `roles.dev-password-missing` (`variable`); хост цілі, який візьме драйвер,
  не ця машина (`localhost`, `127.0.0.0/8`, `::1`, unix-сокет — та сама
  межа, що в інструментів даних) — `roles.dev-passwords-remote` (`host`);
  провайдер не `postgres` чи файлу проєкту немає —
  `roles.dev-passwords-unsupported`. Причина: відомий пароль прийнятний лише
  в базі розробника, а пароль, поставлений окремою транзакцією після
  створення, лишив би роль без пароля, якої повторний запуск уже не торкнеться.

### 3.5 `plpgsql_check`

Перевірку тіл функцій дає `plpgsql_check` (платформна спека §6.11), а
промоція без нього — відмова (спека промоції §7.2). Розширення не довірене,
тож `simetra_owner` його не створює. Перевірки тіл ідуть на цілі й на
копії доказу; копію, як і тінь, адаптер pg-delta створює з `template0`
(`provisionCoLocatedShadow`), а раннер на копії без розширення пробує
`CREATE EXTENSION` сам — і від `simetra_owner` падає.

**Правило.** `roles` від суперкористувача:

1. ставить `CREATE EXTENSION plpgsql_check SCHEMA extensions` у цільовій
   базі (схема `extensions` — суперкористувача, `USAGE` для `simetra_owner`);
   крок без `IF NOT EXISTS`: наявне розширення пропускає знімок фази читання,
   а об'єкт, що з'явився між фазами, — помилка оператора;
2. створює базу-шаблон `simetra_template` з `template0` з колляцією ICU
   `en-US` (§3.4), ставить у неї те саме розширення й позначає
   `IS_TEMPLATE true, ALLOW_CONNECTIONS false`.

У профілі `postgres` адаптер схемного рушія створює тінь і копію доказу
`CREATE DATABASE … TEMPLATE simetra_template` від `simetra_owner` (право
`CREATEDB` і позначка шаблону цього досить), а не через
`provisionCoLocatedShadow`, де `template0` зашитий. Тоді режим перевірки —
`installed` на цілі й на копії. Копія не створюється з цілі як шаблону,
тож даних цілі (зокрема таблиць `better_auth`) у ній немає.
Невдалий `DROP` такої тіні не затирає результат і не мовчить:
попередження `engine.shadow-drop-failed` з іменем тіні й SQLSTATE стоїть у
діагностиках результату, а на шляху винятку — у полі `shadowDrop` того
самого винятку, яке межа `io/database.ts` показує поруч із причиною.
`PROVIDER_INSTALLABLE_EXTENSIONS.postgres` — порожній перелік. Теговані
тестові бази стек створює з того самого шаблону.

**Вплив на код:** власна провізія co-located бази в
`packages/designer/src/schema-engine/pg-delta/adapter.ts` для `postgres`
(запасний шлях платформної спеки §6.2 — під доведену прогалину двигуна).
Прохання до pg-delta про опцію шаблону — зовнішня дія, її вирішує власник.

**Тест:** DB — ціль, тінь і копія доказу від `simetra_owner` мають режим
`installed`; у копії немає рядків цілі.

## 4. Ідентичність: Better Auth

### 4.1 Запис пресету

`PROVIDER_IDENTITY_SOURCES.postgres`:

| Поле `IdentitySource` | Значення | Чому |
| --- | --- | --- |
| `table` | `{ schema: "better_auth", name: "user" }` | фіксована схема дає статичний пресет гейта; ім'я таблиці — типове в Better Auth |
| `keyColumn` | `id` | з `advanced.database.generateId: "uuid"` колонка має тип `uuid` (С8: ключ облікового запису = `id` «Користувачів») |
| `nameSources` | `[{ column: "name" }, { column: "email" }]` | `name` у Better Auth обов'язкове, але може бути порожнім; порожні джерела генератор пропускає |
| `anonymousColumn` | `isAnonymous` | колонка плагіна `anonymous`; без плагіна колонки немає — див. нижче |
| `deletedAtColumn` | немає | Better Auth видаляє обліковий запис фізично (`deleteUser`) |
| `providerKey` | `better-auth` | значення `simetra.identities.provider` |
| `subjectIsUserId` | `true` | `sub` = `user.id` = id «Користувачів» |
| `anonymousClaim` | `is_anonymous` | той самий claim, що в `supabase` |

**Імена колонок.** Вбудований адаптер Better Auth (Kysely) створює колонки
з іменами полів, тобто `"isAnonymous"`, `"emailVerified"` у лапках.
Генератор провізії вже бере кожне ім'я через `quoteIdent`
(`packages/simetra/src/compiler/platform/units.ts`); тест пресету це
закріплює для імен у верхньому регістрі. Шаблон host-а фіксує
вбудований адаптер; адаптер Drizzle з `snake_case` — інша форма колонок і
поза пресетом.

**Плагін `anonymous` обов'язковий у шаблоні host-а.** Пресет посилається на
`isAnonymous`; без плагіна колонки немає, і тригер
`simetra_provision_converted_user` не створюється. Тому шаблон host-а
вмикає плагін завжди, а DB-тест пресету йде на таблиці з колонкою.

### 4.2 Схема й порядок розгортання

1. `roles` створює `simetra_auth` і схеми `better_auth` та `agent_oauth`
   (схема сервера авторизації агентів, П4-F §5.4), обидві з
   `AUTHORIZATION simetra_auth`; кожну схему `roles` створює за окремим
   фактом, тож база, підготована раніше, отримує `agent_oauth` повторним
   `roles`. Таблиці `agent_oauth` створює крок налаштування бази шаблону від
   `simetra_auth`, після міграції Better Auth (зовнішній ключ на
   `better_auth."user"`).
2. Міграція Better Auth від `simetra_auth` створює свої таблиці. Схемою
   володіє вона, а не платформа (ПП5). Конфіг — без `database.schemaName`:
   з ним Better Auth шле `CREATE SCHEMA IF NOT EXISTS`, а Postgres
   перевіряє `CREATE` на базу раніше за `IF NOT EXISTS`, тож міграція від
   `simetra_auth` падає. Таблиці потрапляють у `better_auth` через
   `search_path = better_auth`. Головний засіб — опція з'єднання пулу
   host-а й тестів (`options=-c search_path=better_auth`); налаштування
   ролі — другий шар, бо роль сама може його переписати: `roles` ставить
   `ALTER ROLE simetra_auth SET search_path = better_auth` і
   `ALTER ROLE simetra_auth IN DATABASE <база> SET search_path = better_auth`.
   `roles` перевіряє: обидві схеми, `better_auth` і `agent_oauth`, належать
   `simetra_auth`; `simetra_auth` не має `CREATE` ні на базу, ні на
   `public`; жодне відношення з `relowner = simetra_auth` не лежить поза
   `better_auth` і `agent_oauth`; рядок `pg_db_role_setting` ролі
   `simetra_auth` для цілі не задає `search_path`, іншого за `better_auth`.
3. Повторний `roles` (суперкористувач) видає адресно
   `GRANT USAGE ON SCHEMA better_auth TO simetra_owner` і
   `GRANT TRIGGER, REFERENCES ON better_auth."user" TO simetra_owner` — лише
   на цю таблицю, без типових привілеїв схеми. `REFERENCES` потрібен, бо
   модель споживача може мати зовнішній ключ на таблицю ідентичності, як
   `auth.users` на `supabase`; межа довіри не змінюється, бо власник і так
   дорівнює базі. Таблиці ще немає — `roles` називає
   пропуск.
4. `simetra apply` від `simetra_owner` ставить функції й тригери провізії
   так само, як у `supabase`: тригери — частина бажаного стану
   (`packages/simetra/src/compiler/platform/units.ts`), і гейт, план і
   доказ працюють з ними без винятків. Немає `better_auth."user"` на цілі —
   відмова плану `plan.identity-table-missing` з порадою виконати кроки 2–3;
   немає гранту — та сама відмова з іншою порадою.

**Межа довіри: власник рівний базі.** Тригер виконує функцію з правами
ролі, що змінює таблицю, якщо функція не `SECURITY DEFINER`. Тож власник
із `TRIGGER` на `better_auth."user"` (чи власник функції провізії, яку
кличе будь-який тригер) може виконати код від `simetra_auth` і прочитати
`better_auth.session` і `account`. Відділити від власника секрети Better
Auth не можна дешево, і це не мета: `simetra_owner` і так володіє всіма
даними застосунку з `BYPASSRLS` і функцією `current_user_id()`, тобто вже
може діяти від імені будь-якого користувача. Тому DSN власника — секрет
рівня суперкористувача бази: лише в кроці застосування, ніколи в рантаймі
чи host-і. Рантайм host-а не має DSN власника; гейт це перевіряє:
`createCommandRuntime` на першому з'єднанні судить факти `session_user` і
відмовляє `command.privileged-login`, коли роль входу (сама чи через будь-яке
членство) досягає: власника схеми `simetra`; ролі з іменем
`PROVIDER_OWNER_ROLES[provider]`; ролі з `rolsuper`, `rolbypassrls` чи
`rolcreaterole`; вбудованих `pg_execute_server_program`,
`pg_read_server_files`, `pg_write_server_files`; вбудованих
`pg_read_all_data` і `pg_write_all_data` (читання й запис повз гранти, зокрема
токени сесій у `better_auth`, де RLS немає); `pg_database_owner`, тобто
володіння поточною базою; ролі входу провайдера
(`PROVIDER_LOGIN_ROLES`, на `postgres` — `simetra_auth`, власник таблиці
Better Auth); сервісної ролі профілю, коли вона не `null`. Гейт судить факти,
а не ім'я, бо `NOINHERIT` не захищає: `SET ROLE` дає владу ролі. Порт
`CommandDatabase` входить роллю входу напряму; пул, що входить
суперкористувачем і робить `SET SESSION AUTHORIZATION`, поза моделлю довіри
(такий host уже тримає DSN суперкористувача). DB-тест — рантайм на DSN
власника не створюється. Типових привілеїв на всю схему `better_auth` немає, щоб
`TRIGGER` не розповзався на нові таблиці провайдера.

**Зняття й заміна тригера.** `DROP TRIGGER` вимагає власника таблиці, а
`TRIGGER` дає лише створення. Тому план відмовляє
`plan.identity-trigger-locked` на кроці `DROP TRIGGER` провізії на
`better_auth."user"`, з порадою виконати цей крок від `simetra_auth`; гейт
судить дані T2 `PROVIDER_IDENTITY_TRIGGER_LOCKED`, а не факт власності.
`CREATE OR REPLACE TRIGGER` потребує лише привілею `TRIGGER` і проходить.
Увімкнення вимкненого живого тригера провізії (`ALTER TABLE … ENABLE
TRIGGER`) теж вимагає власника таблиці, тож той самий гейт відмовляє й на
ньому, з причиною `disabled` (зняття — `removed`) і порадою ввімкнути тригер
від `simetra_auth`.
Це окрема перевірка плану, а не `PROVIDER_LOCKS`: та мапа
описує замки supautils з налаштуванням цілі, а в чистому Postgres їх
немає (`PROVIDER_LOCKS.postgres` — порожні `sources` і `services`). Зміна
тіла провізії тригера не чіпає: тіло — функція `simetra`.

Гейт бачить у схемі `better_auth` лише тригери провізії
(`PROVIDER_SURFACES.postgres`, клас `trigger`, таблиця `user`); клас `references` лише фіксує привілей власника на цій таблиці, одиниць застосунку не додає.

**Значення пресету `postgres` у мапах T0 і T2** (виконавцю не вгадувати):

| Мапа | Значення `postgres` |
| --- | --- |
| `PROVIDER_SCHEMAS` | `agent_oauth`, `better_auth`, `extensions`, `information_schema` (`agent_oauth` — схема сервера авторизації агентів, П4-F §5.4) |
| `PROVIDER_EVENT_SOURCES` | `better_auth."user"` з колонками `id`, `name`, `email`, `emailVerified`, `image`, `createdAt`, `updatedAt`, `isAnonymous`; джерела `storage.objects` немає |
| `PROVIDER_FUNCTIONS` | порожньо (`auth.uid` тощо — лише `supabase`) |
| `PROVIDER_EXPRESSION_FUNCTIONS` | порожньо: `gen_random_uuid()` — ядро Postgres |
| `PROVIDER_SYSTEM_ROLES` | порожньо: `simetra_auth` не має типових привілеїв у схемах межі |
| `PROVIDER_SURFACES` | `{ schema: "better_auth", table: "user", classes: ["trigger", "references"] }` |
| `PROVIDER_IDENTITY_TRIGGER_LOCKED` | `true` (`supabase` — `false`: роль `postgres` знімає тригер на `auth.users`, хоч не власник, завдяки supautils) |
| `PROVIDER_LOCKS` | `{ sources: [], services: [] }`; зняття тригера судить `plan.identity-trigger-locked` (див. вище) |
| `PROVIDER_INSTALLABLE_EXTENSIONS` | порожньо (§3.5) |
| `PROVIDER_EXPECTED_BLIND_FUNCTIONS` | порожньо |
| розширення поза керуванням | `plpgsql`, `plpgsql_check` |
| гранти схеми `public` у засіві тіні | лише вбудовані Postgres 15+ (`USAGE` для `PUBLIC`, власник — `pg_database_owner`) |
| засів тіні (`renderProviderSeed("postgres")`) | порожній: заглушку `better_auth."user"` дає профіль pg-delta (нижче) |
| профіль pg-delta (`scopeProfile`, `packages/designer/src/schema-engine/pg-delta/policy.ts`) | власний `IntegrationProfile` `simetra-postgres`: `assumedSchemas: ["agent_oauth", "better_auth"]` (`PROVIDER_ASSUMED_SCHEMAS.postgres`); схеми `extensions` і `agent_oauth` з об'єктами — жорстке виключення (`agent_oauth` — схема сервера авторизації агентів, П4-F §5.4: її створює `roles`, таблиці — крок налаштування бази шаблону, тож без виключення план бачив би їх дрейфом); ACL, коментарі й мітки безпеки схем `agent_oauth`, `better_auth` і `extensions` виключено; `handlers: []`; без `supabasePolicy`, `assumedRoles`, `assumedPublications`, `assumedExtensions`, `assumedDefaultGrants`, `defaultOwner`. Без `defaultOwner` ребро `owner` до ролі сесії прибирає мапер рушія (`map-model.ts`), а власник, інший за роль сесії, лишається `engine.unrepresentable` з іменем ролі. Ролей кластера політика профілю не виключає: план двигуна йде в межі бази (scope `database`), що прибирає факти ролей і членств з порівнюваного виду, а виключення ролі політикою прибрало б і ребро `owner` до неї, тож чужий власник став би тихим |

Споживачі, що зараз читають `PROVIDER_SCHEMAS.supabase` чи `SUPABASE_*`
напряму, переходять на `scope.provider`:
`packages/simetra/src/schema/engine/desired.ts`,
`packages/designer/src/schema-engine/census-read.ts`,
`packages/designer/src/schema-engine/pg-delta/policy.ts`,
`packages/designer/src/schema-engine/pg-delta/map-units.ts`,
`packages/designer/src/schema-engine/pg-delta/adapter.ts`,
`packages/designer/src/tools/database-tools.ts`. Перелік перед блоком
перераховує `grep -rn "\.supabase\b\|SUPABASE_" packages/*/src`.

**Тінь.** Заглушку `better_auth."user"` у тіні дає той самий механізм, що
й `auth.users` у `supabase`: pg-delta виводить засів припущених схем із
фактів цілі (`seedAssumedSchemas`). Тож колонки заглушки — колонки
справжньої таблиці цілі, зокрема всі колонки `PROVIDER_EVENT_SOURCES`, і
рукописного `CREATE TABLE` у пресеті немає. Для цього `scopeProfile` дає
для `postgres` власний профіль (таблиця вище) замість `supabaseProfile`.
Припущена й виключена схема стає reference-only, і засів видав би
`CREATE SCHEMA "extensions"`, що на тіні з шаблону падає `42P06`, тому
`extensions` не припущена, а виключена. Без виключення ACL схеми
`better_auth` план відкликав би гранти `roles` на неї. Засів живе лише в
тіні й ніколи не потрапляє в ціль: таблицю ідентичності цілі дає тільки
міграція Better Auth від `simetra_auth`.

Зовнішній тригер на `better_auth."user"` (правило межі — платформна спека
§6.9) політика межі (`scopePolicy`) виключає, як і тригер з функцією в
`better_auth`. Засів припущеної схеми переносить і його, а залежність,
обрізану політикою, вважає наявною в кластері. Тож середовище тіні й копії
до засіву включає дослівно з цілі функції таких тригерів поза припущеною
`better_auth` (`readShadowEnvironment`), зокрема в `extensions`: її
шаблон тіні тримає суперкористувач, тож функцію там роль плану не створить,
і план відмовляє кодом `engine.environment-failed`.

### 4.3 Життєвий цикл облікового запису

| Подія Better Auth | Що бачить база | Що робить платформа |
| --- | --- | --- |
| реєстрація | `INSERT` у `user` з `isAnonymous` false чи `NULL` | тригер провізії: `identities` і рядок «Користувачі» в тій самій транзакції (С3) |
| анонімний вхід | `INSERT` з `isAnonymous = true` | пропуск: анонім не провізується (спека системної схеми §12) |
| прив'язка аноніма до постійного входу | `INSERT` нового `user` і `DELETE` анонімного (типова поведінка плагіна) | провізія нового; видалення аноніма — no-op, бо ідентичності немає |
| зміна `isAnonymous` з true на false на місці | `UPDATE OF "isAnonymous"` | тригер конвертації провізує тим самим шляхом |
| видалення облікового запису (`deleteUser`) | `DELETE` з `user`; сесії й облікові записи — каскадом Better Auth | тригер недійсності: видаляє `identities`, ставить `invalid` (С4) |
| бан (плагін `admin`) | `UPDATE` колонок `banned*` | нічого: бан діє на вході Better Auth; блокування в застосунку — платформна команда `invalid` (С4) |

FK з «Користувачів» на `better_auth."user"` немає (як С8 для Supabase).

### 4.4 Claims із сесії

Host реалізує порт `VerifySession` (`packages/simetra/src/model/runtime/session.ts`)
над Better Auth:

1. `auth.api.getSession({ headers })` → сесія чи `null`.
2. `null` → `null` (запит без сесії).
3. Інакше claims `{ sub: session.user.id, is_anonymous: session.user.isAnonymous === true }`.

Правила:

- `sub` — рядок uuid у нижньому регістрі; `simetra.current_user_id()` шукає
  ідентичність за `(better-auth, sub)` і повертає `NULL` для аноніма й
  недійсного користувача (С5).
- `role`, `iss`, `aud` у claims не потрібні: роль ставить `runCommand` чи
  читання (`SET LOCAL ROLE`), а не claim.
- Act-as — claim `act` за С5; Better Auth його не дає, тож його ставить
  лише агентний шлях платформи (П4-F).
- Недійсність діє на наступному запиті: claims формуються на кожен запит,
  а `current_user_id()` читає `invalid`.
- Шаблон host-а не вмикає кеш сесії в cookie (`session.cookieCache`): з
  ним відкликана чи забанена сесія жила б до `maxAge` кешу без звернення
  до бази, зокрема на endpoint-ах токенів і файлів.

**Анонімна сесія читає як гість.** Сесія аноніма Better Auth має `sub`, а
політика `<t>_public_read` для ролі запиту користувача відкриває рядки будь-
кому з цією роллю (платформна спека §6.8). Тому T3 обирає роль запиту за
claim `anonymousClaim` пресету: значення `true` чи `"true"` → роль призначення
`anonymous` (`simetra_anon`), `false` чи `"false"` — `user`; SQL судить так
само (`->> … = 'true'`). **Відсутній claim — відмова:** профіль з
`anonymousClaim` ≠ `null` вимагає claim, інакше читання й команда
відмовляють `command.unauthenticated` до будь-якого I/O (адаптер host-а, що
забув claim, інакше тихо дав би анонімові роль `user`). Правило діє на
claims із суб'єктом (`sub`). Анонім бачить лише
`publicRead: anon`, команди йому відмовляють (`current_user_id()` —
`NULL`), токенів Centrifugo й endpoint-ів файлів він не отримує. Правило
діє в T3 для обох профілів на дверях Server Function (на `supabase` роль
входу рантайму — член `anon`); у `supabase` двері
PostgREST ставлять роль за claim `role` провайдера, і їх вирівнює окреме
рішення архітекторки (§14).

**Вплив на код:** запис пресету в `project.ts`; адаптер `verifySession`
Better Auth — у шаблоні host-а (П4-D), не в `simetra`: пакет не залежить від
`better-auth`.

**Тест:** DB-тест провізії на стеку `postgres` з таблицею, створеною
справжньою міграцією Better Auth закріпленої версії (не рукописним DDL):
реєстрація, анонім, конвертація на місці, прив'язка з видаленням аноніма,
видалення облікового запису, конкурентна реєстрація того самого `id`. Unit:
SQL провізії з пресету `postgres` бере імена колонок у лапках. Тест профілю
pg-delta `simetra-postgres`: заглушка `better_auth."user"` у тіні має
колонки таблиці цілі.

## 5. Outbox і споживач

Ця частина однакова для обох профілів: Centrifugo читає outbox і з бази
Supabase.

### 5.1 Таблиця

```sql
CREATE TABLE simetra.signal_outbox (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  method     text NOT NULL CHECK (method = 'publish'),
  payload    jsonb NOT NULL,
  partition  integer NOT NULL DEFAULT 0 CHECK (partition = 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
```

- Колонки — рівно формат споживача Centrifugo (`id`, `method`, `payload`,
  `partition`, `created_at`); імена й типи змінювати не можна. `id` —
  identity `ALWAYS`: значення ставить лише база, а вставка в identity-колонку
  не потребує прав на її послідовність.
- Форма `payload` закрита на рівні бази: `CHECK` — рівно ключі `channel`,
  `data`, `idempotency_key`; `channel` відповідає формі топіків П4-B
  (`^simetra(-rights|-user)?:[0-9a-f:-]+$`); `idempotency_key` =
  `data->>'id'` = `id` рядка (його вписує тригер штампа `BEFORE INSERT`:
  роль команд свого `id` не бачить); текст `payload` — не більше 1024
  октетів. Інакше вставка в outbox могла б додати поля запиту
  публікації Centrifugo (`skip_history`, `b64data`, `tags`) чи чужий ключ
  ідемпотентності. Політику `INSERT` режиму відправки П4-B будує над
  `payload->>'channel'`: окремої колонки `topic` у формі споживача немає.
- `id` з послідовності дає порядок вибірки споживача (`ORDER BY id`). Це
  порядок вставки, а не коміту; приймачу порядок не потрібен, бо показ рухає
  версія рядка (звіт спайку realtime, вимога 2).
- Один розділ: `num_partitions = 1`, `CHECK (partition = 0)`.
- `payload` — запит публікації Centrifugo:
  `{ "channel": <топік>, "data": <повідомлення>, "idempotency_key": <id повідомлення> }`.
  Форму `data` і топіка задає П4-B (схема прийнятого повідомлення з верхнім
  `id`). Ця спека додає лише `idempotency_key` = `data->>'id'`: якщо
  споживач опублікував подію, а `DELETE` не закомітився, повтор не дасть
  дубля в історії каналу.
- Таблиця — таблиця фізичного знімка з платформним походженням без об'єкта
  (`origin: { part: "signalOutbox" }`): її несе знімок кожного проєкту,
  тож хеш, порядок створення, `explain` і межа звірки бачать її разом із
  моделлю. Тригери, гранти, політики й `prune` — одиниці платформного шару в
  схемі `simetra`; власник — `simetra_owner` (у `supabase` — роль
  застосування).

### 5.2 Гранти, RLS, `NOTIFY`

- `ENABLE ROW LEVEL SECURITY`, без `FORCE`.
- `simetra_command`: `INSERT (method, payload)`; прав на послідовність `id`
  не треба (identity). Це названий виняток із правила «ролі застосунку не мають грантів на
  таблиці `simetra`» (С1, платформна спека §6.7): сигнал пише функція
  `SECURITY INVOKER` від ролі команд (П4-B). Політику `INSERT` у режимі
  відправки задає П4-B; іншого запису в outbox у ролей застосунку немає.
- `simetra_signal_consumer`: `USAGE` на схему `simetra`, `SELECT` і `DELETE`
  на таблицю й політики `signal_outbox_consumer_select` і
  `signal_outbox_consumer_delete` (`USING (true)`, `TO simetra_signal_consumer`).
  Жодного іншого гранту в схемі `simetra`; це другий названий виняток із
  того самого правила.
- Ролі запиту, `PUBLIC` і сервісна роль — нічого.
- `NOTIFY`: тригер `AFTER INSERT … FOR EACH STATEMENT` кличе
  `pg_notify('simetra_signal_outbox', '0')`. Рівень оператора, а не рядка:
  команда з кількома сигналами дає одне сповіщення; Postgres і так зводить
  однакові сповіщення транзакції в одне. Сповіщення доходить після коміту.
- Advisory lock транзакції споживача (`pg_advisory_xact_lock(hashtext(…))`)
  прав не потребує.

**Поведінка споживача (Centrifugo v6, факти з коду й документації):**

- транзакція на пачку в `READ COMMITTED`: замок розділу → `SELECT id,
  method, payload, partition … WHERE partition = $1 ORDER BY id LIMIT $2` →
  публікація → `DELETE … WHERE id = ANY($1)` → `COMMIT`;
- `FOR UPDATE` не використовується, тож `UPDATE` не потрібен;
- тимчасова помилка публікації (коди 100 і 111) — пачка обривається,
  непублікована подія лишається й повторюється;
- нетимчасова помилка (наприклад 107, некоректний запит) — подію
  позначено обробленою, сигнал губиться (ПП3).

**Втрата публікації.** Сигнал може загубитись: нетимчасова помилка, рестарт
Centrifugo з рушієм у пам'яті, обрив сокета без recovery. Коректність на
доставці не стоїть: приймач перечитує активні вигляди після кожного
приєднання без `recovered`, на фокус і видимість вкладки й з обмеженим
інтервалом (рішення T4 §3.6 і §4, зобов'язання 4; максимальний час збіжності
задає П4-B). Транспорт додає одне: метрика найстаршого `created_at` в outbox
і лічильник помилок споживача (§11). Нетимчасова помилка в нашій формі —
дефект генератора: unit-тест схеми `payload` її запобігає.

**Ріст таблиці.** Поки Centrifugo лежить, outbox росте; після старту
споживач публікує накопичене. Такі сигнали шкоди не роблять (ідемпотентні),
лише зайві перечитування. Платформа дає функцію
`simetra.signal_outbox_prune(p_older_than interval)` для оператора
(`EXECUTE` лише власнику); розкладу в ядрі немає (Р27).

### 5.3 З'єднання споживача

| Параметр Centrifugo | Значення |
| --- | --- |
| `dsn` | логін `simetra_signals`; пряме з'єднання або пулер у **сесійному** режимі |
| `partition_notification_dsn` | пряме з'єднання (для `LISTEN`) |
| `partition_notification_channel` | `simetra_signal_outbox` |
| `outbox_table_name` | `simetra.signal_outbox` |
| `num_partitions` | `1` |
| `partition_select_limit` | `100` (типове) |
| `partition_poll_interval` | `300ms` (типове; страховка, коли `LISTEN` обірвано) |
| `use_try_lock` | `true` (лише один інстанс тримає транзакцію; решта не чекають) |

- Transaction-режим пулера заборонено для обох DSN: `LISTEN` потребує
  власного з'єднання, а драйвер споживача (pgx) типово готує оператори.
- **Supabase.** Пряме з'єднання з базою проєкту (порт 5432 хоста бази) або
  Supavisor у сесійному режимі; `simetra_signals` створює `roles` від ролі
  `postgres`. Локальний стек дає пряме з'єднання на порту бази.
- Рівно один інстанс Centrifugo на застосунок (ПП3). Рушій історії й
  підписок — пам'ять інстансу (§6.1), тож другий інстанс, що читає той
  самий outbox, забирав би сигнали, яких клієнти першого не отримають.
  Кілька інстансів — лише зі спільним рушієм (Redis), окремим рішенням
  (§14). `use_try_lock` лишається: короткий перекрив під час
  перезапуску не тримає транзакцію.

**Вплив на код:** таблиця outbox і одиниці її тригерів, грантів, політик
споживача й функції `prune` — `packages/simetra/src/compiler/platform/outbox.ts`
(одиниці підключає шар платформи, таблицю — знімок кожного проєкту); тіла
`signal`, `signal_invalidate`, `signal_rights` і `signal_user_rights` для
outbox — за цією формою (П4-B §8.2). Канали `simetra-rights:` і
`simetra-user:` у `signal_topic_allowed` у режимі відправки — завжди
`false`; у режимі підписки їх судить П4-B §8.3.

**Тести:**

- unit T1: DDL таблиці дорівнює формату споживача; `payload` сигналу
  проходить схему запиту публікації (`channel`, `data`, `idempotency_key`);
  тригер — рівня оператора;
- DB: `simetra_signals` читає й видаляє рядки, але не вставляє й не
  оновлює; не читає жодної іншої таблиці `simetra` і схем застосунку;
  `simetra_command` вставляє, але не читає й не видаляє; `simetra_user` —
  нічого; одне сповіщення на команду з кількома сигналами; `ROLLBACK` —
  ні рядка, ні сповіщення;
- стенд (Centrifugo в контейнері, §10.4): сигнал команди доходить у канал
  з `LISTEN` (гейт: p95 менше за половину такту опитування; ціль ≤ 50 мс
  p95 без мережі міряє `bench:signals`); з обірваним `LISTEN` — за такт
  опитування; логін `simetra_signals` з грантами лише цієї спеки працює
  (доказ «лише `SELECT` і `DELETE`» на справжньому споживачі).

## 6. Centrifugo

### 6.1 Конфіг

Шаблон конфігу (v6) генерує інструмент designer за проєктом; оператор
підставляє секрети середовищем.

```json
{
  "client": {
    "allowed_origins": ["<origin застосунку>"],
    "token": {
      "jwks_public_endpoint": "<jwksUrl — вхід генератора>",
      "audience": "centrifugo:<project.name>",
      "issuer": "<origin host-а>"
    },
    "recovery_max_publication_limit": 300
  },
  "channel": {
    "max_length": 255,
    "without_namespace": {},
    "namespaces": [
      { "name": "simetra",        "history_size": 100, "history_ttl": "300s", "history_meta_ttl": "24h", "force_recovery": true },
      { "name": "simetra-rights", "history_size": 20,  "history_ttl": "300s", "history_meta_ttl": "24h", "force_recovery": true },
      { "name": "simetra-user",   "history_size": 20,  "history_ttl": "300s", "history_meta_ttl": "24h", "force_recovery": true }
    ]
  },
  "consumers": [ { "enabled": true, "name": "simetra_outbox", "type": "postgresql", "postgresql": { "…": "§5.3" } } ],
  "http_api": { "disabled": true },
  "health": { "enabled": true },
  "log": { "level": "info" }
}
```

Правила:

- `jwksUrl` — вхід генератора, не шаблон: шлях на host-і — константа
  `SIGNALS_JWKS_PATH`, за якою host монтує маршрут. Окремого id застосунку
  немає, тож `audience` будується з `project.name`.
- Простір Centrifugo — частина топіка до першої `:`; топіки П4-B
  (`simetra:…`, `simetra-rights:…`, `simetra-user:…`) лягають у три простори
  без зміни формату.
- Клієнт не публікує, не читає історії вручну, не бачить присутності й не
  підписується без токена каналу: у просторах немає `allow_publish_for_*`,
  `allow_history_for_*`, `allow_presence_for_*`, `allow_subscribe_for_*`.
  Анонімного підключення немає.
- Простір без імені не має жодного дозволу: канал поза трьома просторами
  недосяжний.
- Шаблон перевіряє unit-тест: немає `client.insecure`, `admin`,
  анонімного підключення й жодного `allow_*_for_*`; `http_api.disabled` —
  `true`; `audience` і `issuer` задано. Конфіг стендів (demo, e2e, доставка) будується
  тим самим генератором, лише з адресами стенду; файлів конфігу Centrifugo в
  стеках немає.
- `client.presence_update_interval` — `5s`, `client.expired_sub_close_delay` —
  `25s`, `client.expired_close_delay` — `25s`: вони задають межі відкликання
  підписки й з'єднання (§6.2). Білий список приймає їх лише не більшими за ці
  значення — більше значення відсунуло б межу за число спеки.
- `channel.max_length` — `CENTRIFUGO_CHANNEL_MAX` (255), `health.enabled` —
  `true` (від нього залежить перевірка готовності стенду), `log.level` — `"info"`;
  білий список приймає лише ці значення.
- `http_api` вимкнено: публікація йде лише з outbox. Оператор, якому
  потрібен API, вмикає його лише у внутрішній мережі з ключем.
- **Розмір історії.** `history_size` 100 на канал змін покриває типовий
  сплеск команди в межах `history_ttl`; пропуск понад
  `recovery_max_publication_limit` чи понад історію дає `recovered: false`
  і перечитування — це коректно (звіт спайку realtime, вимога 4). Поріг
  злиття обмежено зверху історією: типовий поріг + 1 (`invalidate`) ≤
  `history_size` простору `simetra`; числа й бенчмарк — П4-B §8.2 «Сплеск».
- Рушій — пам'ять (один інстанс). Рестарт — нова епоха, клієнти
  перечитують. Redis-рушій для кількох інстансів — поза першим випуском.

### 6.2 Токени

| Токен | Claims | TTL | Хто видає |
| --- | --- | --- | --- |
| з'єднання | `sub` = id користувача з `authorizeChannels` (`current_user_id()`), не сирий `claims.sub`; `aud`, `iss`, `exp` | 15 хв | endpoint host-а після `verifySession`; без сесії, для аноніма й коли `current_user_id()` = `NULL` (недійсний користувач) — 401 |
| каналу | `sub`, `channel`, `aud`, `iss`, `exp` | 5 хв | endpoint host-а: `runtime.authorizeChannels` (П4-B) повертає дозволені канали, порт підписує токен на кожен |

- Межа відкликання підписки — TTL токена каналу + `client.expired_sub_close_delay`
  (25 с) + `client.presence_update_interval` (5 с) = 5 хв 30 с: Centrifugo
  перевіряє строк підписки лише на такті присутності клієнта. Обидва ключі
  генератор пише явно (§6.1), не покладаючись на типові значення образу.
  З'єднання закривається власним таймером строку: TTL токена з'єднання +
  `client.expired_close_delay` (25 с; ключ пишеться явно, §6.1).
- Клієнт оновлює обидва токени колбеком `getToken` SDK до `exp`; відмова
  авторизації каналу — `auth` порту каналу без автоповтору (П4-B).
- Відкликане право перестає тримати підписку щонайпізніше через межу
  відкликання (5 хв 30 с): на оновленні `signal_topic_allowed` поверне `false`. Сигнал прав
  (П4-B) змушує чесного клієнта перепідписатись раніше. Через короткий TTL
  обмеження Supabase «кеш авторизації на час з'єднання» тут не діє.
- Анонім сигналів не отримує (як §8.6 П4-B).
- Сигнал прав користувача змушує клієнт одразу оновити токени каналів, а
  втрачене право закриває підписку на клієнті, не чекаючи TTL (П4-B).

**Серверного примусового відписування немає.** Рішення: на відкликання
права сервер не кличе `unsubscribe` чи `disconnect` Centrifugo. Причини:

1. Клієнт, що не реагує на сигнал прав, тримає підписку щонайдовше до межі
   відкликання (5 хв 30 с). За цей час він бачить лише id і версії рядків, без
   даних; перечитування під RLS їх відсіює.
2. Той самий клас залишку П4-B уже приймає назавжди для обсягів `own` і
   вимірних прав (Р-4, §8.6 П4-B). Страховка закривала б 5 хвилин залишку,
   який в інших випадках прийнято без строку.
3. Відписування в момент відкликання потребувало б другого шляху з бази до
   Centrifugo. База не відрізняє дешево втрату права від здобуття, тож
   відписування на кожну зміну прав рвало б з'єднання й давало повне
   перечитування без потреби.

Якщо страховка знадобиться, шлях уже є: той самий outbox приймає метод
`disconnect` сервера Centrifugo (`{ user }`, `user` = `sub` токена
з'єднання = id користувача), і його пише та сама транзакція, що й сигнал
прав користувача. Тоді `CHECK (method = 'publish')` розширюється рівно до
`disconnect`. Це окреме рішення, не перший випуск.

### 6.3 Підпис і ротація

- Алгоритм — EdDSA (Ed25519, `kty: OKP`); ключ — WebCrypto, без залежності.
  Кожен токен має `kid`.
- `aud` — `centrifugo:<project.name>` (окремого id застосунку немає), `iss` — origin host-а; Centrifugo
  перевіряє обидва (`client.token.audience`, `client.token.issuer`), тож
  токен іншого застосунку чи середовища не приймається.
- Host публікує JWKS на шляху `SIGNALS_JWKS_PATH` (`/simetra/signals/jwks`); Centrifugo v6 кешує ключі
  5 хв і на невідомому `kid` перечитує JWKS не частіше ніж раз на 5 с
  (`internal/jwks/manager.go`, `_defaultTTL`, `_defaultRefetchInterval`); ключ,
  прибраний з JWKS, перестає прийматися не пізніше ніж за 5 хв. Centrifugo бере JWKS лише за внутрішньою адресою host-а або через
  TLS: підміна відповіді JWKS дала б токен на будь-який канал.
- **Ротація:** (1) новий ключ додається в JWKS; (2) підпис новим ключем
  починається не раніше ніж через 1 год 5 хв (свідомо консервативний запас над кешем JWKS у 5 хв, а не величина, виведена з кешу); (3) старий ключ лишається в
  JWKS ще 20 хв після останнього підпису (найдовший TTL плюс запас), потім
  зникає. Правило не залежить від того, чи перечитує Centrifugo JWKS на
  невідомому `kid`. Підписує найновіший невідставлений ключ з `addedAt ≤ now
  − 65 хв`; найстаріший невідставлений ключ підписує замість нього лише на
  першому запуску (жоден ключ не має `retiredAt`), а після будь-якої
  відставки без такого зрілого ключа підпис відмовляє з
  `signals.no-mature-key`.
- Компрометація ключа: ключ прибирають з JWKS одразу й перезапускають
  Centrifugo (скидає кеш). Клієнти перепідключаються з новими токенами,
  нова епоха дає перечитування.
- Приватні ключі — секрет host-а (змінні середовища, формат JWK); JWKS
  містить лише публічні. Dev- і e2e-ключ (`pnpm demo`, прогін e2e) генерується на кожен запуск з новим `kid`; закомічених приватних ключів немає.

## 7. Порт сервера сигналів

```text
SignalTokens = {
  connectionToken(grant: ChannelGrant): Promise<{ token, expiresAt }>,
  channelTokens(grant: ChannelGrant): Promise<{ channel, token, expiresAt }[]>,
  jwks(): JsonWebKeySet
}
```

- Порт і адаптер Centrifugo — у T3, підшлях `simetra/server/signals`:
  WebCrypto, без драйвера й без SDK, тож шлях запиту лишається переносним
  (ПП7). Адаптер будує claims за §6.2 і підписує ключами з опцій.
- Endpoint-и токенів і JWKS — у шаблоні host-а (П4-D) над портом і
  `runtime.authorizeChannels` (П4-B).
- Публікації з сервера, присутності й примусового від'єднання порт не має.
  Їх додасть окреме рішення разом зі споживачем, якому вони потрібні.
- Клієнтську реалізацію порту каналу над SDK `centrifuge` задає П4-B; ця
  спека вимагає лише, щоб вона була одна для обох профілів і брала токени
  з endpoint-ів §6.2.

**Тест:** unit — claims і `kid`, перевірка підпису публічним ключем з JWKS,
`exp`; стенд — Centrifugo приймає токен з JWKS host-а, відхиляє чужий
канал, прострочений токен і токен невідомого `kid`; ротація за правилом
§6.3 без розриву підписок.

## 8. Файли: Garage і порт сховища

### 8.1 Межа рядка й байтів

- **Файл — рядок об'єкта з властивістю `storage`.** Властивість оголошує
  об'єкт довідника з UUID-ключем. Форма в T0 — Zod-схема з тестами разом із
  блоком ПГ-5: `storage: { maxBytes: <ціле, байти>, mediaTypes: <перелік
  дозволених типів> }`; інших полів у першому випуску немає. Платформа виводить колонки файлу — ім'я
  (`file_name`, зміст), розмір (`file_size`) і тип вмісту
  (`file_content_type`) — як умовні стандартні реквізити довідника за
  `catalog.storage` з реєстру видів (`packages/simetra/src/model/kinds/`).
  Розмір і тип — платформо-записувані, поза змістом, незмінні.
- **Сумісність `storage`.** Лише `Catalog` без `role`, `membership`,
  `rightsContainer`, `containerBinding` (попередня перевірка §8.2 не
  враховує гранти за контейнером), `predefinedItems`,
  `hierarchyType: "FoldersAndItems"` і не корінь виду скоупу (вставку кореня судить `rootCreatePredicates`, а не
  попередня перевірка §8.2) — інакше `storage.incompatible`. `mediaTypes` —
  непорожній перелік унікальних `type/subtype` малими літерами без
  параметрів (`storage.media-type`); `maxBytes` — від 1 до
  `STORAGE_MAX_BYTES` (T0, 100 MiB). `storage`, доданий об'єкту з живою
  таблицею, — `plan.storage-added`; прибраний — `plan.storage-removed`.
- **Ключа в рядку немає:** ключ об'єкта сховища виводиться з id об'єкта
  каталогу й id рядка (§8.2). Тож жоден записувач рядка не може вказати на
  чужі байти.
- **Колонки файлу пише лише платформа.** `simetra_command` не має гранту на
  розмір і тип вмісту: їх ставить лише тригер вкладення (`BEFORE INSERT`,
  definer), який забирає запис `simetra.storage_pending`, написаний
  функцією `simetra.file_attach(p_object, p_id, p_size, p_type)` (definer,
  `EXECUTE` лише `simetra_files`). Її кличе лише серверний шлях
  завантаження через T3 (`runtime.attachFile`, §8.4). Клієнтська команда
  `create` чи `update` цих колонок не має; хуки сирого SQL не бачать
  (спека П4 Рт6). Ім'я файлу — звичайний реквізит змісту. Колонки розміру
  й типу незмінні: `BEFORE UPDATE OF` відмовляє.
- **Прийнята таблиця вкладень споживача** у першому випуску за портом не
  обслуговується: вона лишається на Storage-API в профілі `supabase` (ПП4)
  і переходить на порт промоцією у вид з властивістю `storage`. Причина:
  колонки прийнятої таблиці пише код споживача, тож платформа не може
  гарантувати, що розмір і посилання на байти чесні.
- Виклик `simetra.file_attach`, `simetra.storage_rows_exist`,
  `simetra.storage_row_page` і `simetra.storage_headroom` у SQL застосунку
  (модулі, названі запити, definer-функції) — помилка компілятора
  `sql.platform-function-call`: функції сховища не входять у
  `PLATFORM_READ_FUNCTIONS`. `EXECUTE` на `file_attach`, `storage_rows_exist`
  і `storage_row_page` має лише `simetra_files`, тож з SQL модуля
  (`simetra_command`) виклик відмовляє й у базі; `SET ROLE` і
  `set_config('role', …)` — `sql.command-context-write`. Таблиці
  `simetra.storage_*` — платформні таблиці знімка: правило 1 закриває їх
  для запису з SQL застосунку.
- **Прийняте відхилення в `supabase` (S3).** Байти там лежать у приватному
  бакеті Supabase Storage за S3-протоколом (`fromS3Client`); S3-ключ
  Supabase діє на весь проєкт, тож «ключ лише цього бакета» (§8.2) там не
  виконується. Запобіжники: ключ лише в серверному середовищі host-а, бакет
  і ключ об'єкта задає лише сервер. SQL-частина (рядок, облік, функції)
  однакова в обох профілях; прийняті бази лишаються на Storage-API (ПП4).
- Доступ до рядка — RLS рядка, як до будь-якого об'єкта (§6.8 платформної
  спеки). Доступ до байтів — лише серверні endpoint-и після читання рядка
  під роллю запиту.

### 8.2 Ключ, бакет, потоки

- **Бакет на застосунок;** у `postgres` ключ доступу Garage дає читання й
  запис лише цього бакета; ключ знає лише host (відхилення `supabase` —
  §8.1). Публічного доступу, вебсайту бакета й
  підписаних посилань немає (ПП4).
- **Ключ об'єкта** — `o/<UUID об'єкта каталогу>/<id рядка>`; id рядка —
  UUID, який генерує сервер. Ключ виводиться, а не зберігається, тож
  клієнт не може адресувати чужий об'єкт. Garage ігнорує
  `If-None-Match: *` (перевірено за джерелом v2.5.0: `handle_put` і
  `save_stream` у `src/api/s3/put.rs` умов не читають, `PreconditionFailed`
  є лише для `GET` і `x-amz-copy-source-if-*`), тож від перезапису захищає
  лише унікальність id; умовного запису маркера в `postgres` немає.
- **Завантаження:**
  1. endpoint перевіряє походження запиту (`RequestOrigin`, спека П4
     Рт19, fail-closed) і сесію; анонім і `current_user_id()` = `NULL` — 401;
  2. попередня перевірка в транзакції `READ ONLY` під роллю запиту: право
     `create` на об'єкт у цільовому скоупі й запас обсягу через
     `simetra.storage_headroom(p_object uuid, p_scope uuid) RETURNS
     boolean` (definer, `EXECUTE` ролі запиту користувача). `false`, коли
     жоден безрядковий грант `create` не покриває `p_scope`, `p_scope` поза
     множиною скоупів користувача, об'єкт без `storage` або файл розміру
     `maxBytes` не вміститься. Умову прав беруть будівники політик
     (`rowFreeGrants(rights, "create", main)`: АБО над `any`/`own`/`dim`, для
     нескоупленого — `has_right`; межа — `tenantBoundary` / `scopeSetCall`):
     другої копії правила немає. Поріг сталий, тож двійковим пошуком обсяг
     скоупу не дізнатись, а одне булеве не розкриває, яка умова відмовила.
     Перевірка необхідна, не достатня: умови значень рядка (носій
     власності, вимір, контейнер) судить `INSERT` кроку 4. Роль запиту
     грантів на таблиці обліку не має. Відмова — без жодного байта в
     бакеті;
  3. генерує id і пише байти в `o/<об'єкт>/<id>` з межею `maxBytes` об'єкта,
     рахуючи розмір сам (розмір для `file_attach` — лише з `put`);
  4. `runtime.attachFile` — одна транзакція команди: `SET LOCAL ROLE
     simetra_files` → `simetra.file_attach(p_object, p_id, p_size, p_type)`
     → `SET LOCAL ROLE simetra_command` → фаза `create` рядка з реквізитами
     змісту. `file_attach` перевіряє тип і розмір проти `storage`
     (`storage.attach-invalid`) і пише запис `simetra.storage_pending` з
     унікальним ключем (`pg_current_xact_id()`, об'єкт, id): повтор для
     того самого id відмовляє. Тригер вкладення `BEFORE INSERT` забирає
     запис (`DELETE … RETURNING`) і ставить колонки; без запису —
     `storage.attach-missing`, тож інший шлях вставки (клієнтська `create`,
     `ctx.run`, копіювання) відмовляє. Після `create` `attachFile` під
     `simetra_files` перевіряє, що записів поточної транзакції не
     лишилось; чужі записи прибирає звірка. Облік обсягу з остаточною
     перевіркою межі — тригер §8.3. `UPDATE` після `create` не
     використовується: він піднімав би версію й запускав тригери прав,
     змісту й обліку;
  5. відмова кроку 4 після відомого відкату — endpoint видаляє об'єкт; при
     невідомому результаті `COMMIT` (`commitUnknown`) байти лишаються; що
     лишилось після збою процесу — прибирає звірка.

  Кількість одночасних завантажень на користувача, бюджет буфера й не більше
  10 хв між `put` і `attachFile` обмежує host (опції шаблону, ПГ-5 Б):
  межа обсягу судить лише закомічені рядки. Заміна файлу — лише
  новий рядок з новим id і позначка старого (`markDeletion`); зміни байтів чи розміру на
  місці немає: колонки розміру й типу незмінні (`BEFORE UPDATE OF` відмовляє),
  тож облік на `UPDATE` не потрібен.
- **Читання:** endpoint читає рядок під роллю запиту (`runtime.read`) → немає
  рядка — 404 (той самий для «немає» й «не можна») → потік з
  `Content-Disposition: attachment; filename*=UTF-8''<ім'я>` (ім'я без
  керівних символів і розділювачів шляху, закодоване за RFC 5987),
  `Content-Type` з переліку дозволених типів об'єкта, інакше
  `application/octet-stream`, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: sandbox`, `Cache-Control: private, no-store`.
- **Видалення:** endpoint перевіряє походження, як завантаження; команда
  `markDeletion` позначає рядок, і файл лишається разом з ним (довідник зі
  `storage` не має ядра `delete`). Байти не видаляє ні рантайм, ні endpoint:
  їх прибирає лише звірка, коли рядка фізично немає (каскад власника чи
  скоупу, майбутнє очищення позначених), через 24 год.
- **Звірка** — фонове завдання host-а (`runtime.reconcileFiles(store, { log })`;
  єдине місце, де байти видаляються фізично):
  - перш за все `store.checkInstance(<відбиток із бази>)`: чужий бакет — відмова
    без жодного видалення;
  - перелічує лише префікс `o/<UUID об'єкта>/` для об'єктів каталогу з
    властивістю `storage`; префікси невідомих об'єктів (`store.listPrefixes()`)
    не видаляються, а журналюються;
  - наявність рядків перевіряє definer-функція власника
    `simetra.storage_rows_exist(p_object uuid, p_ids uuid[])` (`EXECUTE`
    лише `simetra_files`, кличе лише T3 `runtime.reconcileFiles`), бо під
    RLS рядки інших тенантів невидимі й їхні байти стали б «сиротами».
    Функція відмовляє для об'єкта без властивості `storage` і для понад
    1000 id за виклик;
  - «зараз» бере з бази (`now()`), а не з годинника host-а;
  - видаляє об'єкти без рядка, старші за 24 год; id перевіряються сторінками
    по 1000, кожна сирота — ще раз безпосередньо перед видаленням; рядок
    міг зникнути фізично (каскад власника чи скоупу), тоді байти прибирає
    лише ця звірка;
  - запобіжник: якщо за прогін до видалення припадає понад 5 %
    переліченого **і** понад 20 об'єктів, звірка нічого не видаляє й
    журналює відмову (помилковий DSN чи бакет). Нижня межа в 20 об'єктів
    дає прибрати поодинокі сироти в малому бакеті;
  - рядок без об'єкта — дефект, звірка його журналює: рядки без байтів
    перелічує `simetra.storage_row_page(p_object uuid, p_after uuid)
    RETURNS SETOF uuid` (definer, `EXECUTE` лише `simetra_files`, до 1000
    id); рядок, що з'явився під час переліку, не дефект;
  - **прив'язка бази й бакета.** `simetra.storage_instance` — безумовна
    платформна таблиця стану з одним рядком випадкового uuid (рядок створює рантайм
    при старті, коли в каталозі є об'єкти зі `storage`: коротка транзакція на
    запис під `simetra_files`, `simetra.storage_instance_ensure()` з `ON
    CONFLICT DO NOTHING`, безпечна для паралельного старту кількох процесів;
    стан застосування лишається чистим DDL), що переживає
    повторне застосування й видалення всіх об'єктів зі `storage`. Маркер
    `simetra-instance` у бакеті несе **відбиток** `uuid:sysid:oid:timeline`:
    uuid таблиці, `system_identifier` кластера (`pg_control_system()`), oid бази
    і timeline — перші 8 hex-знаків імені поточного WAL-файла
    (`pg_walfile_name(pg_current_wal_lsn())`); рахує його definer-функція
    `simetra.storage_instance_id()` (`EXECUTE` лише `simetra_files`; лише
    читає, тож працює в `READ ONLY` транзакції; `pg_control_system()`
    виконується для `PUBLIC`, тож власник обох профілів його кличе). Копія бази (dump/restore, `CREATE
    DATABASE … TEMPLATE`, PITR, підвищена репліка) несе той самий uuid, але
    інший `sysid`, oid чи `timeline`. `put` пише маркер лише в **порожній**
    бакет, і лише явною командою оператора `runtime.bindFileStore(store)`:
    `put` маркера не пише, а на непривʼязаному порожньому бакеті відмовляє
    `no-binding`. Порожнечу судить перелік усього бакета без `Prefix`, тож
    будь-який об'єкт без маркера (і поза `o/`) — `foreign-bucket`; після
    запису маркер читається знову; повтор на власному маркері нічого не
    робить, на репліці команда відмовляє (`in-recovery`). **Залишок:** два
    оператори, що одночасно привʼязують один порожній бакет двох баз,
    можуть обоє пройти перевірку, бо ні Garage, ні S3-протокол стека умовного
    запису не мають; захист — експлуатація (§11). Непорожній бакет без маркера
    чи маркер іншої бази —
    `foreign-bucket`,
    той самий uuid з іншою частиною відбитка — `binding-changed` (відмова
    `put` і звірки, нуль видалень; `report.refused` — `instance` чи
    `binding`). Відбиток ніде не кешується: `checkUpload` читає його в тій самій
    `READ ONLY` транзакції (після `storage_headroom`, `SET LOCAL ROLE
    simetra_files`) і повертає в `UploadLimits.instance`, `put` судить саме
    це значення, а звірка й `rebindFileStore` читають його свіжим, тож
    промоція чи відновлення під живим процесом видно з наступного ж виклику. Чужий бакет має ті самі префікси, і запобіжник
    5 % / 20 не зупинив би видалення живих байтів, дописаних після копії.
    Після законного відновлення оператор перев'язує маркер командою
    `runtime.rebindFileStore(store)`: вона переписує маркер лише з тим самим
    uuid і відмовляє на репліці. **Залишок:** холодна копія каталогу даних,
    запущена як primary без відновлення, має той самий відбиток — захист від неї
    лише в експлуатації (§11). Timeline береться з поточного WAL-файла, а не з
    контрольної точки, тож промоцію видно одразу, без вікна після `pg_promote()`;
    на репліці `pg_walfile_name` кидає помилку — це відмова, а не діра (звірка
    там і так нічого не видаляє);
  - **репліка.** Поки `pg_is_in_recovery()` істинне, звірка не видаляє нічого
    й нічого не пише в базу (`report.refused` = `recovery`). Умову й свіжий
    відбиток бази проти маркера бакета (`instance`, `binding`) перевіряють на
    початку й **перед кожною порцією видалень**: зміна посеред прогону
    зупиняє його без жодного наступного видалення;
  - **записи вкладення.** Після перевірок звірка кличе
    `simetra.storage_pending_sweep()` (definer, `EXECUTE` лише
    `simetra_files`): вона видаляє записи `storage_pending`, чия транзакція
    завершена (`xact` менший за `pg_snapshot_xmin(pg_current_snapshot())`),
    і повертає їх кількість (`report.pendingSwept`);
  - **пам'ять.** Один прогін пам'ятає поіменно не більше за сталий ліміт
    сиріт; решту лише рахує (запобіжник рахує всіх) і лишає наступному прогону.

### 8.3 Облік обсягу

- Тригер `AFTER INSERT OR DELETE` на таблиці рядків файлів у транзакції
  запису веде `simetra.storage_usage (scope_kind,
  scope, bytes)` (upsert). Функція тригера — `SECURITY DEFINER` від
  власника з `SET search_path = ''`: роль команд грантів на таблиці
  `simetra` не має.
- Межу обсягу (`simetra.storage_quota`, за скоупом; без рядка — без межі)
  перевіряє той самий тригер: понад межу — відмова
  `storage.quota-exceeded`, і команда відкочується разом з обліком.
- `storage_quota` у першому випуску пише лише оператор від власника; платформна
  команда адміністрування межі — з першою вимогою застосунку.
- Колонка скоупу рядка незмінна (колонки зміни її не містять, спека П4
  §6.2), тож переносу обсягу між скоупами немає. Нескоуплений об'єкт веде
  облік під нульовими UUID виду й скоупу.
- Upsert рядка обліку серіалізує завантаження одного скоупу; для першого
  випуску прийнято.

### 8.4 Порт

```text
FileStore = {
  put(key, body: ReadableStream, { contentType, maxBytes, instance }): Promise<{ size }>,
  get(key): Promise<{ body: ReadableStream, size, contentType } | null>,
  delete(key): Promise<void>,
  list(prefix, after?): AsyncIterable<{ key, lastModified }>,  — для звірки
  listPrefixes(): AsyncIterable<string>,                        — префікси `o/<uuid>/` бакета
  checkInstance(instance): Promise<void>   — відмовляє для чужого бакета (інший маркер чи файли без маркера)
}
```

Відмови сховища — закритий перелік T0 `STORAGE_ERRORS` за зразком
`COMMAND_CORE_ERRORS`: `attach-missing`, `attach-invalid`, `quota-exceeded`;
`mapDatabaseError` дає `command.rejected` з `reason` `storage.<причина>`
(спека П4 §6.10).

- Порт — T3; адаптер `fromS3Client(client, bucket)` читає клієнт S3
  структурно (`putObject`, `getObject`, `deleteObject`, `listObjectsV2`), без
  імпорту SDK (як `fromPgPool`, спека П4 Рт1). `put` сам рахує байти,
  обриває потік понад `maxBytes` і буферизує тіло для `ContentLength`; стеля
  T0 `STORAGE_MAX_BYTES` — 100 MiB.
- T3 дає `runtime.checkUpload(session, { object, scope })` (крок 2:
  `{ maxBytes, mediaTypes, instance }` чи `null`), `runtime.attachFile(session, {
  object, scope, id, name, fields, size, contentType })` (крок 4; ім'я
  мапиться в стильований `file_name` за `naming.attributeCase`; помилка з
  ознакою `commitUnknown`, коли `terminalOf` дав `command.unavailable` після
  надісланого `COMMIT`), `runtime.reconcileFiles(store, { log })` (звірка) і
  `runtime.bindFileStore(store)` (оператор: перша прив'язка порожнього бакета) і
  `runtime.rebindFileStore(store)` (оператор після відновлення); відбиток
  прив'язки бази для `put` віддає `checkUpload` (`UploadLimits.instance`), кешу немає; опції `files` у
  `createCommandRuntime` немає; усі — серверні, без дверей клієнта, у маршруту SQL немає.
- У профілі `supabase` прийняті бази лишаються на Storage-API з політиками
  на `storage.objects` (ПП4); нові об'єкти з властивістю `storage` в обох
  профілях ідуть через цей порт.
- Перенесення байтів зі Storage у Garage — частина переїзду споживача (спека
  профілів §4), не платформи.

**Тести:** unit — ключ з id об'єкта й рядка, межа розміру на потоці,
`Content-Disposition` з CR/LF чи `/` в імені, тип поза переліком —
`application/octet-stream`; DB — облік обсягу на вставці й
видаленні, відмова понад межу з відкатом, розмір і тип `simetra_command`
напряму не пише, `storage_rows_exist` бачить рядок чужого тенанта;
стенд з Garage — повний цикл, чужий рядок дає 404 без звернення до бакета,
анонім і користувач без права `create` не пишуть жодного байта, звірка
прибирає сироту й не чіпає байтів чужого тенанта, запобіжник 5 % зупиняє
звірку на порожній базі.

## 9. Перехідного PostgREST немає

- Профіль `postgres` не має PostgREST. Типове й єдине джерело читання —
  Server Function під RLS (ПП2, Р30).
- Причина: PostgREST ставить роль і claims лише з JWT, підписаного секретом
  бази. Для `postgres` це другий шлях автентифікації поруч із сесією Better
  Auth і другий секрет, а виграшу немає: процес host-а живе поруч із базою.
- Адаптер PostgREST лишається кодом T4 для профілю `supabase` (платформна
  спека §8.2). Рядок ПП2 «PostgREST лишається адаптером, доступним і в
  `postgres` як перехідний» знімається поправкою (§13).

## 10. Стек розробки й CI

### 10.1 Склад

| Сервіс | Образ | Порт на хості | Профіль |
| --- | --- | --- | --- |
| Postgres 17 | образ репо: `postgres:17` + pgTAP + `plpgsql_check` з PGDG, точний тег і digest; пакети розширень з точними версіями, а `db:pg:start` після старту звіряє `server_version` з версією з тегу образу й відмовляє (`STACK_SERVER_VERSION`) при розбіжності; стартує з `-c simetra.stack_index=<N>` | `54422 + 10·(N−1)` | `postgres` |
| Garage | `dxflrs/garage`, точний тег; конфіг — inline `configs:` у `compose.yaml`, без bind-монтувань | `3900 + 10·(N−1)` (S3), `3903 + 10·(N−1)` (admin) | `postgres` |
| Supabase | Supabase CLI (пін у `package.json`) | 54322, 54329 | `supabase` |

- **Стеки Centrifugo не мають.** Споживач outbox дивиться на базу застосунку
  (роль `simetra_signals`), а база `pnpm demo` чи прогону існує не завжди:
  Centrifugo зі спільного стека падав би на старті без неї. Тому `pnpm demo`,
  e2e шаблону й стенд доставки сигналів (§10.4) кожен піднімає власний
  контейнер з мітками власника, з образу, пін якого — один рядок
  `docker/centrifugo-image.txt` (тег і digest): його читають і помічник стенду
  DB-тестів, і помічник demo та e2e, а unit-тест файлів стека тримає пін
  digest-ом і стежить, щоб жоден інший файл у `docker/` не називав образ
  Centrifugo. Стенд іде в мережі хоста з HTTP на `127.0.0.1` і вільному
  порту: host `pnpm demo` слухає лише `127.0.0.1`, а `host-gateway` на Linux
  його не бачить; host на `0.0.0.0` не прив'язують. Конфіг стенду — вихід
  генератора (`centrifugoConfig`, інструмент `signals-config`) з його
  адресами. DSN `simetra_signals` йде лише в середовище контейнера стенду
  (пароль з `login-secrets.env`), не в конфіг і не в argv.
- Порти стека публікуються лише на `127.0.0.1`: Docker інакше відкриває їх
  на всіх інтерфейсах в обхід брандмауера, а стек має суперкористувача з
  відомим паролем і admin Garage.
- **Стек за індексом.** Стек `postgres` має індекс `N` (1 ≤ N ≤ 9; *стек N*,
  GLOSSARY), і на машині може стояти кілька стеків поруч. Ідентичність стека
  `N` виводить один модуль індексу в `scripts/` (чистий ESM без залежностей):
  проєкт compose `simetra-pg` для 1 і `simetra-pg-N` інакше, порти за формулами
  таблиці вище, ключ стека `postgres` для 1 і `postgres-N` інакше. Стек 1 —
  нинішні імена й порти. Індекс бере змінна `SIMETRA_STACK`; недійсне значення
  — помилка з назвою змінної, не тихий 1. Ніхто інший (скрипти, тести, demo) не
  тримає власних портів, імен проєкту чи шляхів замка. `compose.yaml` бере
  порти й індекс з інтерполяції зі значеннями стека 1 за типовими, а
  `scripts/db-stack.mjs` передає їх у середовищі кожного виклику compose разом
  з `-p`; голий `docker compose -f …` без змінних дає стек 1. Профіль
  `supabase` індексу не має: `SIMETRA_STACK` ≠ 1 чи `SIMETRA_STACK_POOL` для
  нього — відмова з посиланням на ADR-0117.
- Compose-проєкт стека (`simetra-pg` для стека 1) у каталозі `docker/postgres-stack/` репо:
  Dockerfile образу Postgres, `compose.yaml`, `dev-environment.sql`, `dev-secrets.env` (ключ Garage) і `login-secrets.env`
  (паролі ролей входу; compose цей файл не читає, тож зміна паролів не
  перестворює контейнерів). Ініціалізацію
  Garage (layout, бакет `simetra-dev`, ключ) робить `scripts/db-stack.mjs`,
  а не скрипт у `docker/`. Жоден виклик Docker не пише в `docker/postgres-stack/`
  під час прогону. Версії — у файлах стека, не в `AGENTS.md`.
- Better Auth не має сервісу: він живе в host-і. Для тестів його таблиці
  створює справжня міграція закріпленої версії (§4.4) у кожній тегованій
  тестовій базі, якій потрібна ідентичність, від тегованої ролі
  `simetra_auth`. Таблиці Better Auth бази стека `simetra` створює
  `pnpm db:pg:start` (§10.2). У `simetra_template` таблиць Better Auth немає: шаблон
  несе лише `plpgsql_check`, а заглушку `better_auth."user"` тінь отримує з
  фактів цілі (§4.2).
- Стек `supabase` Centrifugo теж не має: DB-тести його не вживають (стенд
  сигналів — власний на прогін, §10.4), а зайве завантаження образу в кожному
  рядку CI — нова причина збою старту.
- Сервіс `realtime` у `supabase/config.toml` вимкнено; базовий стан
  `supabase` схеми `realtime` не вимагає.

### 10.2 Команди

| Команда | Дія |
| --- | --- |
| `pnpm db:pg:start` | `docker compose -p <проєкт стека> up -d --wait` (Postgres і Garage; стек — за `SIMETRA_STACK`, без змінної стек 1; пул командам не потрібен), ініціалізація Garage і `simetra.environment = 'development'`; з ПГ-2 далі ролі Simetra й шаблон `simetra_template` кроком `simetra roles` (§3.4, §3.5) з теки `docker/postgres-stack/project/` (`project.meta.json`, `provider: "postgres"`), dev-паролі ролям входу (з `login-secrets.env`), міграція Better Auth у базі `simetra` від `simetra_auth` і повторний `simetra roles`, що дає `simetra_owner` `USAGE` на `better_auth` та `TRIGGER`, `REFERENCES` на `better_auth."user"` (усе під замком стека, повтор нічого не змінює); `start` на запущеному стеку йде як `up -d --wait --no-recreate`, без `--build`, і відмовляє, коли файли `docker/postgres-stack/**` стека відрізняються від гілки (мітка `simetra.stack-files-hash` — `sha256` вмісту цих файлів — на кожному контейнері стека: в образу `postgres` з аргументу збірки, у решти сервісів з `labels` compose; хеш залежить лише від вмісту файлів, а не від шляху checkout: bind-монтувань стек не має (Garage бере конфіг з inline `configs:`), тож стек стартує з будь-якого checkout, а `docker inspect` контейнера Garage не показує в `Mounts` жодного `bind`); зупинка стека — за власником |
| `pnpm db:pg:stop` | `docker compose -p <проєкт стека> down` для стека за `SIMETRA_STACK` (томи лишаються; `--volumes` — лише явно) |
| `pnpm test:db:pg` | набір базового стану `postgres` через Vitest-раннер, тест переривання і DB-тести `simetra` та `@simetrajs/designer` (проєкт `db`) на стеку `postgres`, обраному сторожем з пулу (§10.3) |
| `pnpm demo`, `pnpm demo:drop` | `pnpm demo` — одиночка машини (порт 3000, контейнер `simetra-demo-signals`); стек — з `SIMETRA_STACK` (типово 1), `demo` і `demo:drop` мають той самий індекс, а відмова `demo:drop` про відсутню базу демо називає індекс |
| `pnpm db:start`, `pnpm db:stop`, `pnpm test:db` | стек `supabase`, як зараз; `test:db` — набір базового стану провайдера і проєкт `db-supabase` обох пакетів, тобто лише регресійні набори (§10.5) |

Стек запускається лише цими командами, ніколи глобальним `docker compose`
без `-p` чи сторонньою версією образів. Чергу DB-прогону тримає сторож
(§10.3), а не раннер тестів: `run-tests` рівнів `db` і `e2e` не бере замка
сам, а його тайм-аут покриває найдовше очікування сторожа.

### 10.3 Stack-guard і тег прогону

`packages/simetra/test/db/stack-guard.ts` стає параметризованим профілем
(`SIMETRA_TEST_PROVIDER = postgres | supabase`; типово `postgres`):

- **замок на стек N:** окремий файл замка на стек: `/tmp/simetra-db-stack-postgres.lock`
  для стека 1 і `/tmp/simetra-db-stack-postgres-N.lock` для решти; прогони
  різних стеків не чекають один одного, прогони одного — по черзі;
- **пул і вибір стека:** явний `SIMETRA_STACK=N` — лише стек `N`, прогін чекає
  його замок. Без нього кандидати — `SIMETRA_STACK_POOL` (перелік індексів,
  типово 1…9). Сторож у циклі пробує створити замок (`wx`) кожного кандидата;
  узявши замок, звіряє, що стек живий і звітує свій індекс
  (`current_setting('simetra.stack_index', true)`; порожнє значення
  припустиме лише для N = 1, стеку до перебудови); не живий — знімає свій
  замок і йде далі. Усі живі зайняті — чекає будь-який з них (опитує всіх
  кандидатів), не стек 1; рядок «stack is busy … waiting…» у stderr
  називає індекс стека. Жоден живий кандидат — помилка, що називає
  кандидатів і `pnpm db:pg:start`. Очікування сторожа обмежене 2700 с.
  Обраний індекс лягає в `process.env.SIMETRA_STACK` до форку воркерів, тож
  адреси, імена контейнерів і мітки в усіх воркерах — одного стека. Будь-яка
  змінна `SIMETRA_TEST_*_URL` вимикає пул: індекс — `SIMETRA_STACK` або 1;
- **звірка індексу:** на `postgres` `assertStack` додатково читає
  `simetra.stack_index` сервера кожної адреси й порівнює з індексом замка:
  порожнє значення приймається лише під замком стека 1, будь-яка інша
  розбіжність (порожнє під N ≥ 2 теж) — відмова з назвою обох індексів;
- **адреси:** `connection.ts` бере DSN з даних профілю стека, обраного на
  виклик (не константи, обчисленої при імпорті: адреса до вибору стека —
  прогін на чужому стеку); змінні
  `SIMETRA_TEST_*` їх перевизначають. На `postgres` цільова база тестів —
  `simetra`; набір базового стану йде в базі `postgres` (кластерні факти й
  `simetra.environment` стоять там). Суперкористувач стека (`postgres`, порт
  стека) створює ролі на старті стека й тегованих прогонів, а тести плану й
  застосування працюють з роллю `simetra_owner` (`NOSUPERUSER BYPASSRLS
  CREATEDB`), як у проді: інакше суперкористувач сховав би гранти
  `better_auth`, замок `dropTrigger` і режим `plpgsql_check`. Так само на
  `supabase` тести йдуть від не-суперкористувача `postgres`. Модель
  з'єднання тримається на чотирьох запобіжниках:
  1. **Роль власника — стартовий параметр кожного з'єднання.** Адреса
     тестів несе `options=-c role=simetra_owner`, тож кожне нове з'єднання,
     зокрема рушія чи pg-delta, стартує з `current_user = simetra_owner`;
     `RESET ROLE` повертає цю стартову роль, а не суперкористувача. Сесійні
     налаштування дописує `withSessionOptions`, і `-c role=` лишається;
     адреса з двома параметрами `options` — помилка (останній перемагає й
     роль губиться). DSN ролі входу будує лише `loginUrl`, що прибирає
     `-c role=`. Прелюдія `roles` іде окремим DSN суперкористувача без
     `options`.
  2. **Явне відновлення.** Об'єкти, яких власник не створить (`CREATE ROLE`,
     `CREATE EXTENSION`), створює `asStackSuperuser`: `SET LOCAL`, зроблений
     у точці збереження, переживає `RELEASE SAVEPOINT`, тож хелпер на обох
     шляхах явно повертає попередні `role` і `search_path`. Інша роль входу в
     межах транзакції — `asSessionLogin` із тим самим відновленням.
  3. **Дрейф ролі ловиться.** Guard на старті відмовляє, коли `current_user`
     адреси тестів — не власник або має `rolsuper`; `withRollback` звіряє
     роль до й після `ROLLBACK`; setup-файл DB-проєкту перевіряє клієнтів і
     пули тесту в `afterEach`, а пули — і в `afterAll`; статичний тест
     тримає форми `SET ROLE`, `SESSION AUTHORIZATION` і `set_config` у
     дозволеному переліку місць.
  4. **Код, що вимагає `session_user = current_user`, — окремий DSN.**
     `testOwnerLoginUrl()` — прямий вхід `simetra_owner` без `options` (на
     `supabase` це `testDatabaseUrl()`, бо власник там і є роль входу).
     Місця: `maintenanceSql` гарда прав, `DATA_GUARD_FACTS_SQL` у
     `@simetrajs/designer`, `MEMBER` у `server/runtime.ts`
     (`pg_has_role(session_user, …)`: суперкористувач — член усього, тож
     відмова не настала б). Теговані цілі й копії designer-а ідуть на
     `withDatabaseName(testOwnerLoginUrl(), <база>)`, а засів під режимом
     обслуговування в транзакції адреси тестів — через `asSessionLogin` із
     власником.
- **знімок стека:** до бази, ролей, схем і розширень додаються контейнери з
  двома мітками, `simetra-run=<тег>` і `simetra-stack=<ключ стека>`
  (`postgres` для стека 1, `postgres-N` інакше; `supabase` для `supabase`), і
  бакети Garage з префіксом тегу; різниця після прогону — збій, як зараз.
  Контейнер з міткою іншого стека не є витоком цього. Знімок, звіт залишків,
  прибиральник і SQL ручного прибирання йдуть за ключем стека; бекенди й
  бакети — у Postgres і Garage свого стека. Кожна надрукована команда й
  підказка прибирання для N ≠ 1 несе `SIMETRA_STACK=<N>` і ключ стека; вивід
  стека 1 без змін. Знімок не містить ACL, тож на
  `postgres` guard додатково знімає відбиток схеми `better_auth` бази
  `simetra` (відношення, колонки й типи, власники й ACL, тригери,
  `pg_default_acl`, налаштування ролі `simetra_auth`): відмінність після
  прогону — збій. На старті guard звіряє колонки `better_auth."user"` з
  `PROVIDER_EVENT_SOURCES.postgres` і стан після `db:pg:start` (власник
  `simetra_auth`, лише очікувані гранти); розбіжність — відмова з порадою.
  Міграцію й гранти на таблицю ідентичності (повторний `simetra roles`) дає `db:pg:start`, не `globalSetup`;
- **прибирання на сигналах:** ті самі SIGINT, SIGTERM, SIGHUP; додатково
  `docker rm -f` контейнерів свого тегу; порожній бакет свого
  тегу видаляється, непорожній лишається й потрапляє у звіт (Garage видаляє
  лише порожній бакет; байти тестів прибиральник не видаляє, а тести
  прибирають свої об'єкти самі через API). Прибиральник адресує рівно
  `runBucketName(<свій тег>)`, без відбору за префіксом.
  Garage: `createRunBucket` і admin `AllowBucketKey`; Supabase: `run-<тег>`
  через S3 `CreateBucket`, знімок guard-а читає `storage.buckets`, значення
  S3 беруться з одного `supabase status -o env` у `globalSetup` і йдуть у
  тести через `provide`/`inject`;
- **тег прогону:** бази, ролі й тіні — як зараз (`connection.ts`);
  контейнер Centrifugo стенду DB-тестів — обидві мітки, друга за ключем стека
  (аргументи `docker run` дає помічник `runContainerLabels` у `packages/simetra/test/db/external.ts`) і
  ім'я з тегом; бакет — `run-<тег>`.

### 10.4 Стенд сигналів

Тести транспорту (§5.3, §7) піднімають власний контейнер Centrifugo на
прогін: споживач дивиться на теговану базу тесту, а не на базу стека.
Помічник стенду переноситься з гілки `spike/t4-realtime`
(`packages/simetra/test/realtime/stand.ts` там) у тест-інфру з тегом
прогону й прибиранням stack-guard. Стенд — частина DB-проєкту, не окремий
конфіг. Образ — з `docker/centrifugo-image.txt` (§10.1). Centrifugo стенду —
з `--network host`, HTTP на `127.0.0.1` і вільному порту; JWKS віддає тестовий
сервер на `127.0.0.1`.

### 10.5 pgTAP і розподіл тестів

- pgTAP-набори йдуть через тонкий Vitest-раннер в обох профілях (ПП6):
  тегована база, транзакція з `ROLLBACK`, `SET ROLE`, claims; раннер
  збирає вивід TAP і падає на `not ok` чи на розбіжності плану.
  Транзакцію набору відкриває й відкочує раннер: файл набору не має
  операторів керування транзакцією (`begin`, `commit`, `rollback`,
  `savepoint` тощо) і `alter system` — раннер такий набір відхиляє. Набір
  базового стану `postgres` іде в базі `postgres` від суперкористувача
  стека; теговані бази, `SET ROLE` і claims раннер дістає з ПГ-2, з першими
  наборами, яким вони потрібні.
- `supabase test db` лишається лише для набору базового стану провайдера
  `supabase/tests/provider-base-state.test.sql`. Аналог для `postgres` —
  набір базового стану стека `postgres` через раннер: версія 17, доступні
  розширення `pgtap` і `plpgsql_check`, налаштування стека
  `simetra.environment`, відсутність схем Supabase (`auth`, `storage`,
  `realtime`). Ролі §3.1 і їхні атрибути та схему `better_auth` набір
  дістає разом із `simetra roles` (ПГ-2) і грантами ідентичності (ПГ-3).
- **Розподіл DB-тестів:**
  - тести, прив'язані до стека `postgres`, — `*.postgres.db.test.ts`; їх бере
    проєкт `db` обох пакетів за тією самою маскою;
  - проєкт `db` — на стеку `postgres`; роль запиту й таблицю ідентичності
    тести беруть з даних профілю (помічник `test/db`), а не з імен Supabase;
  - проєкт `db-supabase` (`*.supabase.db.test.ts`) — на стеку `supabase`:
    прийом бази Supabase, пресет гейта `supabase` (поверхні `auth`,
    `storage`), провізія з `auth.users`, пулер Supavisor, ролі провайдера,
    публікація `supabase_realtime` і схеми провайдера в кейсах корпусу рушія
    (решта корпусу конвертується на дані профілю);
  - тест, що вживає ролі чи схеми Supabase поза цим переліком, переводиться
    на дані профілю, а не перейменовується;
  - профіль `supabase` заморожено (ADR-0117): нових тестів у `db-supabase`
    не додають, блоки його не запускають і не вимагають зеленим.

### 10.6 CI

| Job | Стек | Що | Шарди |
| --- | --- | --- | --- |
| `checks` | — | без змін | 1 |
| `db` | `postgres` | базовий стан `postgres`, DB `simetra`, DB designer | за наявною схемою шардів `.github/workflows/ci.yml` |
| `db-supabase` | `supabase` | `supabase test db`, `db-supabase` обох пакетів; лише ручний запуск (`workflow_dispatch`), не на PR і не на push у `main` (ADR-0117) | `provider + simetra`, `designer 1/2`, `designer 2/2` |
| `packaging` | — | без змін | 1 |

- Стек `postgres` у CI стартує тим самим `pnpm db:pg:start`; образ Postgres
  збирається з кешем шарів (або тягнеться з реєстру за digest).
- Повторні спроби старту — за тим самим правилом, що й для стека Supabase
  у `.github/workflows/ci.yml`.

### 10.7 Текст для `AGENTS.md` (затверджує власник)

Текст описує стан після ПГ-2.

У розділі «Commands and gates» блок команд замінити так:

```bash
pnpm db:pg:start                          # local postgres-profile stack: Postgres 17, Garage (needs Docker)
pnpm test:db:pg                           # base-state pgTAP and DB tests of simetra and @simetrajs/designer on the postgres stack (the default DB suite)
pnpm db:pg:stop

pnpm db:start                             # local Supabase stack (needs Docker) — supabase-profile regression only
pnpm test:db                              # provider base-state pgTAP + *.supabase.db.test.ts against the Supabase stack
pnpm db:stop
```

Пункти під блоком:

- «The local stack is started only through `pnpm db:*` (pinned CLI
  version)» → «Each local stack is started only through its `pnpm db:*`
  commands (pinned images and CLI), never through a global `supabase` or
  `docker compose` without the project name.»
- «The local stack is one per machine and shared…» → «Each local stack
  (`postgres`, `supabase`) is one per profile per machine and shared by
  every session and agent on it.» У реченні про `globalSetup` дужки з
  `stack-guard.ts` → «(`stack-guard.<provider>.ts` of the DB project, over
  the guard module `packages/simetra/test/db/stack-guard.ts`)». Після нього:
  «The guard is per stack: runs on different stacks do not wait for each
  other.»
- Абзац про run tag доповнити: «Signal stands and buckets carry the run tag
  too: a run container gets the `simetra-run=<tag>` and
  `simetra-stack=<provider>` labels (`runContainerLabels` in
  `packages/simetra/test/db/external.ts`), a Garage bucket the `run-<tag>`
  name; the guard removes its own containers and its empty buckets on exit
  and on the same signals, and reports a non-empty bucket.» Останнє — до
  ПГ-5 (§10.3).
- «Versions live in `.node-version` and `package.json`, not here.» →
  «Versions live in `.node-version`, `package.json` and the stack files
  (`docker/*/compose.yaml`, `Dockerfile`), not here.»
- Абзац про CI: «a `db` matrix (each shard starts its own stack…)» →
  «a `db` matrix on the postgres stack (base-state pgTAP through the Vitest
  runner with `simetra`, then `@simetrajs/designer` split by `vitest
  --shard`), a `db-supabase` job (provider pgTAP and `*.supabase.db.test.ts`
  on the Supabase stack)».

## 11. Експлуатація

- Метрики транспорту без приватних даних: вік найстаршого рядка outbox,
  число рядків, помилки споживача за кодом, `recovered: false` на клієнті
  (рішення T4 §4, зобов'язання 12). Їх ще немає — #268.
- Журнал Centrifugo не пише `data` публікацій (рівень `info`, без debug у
  проді).
- Резервна копія бази не мусить містити outbox: після відновлення клієнти
  однаково перечитують.
- Першу прив'язку бакета (`runtime.bindFileStore(store)`) виконує один
  оператор за раз і лише на порожньому бакеті; два паралельні виклики для двох
  баз на одному бакеті не захищені (§8.2). Шаблон, `pnpm demo` і стенд тестів
  роблять її при підготовці середовища.
- Після відновлення чи переїзду бази (dump/restore, PITR, промоція репліки,
  HA-перемикання, `pg_upgrade` (новий `system_identifier`), оновлення версії
  через dump/restore, оновлення на керованому провайдері), що працює з
  наявним бакетом, звірка й `put` відмовляють із `binding-changed`, доки
  оператор не викличе `runtime.rebindFileStore(store)` на primary. Копію бази
  не спрямовують на бакет оригіналу; холодну копію каталогу даних, запущену як
  primary без відновлення, платформа від оригіналу не відрізнить (§8.2).
- **Контракт деплою.** Деплой (`apply`) у профілі `postgres` перевидає
  функції моделі після кроків непорожнього плану
  ([спека промоції](2026-10-06-promotion-design.md) §7.2, «Перевидання
  функцій»); `supabase` — поза контрактом (ADR-0117). Після `apply` процес
  працює далі, якщо його каталог сумісний із застосованим (суд сумісності,
  [ADR-0159](../../adr/0159-host-catalog-compatibility-judgement.md)); несумісний процес — #696. Через
  пулер — без іменованих prepared statements (платформна спека §8.4; порт T3
  їх не вживає). SQL-функції PG17 планує на кожен виклик; PG18 додає кеш
  планів — рядок для оновлення при переході на неї. Поза контрактом: ручний
  `ALTER` поза деплоєм, оновлення мажорної версії PG, чужі функції в межі,
  які роль застосування не може перевидати (попередження
  `apply.function-reissue-skipped`).

## 12. Блоки виконання

Порядок задає стовпець «Залежить від».

| Блок | Зміст | Готово, коли | Залежить від | Віха |
| --- | --- | --- | --- | --- |
| **ПГ-1. Стек і тест-інфра** | `docker/` (образ, compose, конфіги, ініціалізація Garage); `pnpm db:pg:*`, `test:db:pg`; stack-guard за профілем (замок, адреси, знімок, контейнери й бакети); Vitest-раннер pgTAP; набір базового стану `postgres` (версія, доступні розширення, налаштування стека, відсутність схем Supabase; ролі й шаблон `simetra_template` — з ПГ-2); проєкт `db-supabase` і перенесення в нього тестів, прив'язаних до Supabase; CI: рядки `supabase-bound` у наявній матриці `db` і job `db-postgres` (§10.6); текст `AGENTS.md` на затвердження | обидва стеки стартують своїми командами; наявний `db` і `db-supabase` зелені на `supabase`; базовий стан `postgres` зелений через Vitest-раннер; прогін, перерваний SIGINT, не лишає ні баз, ні контейнерів, ні бакетів; CI зелений | — | М3. Перший екран |
| **ПГ-2. Провайдер у схемному рушії** (два блоки: ПГ-2a — рушій, ролі, шаблон, тест-інфра; ПГ-2b — переведення наявних DB-тестів, CI, `AGENTS.md`; ролей `simetra_signals` і `simetra_signal_consumer` блок не створює, їх приносить ПГ-4) | `postgres` у `DATABASE_PROVIDERS` і мапах за таблицею §4.2; споживачі `PROVIDER_SCHEMAS.supabase` і `SUPABASE_*` — за `scope.provider`; `renderProviderSeed(provider)`; профіль pg-delta `simetra-postgres`; запис пресету §4.1 (тип `Record<DatabaseProvider, …>` його вимагає); ролі §3 з `LOGIN_ROLE_PARENTS` і власником бази; `plpgsql_check` у цілі й шаблон `simetra_template`; власна провізія тіні й копії з шаблону (§3.5); `service: null`; гейт `plan.owner-not-bypassrls`; таблиця ідентичності в тестах — справжня міграція Better Auth закріпленої версії; переведення проєкту `db` на стек `postgres` і тестів — на дані профілю; теговані бази, `SET ROLE` і claims у Vitest-раннері pgTAP (§10.5); CI-job `db` на стеку `postgres` і окремий job `db-supabase` (рядки `supabase-bound` з ПГ-1) | проєкт `db` зелений на `postgres` від ролі з атрибутами власника, `db-supabase` — на `supabase`; каталожний гейт бачить у чужих схемах лише розширення й тригери провізії; тест ролей §3.1 зелений | ПГ-1 | М3. Перший екран |
| **ПГ-3. Ідентичність** | адресні гранти `better_auth` у `roles` (§4.2), зокрема перенесення тимчасових грантів `USAGE`/`TRIGGER` з `pnpm db:pg:start` у `roles` з тестом на тегованому кластері; `pnpm db:roles`; `plan.identity-table-missing`, `plan.identity-trigger-locked`; `command.privileged-login` замість `runtime.privileged-login`; вибір ролі читання за `anonymousClaim`; адаптер `verifySession` — у шаблоні host-а (П4-D) | DB-тести §4.4 на таблиці справжньої міграції зелені (міграція через `search_path = better_auth`, без `schemaName`, створює таблиці саме там); план від `simetra_owner` ставить тригери провізії на `better_auth."user"`, а крок зняття тригера відмовляє `plan.identity-trigger-locked`; анонімна сесія читає лише `publicRead: anon`; `runCommand` і читання з claims Better Auth дають той самий `current_user_id()`, що й на `supabase` | ПГ-2 | М3. Перший екран |
| **ПГ-4. Outbox, споживач, токени** | ролі `simetra_signals` і `simetra_signal_consumer` в обох профілях (дані T0, `LOGIN_ROLE_PARENTS.signals`, `roles`); таблиця, гранти, політики споживача, `NOTIFY`, `prune`; конфіг Centrifugo з designer; `simetra/server/signals` (порт, EdDSA, JWKS); стенд сигналів у тест-інфрі; разом із B2 П4-B — тіла `signal` і `signal_invalidate`, `signal_topic_allowed`, `signal_payload_allowed` і `authorizeChannels` | `supabase/roles.sql` і `supabase/tests/provider-base-state.test.sql` знають `simetra_signal_consumer` і `simetra_signals`; тести §5.3 і §7 зелені в обох профілях; на стенді доведено фактом: `simetra.signal_outbox` зі схемою в `outbox_table_name`, `partition_notification_dsn`, `use_try_lock`, вхід `simetra_signals` з налаштуванням ролі; сигнал команди доходить, чужий канал, прострочений токен і токен з чужим `aud` відхилено; JWKS з ключем Ed25519 (`OKP`) приймається; ротація без розриву; `realtime` у стеку `supabase` вимкнено | ПГ-3, B1e, B3-4 П4-B (у `main`); частина B — ще #173. Сигнали прав і канали прав у підписці — B6 | М4. Realtime і права на клієнті |
| **ПГ-5. Сховище файлів** | властивість `storage` у T0 з мапінгом; стандартні реквізити виду; облік і межа обсягу; `FileStore`, `fromS3Client`; endpoint-и й звірка в шаблоні host-а; видалення порожнього бакета тегу в прибиральнику stack-guard (§10.3), прибирання своїх об'єктів тестами | тести §8 зелені на стеку `postgres` з Garage | ПГ-3 (ідентичність у тестах), П4-D (host) | М5. Повні екрани довідника й документа |

ПГ-5 не залежить від ПГ-4 і може йти паралельно з ним після ПГ-3.

## 13. Поправки інших документів

| Документ | Місце | Поправка | Рішення |
| --- | --- | --- | --- |
| спека профілів провайдера | ПП2 | прибрати «PostgREST лишається адаптером, доступним і в `postgres` як перехідний» | ПГ12 |
| спека профілів провайдера | ПП3 | транспорт `supabase` — теж outbox і Centrifugo; `realtime.send` і політики на `realtime.messages` не використовуються. Уточнення поведінки споживача: тимчасова помилка публікації (коди Centrifugo 100 і 111) — подія лишається в outbox і повторюється; нетимчасова (наприклад 107) — подію позначено обробленою, сигнал губиться. Токен каналу видається за `signal_topic_allowed` (П4-B), а не за функцією множини скоупу | ПГ6, напрям власника; правку вносить PR редакції 3 П4-B, ця спека її лише формулює |
| спека профілів провайдера | ПП5 | схема Better Auth — `better_auth` через `search_path` пулу auth і налаштування ролі (без `database.schemaName`, §4.2 крок 2), вбудований адаптер, плагін `anonymous` | ПГ4 |
| спека профілів провайдера | §5 | питання закрито цією спекою (посилання) | усі |
| платформна спека | Р31, §8.2 | один транспорт в обох профілях: outbox → PG-споживач Centrifugo; «ретранслятор передає його через `LISTEN/NOTIFY`» замінити на «вбудований споживач Centrifugo читає outbox (`LISTEN/NOTIFY` і опитування)» | ПГ6; правку вносить PR редакції 3 П4-B, ця спека її лише формулює |
| платформна спека | §6.9 | платформа більше не генерує політик на `realtime.messages`; поверхня лишається в пресеті `supabase` для прийнятих баз | напрям власника |
| платформна спека | §6.2 «Тіньова БД» | dev і CI — стек `postgres` (compose) типово, локальний стек Supabase CLI — для профілю `supabase` | ПГ13 |
| платформна спека | §6.2 «Тіньова БД» | у профілі `postgres` тінь і копія доказу — `CREATE DATABASE … TEMPLATE simetra_template` (шаблон з `plpgsql_check`, готує `roles`); копія без даних цілі | §3.5 |
| спека профілів провайдера | §3 | outbox без `pgmq` — таблиця `simetra.signal_outbox` у форматі споживача Centrifugo; споживач розділяє роботу advisory lock транзакції, а не `SKIP LOCKED` | ПГ6 |
| платформна спека | §6.7 | профіль без сервісної ролі; два названі винятки на outbox: `INSERT` для `simetra_command`, `SELECT` і `DELETE` для `simetra_signal_consumer` | ПГ1, ПГ7 |
| спека системної схеми | С1, §3 | у схемі `simetra` — `signal_outbox`, `storage_usage`, `storage_quota`; грант групи споживача | ПГ7, ПГ11 |
| спека П4 | §6.2 | рядок `simetra_runtime` для `postgres`: член `simetra_user` і `simetra_anon`; новий рядок `simetra_signals` | ПГ1, ПГ7 |
| спека П4 | §6.11 | роль читання обирається за `anonymousClaim`: анонімна сесія — роль призначення `anonymous` | §4.4 |
| спека П4-B (редакція 3) | §8.2, §8.3, §8.5, §8.6, B2, B6 | тіла сигналу — outbox в обох профілях; кеш авторизації Realtime замінює TTL токена каналу; порт каналу над `centrifuge`; e2e-стек — стенд сигналів цієї спеки | узгоджує архітекторка |
| `AGENTS.md` | «Commands and gates» | текст §10.7 | власник |

## 14. Відкриті питання

| Питання | Пропозиція |
| --- | --- |
| Окремий сервер тіней (`shadowBase`) у профілі `postgres` | у блоці ПГ-2a не підтримано: `roles`, план і застосування відмовляють `plan.shadow-base-unsupported`; підтримка — окреме рішення після першої міграції споживача |
| Керовані Postgres (RDS, Neon, Azure) не завжди дають створити роль з `BYPASSRLS` | перша ціль `postgres` — власний сервер; для керованого провайдера — окремий пресет після перевірки його атрибутів ролей |
| Кілька інстансів Centrifugo з рушієм Redis | після першого випуску, коли знадобиться доступність; токени не змінюються, а споживач outbox працює на одному інстансі під advisory lock, публікуючи в спільний рушій |
| Примусове від'єднання при недійсності користувача | TTL токенів (§6.2) вважаємо достатнім; HTTP API `disconnect` — з першою вимогою |
| Числа історії (`history_size`, `history_ttl`) | **Закрито:** `history_size` 100; поріг злиття 90 (П4-B §8.2) |
| Двері PostgREST у `supabase` ставлять анонімній сесії роль `authenticated` за claim `role` провайдера, а Server Function — роль гостя (§4.4) | **Закрито** (рішення архітекторки 2026-11-08): анонімна сесія — гість в обох дверях. У `supabase` функції прав трактують claim `is_anonymous` як гостя й тоді, коли роль запиту — `authenticated`. Реалізація — блок B4 П4-B (адаптер PostgREST); до B4 дверей PostgREST для аноніма немає |
