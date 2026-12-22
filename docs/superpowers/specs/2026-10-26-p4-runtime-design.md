# П4 — рантайм: покажчик

> Правила цієї спеки живуть у документах механізмів. Тут лишилися старі номери
> розділів із новим місцем, доки посилання в коді ведуть сюди. Нових правил сюди
> не додавати. Розбір — #1099.

## 1. Мета й межі П4

Мета й порядок випусків — [ROADMAP](../../ROADMAP.md).

## 2. Частини П4

Частини П4: A — запис і серверне читання (документи нижче); B — дані клієнта ([Ядро даних клієнта](../../architecture/client-data.md), [Запис клієнта](../../architecture/client-write.md)); C — [документ із проведенням](2026-12-05-p4-c-posting-design.md); D — [хости](2026-11-08-p4-d-hosts-design.md) і [модель інтерфейсу](2026-11-26-ui-model-design.md); E — модулі й метадані (#145); F — [агенти](2026-11-24-p4-f-agents-design.md).

## 3. Контракти між частинами

Єдиний вхід на запис — [Команда сервера](../../architecture/server-command.md); форми даних — T0 ([ADR-0065](../../adr/0065-contracts-in-t0-runtime-in-t3.md)).

## 4. Залежності

Залежності виконано.

## 5. Рішення

| Рішення | Де тепер |
| --- | --- |
| Рт1, Рт15 | [ADR-0065](../../adr/0065-contracts-in-t0-runtime-in-t3.md); [Транзакція сервера](../../architecture/server-transaction.md) |
| Рт2, Рт3, Рт4 | [ADR-0067](../../adr/0067-command-kernel-sql-function.md); [Ядро запису](../../architecture/write-core.md) |
| Рт5 | [Права](../../architecture/rights.md) «Політики запису й ядро команди» |
| Рт6, Рт10 | [ADR-0068](../../adr/0068-hooks-no-raw-sql-and-roles.md); [Команда сервера](../../architecture/server-command.md) «Хуки»; [Права](../../architecture/rights.md) «Політики запису й ядро команди» |
| Рт7 | [Ядро запису](../../architecture/write-core.md) «Авторство й порядок `BEFORE`-тригерів» |
| Рт8, Рт19 | [Команда сервера](../../architecture/server-command.md) «Сесія команди»; [ADR-0062](../../adr/0062-identity-provider-as-preset.md) |
| Рт9 | [ADR-0068](../../adr/0068-hooks-no-raw-sql-and-roles.md); [Ролі кластера](../../architecture/cluster-roles.md); [Транзакція сервера](../../architecture/server-transaction.md) «Модель загроз» |
| Рт11 | [ADR-0066](../../adr/0066-runtime-catalog-hash.md), [ADR-0159](../../adr/0159-host-catalog-compatibility-judgement.md); [Шлях метаданих](../../architecture/metadata-pipeline.md) «Каталог рантайму» |
| Рт12 | [Ядро запису](../../architecture/write-core.md) «Позначка, публікація, видалення» |
| Рт13 | [ADR-0058](../../adr/0058-read-source-by-profile.md); [Читання даних](../../architecture/data-read.md) |
| Рт14 | [ADR-0069](../../adr/0069-data-mcp-dev-only.md); [Інструменти розробника](../../architecture/designer.md) «Правила безпеки» |
| Рт16 | [ADR-0070](../../adr/0070-tenant-creation-command.md); [Адміністрування прав](../../architecture/rights-administration.md) «Творець кореня» |
| Рт17 | [ADR-0061](../../adr/0061-portable-request-path.md); [Команда сервера](../../architecture/server-command.md) «Старт рантайму», «Після COMMIT» |
| Рт18 | [Команда сервера](../../architecture/server-command.md) «Старт рантайму»; [Читання даних](../../architecture/data-read.md) «Транзакція й пакет» |
| Рт20, Рт21 | [ADR-0071](../../adr/0071-hooks-as-write-events.md); [Команда сервера](../../architecture/server-command.md) «Хуки» |

## 6. П4-A: дизайн

### 6.1 Обсяг

Чого немає — «Відомі обмеження» документів [Команда сервера](../../architecture/server-command.md), [Права](../../architecture/rights.md), [Скоуп](../../architecture/scope.md).

### 6.2 Ролі БД і гранти

[Ролі кластера](../../architecture/cluster-roles.md); гранти ролі команд — [Права](../../architecture/rights.md) «Політики запису й ядро команди»; ролі поза призначеннями гранту — [SQL застосунку](../../architecture/application-sql.md) «Привілеї й типові привілеї».

### 6.3 Каталог рантайму

[Шлях метаданих](../../architecture/metadata-pipeline.md) «Каталог рантайму»; суд сумісності — [Команда сервера](../../architecture/server-command.md) «Старт рантайму».

### 6.4 Контракти в T0

[Команда сервера](../../architecture/server-command.md) «Межі входу», «Результат», «Помилки»; [Читання даних](../../architecture/data-read.md) «Дві форми», «Кодек».

### 6.5 `runCommand`

[Команда сервера](../../architecture/server-command.md) «Сесія команди», «Кроки команди», «Після COMMIT»; [Транзакція сервера](../../architecture/server-transaction.md).

### 6.6 SQL-ядро команд довідника

[Ядро запису](../../architecture/write-core.md); відмінне для проведення — [Документ і проведення](../../architecture/posting.md); тенант посилання — [Скоуп](../../architecture/scope.md) «Посилання».

### 6.7 Перевірка права в ядрі

[Права](../../architecture/rights.md) «Рання перевірка й відмови»; [Ядро запису](../../architecture/write-core.md) «Право в ядрі».

### 6.8 Авторство

[Ядро запису](../../architecture/write-core.md) «Авторство й порядок `BEFORE`-тригерів».

### 6.9 Хуки

[Команда сервера](../../architecture/server-command.md) «Хуки», «Фази `ctx.run`».

### 6.10 Помилки

[Команда сервера](../../architecture/server-command.md) «Помилки»; відмови прав і прийнятий залишок — [Права](../../architecture/rights.md) «Політики запису й ядро команди».

### 6.11 Серверне читання

[Читання даних](../../architecture/data-read.md) «Транзакція й пакет»; [Транзакція сервера](../../architecture/server-transaction.md) «Рядок режиму».

### 6.12 Команди адміністрування прав

[Адміністрування прав](../../architecture/rights-administration.md) «Що дає `administerRights`», «Обслуговування під мігратором», «Розгортання: перевірки плану».

### 6.13 Створення тенанта

[Адміністрування прав](../../architecture/rights-administration.md) «Творець кореня»; клієнт — [Запис клієнта](../../architecture/client-write.md).

### 6.14 MCP над даними

[Інструменти розробника](../../architecture/designer.md) «Правила безпеки».

### 6.15 Відомі обмеження П4-A

«Відомі обмеження» документів [Команда сервера](../../architecture/server-command.md), [Транзакція сервера](../../architecture/server-transaction.md), [Права](../../architecture/rights.md), [Адміністрування прав](../../architecture/rights-administration.md).

### 6.16 Інваріанти П4-A

[Права](../../architecture/rights.md) «Інваріанти безпеки»; [SQL застосунку](../../architecture/application-sql.md) «Інваріанти»; [Транзакція сервера](../../architecture/server-transaction.md) «Інваріанти оболонки».

## 7. Тести П4-A

### 7.1 Рівні

Скіл `.agents/skills/writing-tests`.

### 7.2 Обов'язкові кейси (DB)

Кейси тримають тести; мутаційний перелік звірено з ними.

### 7.3 Пулер і claims

[Транзакція сервера](../../architecture/server-transaction.md) «Відомі обмеження»; стан сесії в SQL застосунку — [SQL застосунку](../../architecture/application-sql.md).

### 7.4 Гейти

`AGENTS.md`, «Commands and gates».

## 8. Поділ на плани П4-A

Усі блоки збудовано.

## 9. Відкриті питання

[Транзакція сервера](../../architecture/server-transaction.md) «Відомі обмеження»; перший власник у моделі оператора — [Адміністрування прав](../../architecture/rights-administration.md) «Відомі обмеження».

## Додаток А. Правки інших документів

Правки внесено; їх тримає git.
