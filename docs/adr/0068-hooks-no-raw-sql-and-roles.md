# ADR-0068: Хуки без сирого SQL; пул simetra_runtime — домен довіри; simetra_command — колонкові гранти

Status: accepted 2026-10-27
Decided by: architect
Spec: [Права](../architecture/rights.md) «Політики запису й ядро команди»; [Транзакція сервера](../architecture/server-transaction.md) «Модель загроз»; [Команда сервера](../architecture/server-command.md) «Хуки»; [Ролі кластера](../architecture/cluster-roles.md)

## Context

У транзакції команди не повинно бути коду застосунку, що виконує довільний SQL. Водночас роль входу платформи технічно має право `SET` на `simetra_command`, тож код host-а, який володіє пулом, міг би поставити контекст команди повз хуки.

## Decision

- Хук отримує лише `ctx.run`, `ctx.read` (той самий будівник запитів, що й серверне читання, лише зв'язані параметри), `ctx.reject` і `ctx.afterCommit`; клієнта БД, тексту SQL, `SET` і `set_config` не бачить.
- Код host-а, що володіє пулом `simetra_runtime`, — домен довіри `runCommand`, як `authenticator` для PostgREST. Межа — довіра, а не база.
- `simetra_runtime` — `LOGIN NOINHERIT` без пароля від платформи; член `simetra_command` і ролі запиту користувача; `simetra_command` і роль запиту не члени одне одного. Роль входу не отримує грантів; для неї введено константу T0 `PLATFORM_LOGIN_ROLES`.
- `simetra_command` має `SELECT` кожної таблиці виду з RLS і її ТЧ; поколонкові `INSERT` і `UPDATE`; `DELETE` лише рядкам ТЧ і основній таблиці «Призначень ролей»; на таблиці схеми `simetra` — нічого; `TRUNCATE`, `REFERENCES`, `TRIGGER` — ніколи.

## Why

- Роль входу з правом `SET` технічно дозволяє коду host-а поставити контекст повз хуки, тож єдина реальна межа — довіра до коду host-а.
- Колонковий грант — друга лінія за тригером ефектів.
- Роль платформи однакова для будь-якого провайдера, а `PROVIDER_LOGIN_ROLES` — ролі провайдера.

## Rejected

- Хук із клієнтом БД — дав би довільний SQL у транзакції команди.
- Табличні гранти замість колонкових — слабша друга лінія.

## Consequences

Правило лінту споживача проти пулу, `SET ROLE` і `simetra.*` поза зв'язуванням рантайму належить частині про хости. `DELETE` основних таблиць довідників прийде з видаленням позначених. Недовірений код у домен довіри додавати не слід. Два гранти `simetra_command` ширші за перелік рішення: `DELETE` на довіднику членства виду із запрошеннями ([Права](../architecture/rights.md) «Політики запису й ядро команди») і `INSERT (method, payload)` на `simetra.signal_outbox` ([Реалтайм](../architecture/realtime.md) «Outbox і споживач»). `simetra_runtime` — член ще й `simetra_anon` і `simetra_files` ([Ролі кластера](../architecture/cluster-roles.md) «Склад»).
