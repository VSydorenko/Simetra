# Регістри: поведінка поза спекою

Підсумки, віртуальні таблиці, серверне читання й сигнал регістра описує
[частина «Регістри»](../superpowers/specs/2026-12-05-p4-c-registers-design.md)
спеки П4-C, §5.1–§5.3. Тут — лише поведінка, якої ця спека не каже, з
вказівником на код.

## Функції обслуговування підсумків

`<reg>_totals_recalculate` і `<reg>_totals_verify` (частина «Регістри» §5.1,
«Перерахунок і перевірка») — `SECURITY DEFINER` з `search_path = ''` і
`row_security = off`: результат не залежить від ролі, що кличе
(`maintenanceFunction` у `packages/simetra/src/compiler/totals-units.ts`).
Для `verify` відсутній рядок похідної таблиці й рядок з нульовими ресурсами
рівні, це не розбіжність (`verifyPart` там само). `recalculate`, як і крок 4
тригера підсумків, нульових рядків не вставляє (`rebuild` там само).

## Читання регістра на сервері

- Помилка читання регістра несе `object` — `MetadataRef` регістра (`refOf`
  над `ReadTarget` у `packages/simetra/src/server/errors.ts`).
- Форма регістра не має `id`, `include` і ТЧ (`registerPageQuerySchema`,
  `registerCountQuerySchema` у `packages/simetra/src/model/runtime/read.ts`);
  `known` на ній — відмова `known-form` ([Читання даних](data-read.md) «Умовне читання й епоха версій»; `knownFormAllowed`
  там само).
- Порядок — члени `orderBy`, далі кожна колонка ключа джерела, якої в них
  немає, за зростанням (`sourceOrder` у `packages/simetra/src/server/read.ts`).
- Для правила сторінки ([Читання даних](data-read.md) «Конверт і обробник») ключ — ключ джерела: читання за
  ключами — лише коли кожна його колонка має `eq` чи `in` (`isSourcePage` у
  `packages/simetra/src/server/response-budget.ts`).
