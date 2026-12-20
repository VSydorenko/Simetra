# Ревізія «доля запису» після задач 1–4 (#880) — нотатки

Мітки Р-880-n, І-880-n — рішення й інваріанти видаленого плану блоку #880; їхні правила живуть у спеці журналу «Сервер» §5.3 і `docs/architecture/client-write.md` «Помилки».

## Лінза 3: сусіди (перевірено на 0315aae12)
- `commitUnknown`/`unknownCommit` на гілці #880 зникли (git grep 0315aae12: 0 збігів поза планами). Дослідник читав main — його рядок «перевірити видалення» знято.
- `transaction` журналу (`call-scope.ts`, `diagnostics.ts`) — окремий перелік навмисно (план, «Не чіпати»). Відображення transaction→fate вже є правилами Р-880-2; кандидат — одне речення в журналі «Сервер» §5.3: transaction — причина, fate — проєкція.
- Обслуговування T1/designer: `outcome` `applied|not-applied|unknown` (`compiler/messages.ts` ~5059, код `maintenance.outcome-unknown`), стан guard `applied|not-applied|none` (`compiler/sql/guard-of.ts`). Інший домен (обслуговування схеми), той самий факт іншим написанням → рядок глосарію або бэклог.
- PR #920 «вердикт запису» — вердикт прийому відповіді за позначками свіжості, не доля. Ризик плутанини термінів → уточнити термін у глосарії #920 до Б1.
- #111 квитанції — власного переліку не планують; Р-880-10 вже фіксує WriteFate.
- `FileStoreError` після `committed` — Р-880-2 уже: судиться станом виклику → applied. Маршрут завантаження #491 — споживач fate.

## Лінза 2: читачі й retry (перевірено на 0315aae12)
- Лінт `write-fate/own-narrowing`: `files: ["src/server/**/*.ts"]` (eslint.write-fate.js:55). Шаблон, `data/`, `shell/` поза зоною.
- `template/src/accept-invitation.ts::answerFate` — дослівна копія звуження `thrownFate` (WRITE_FATES.includes → cast : unknown). Той самий клас, що major задачі 3 (`carriedFate`), третій випадок. Коментар у `errors.ts` «маршрути шаблону беруть цю функцію» — неправда для цього файлу.
- `fateOf` (T4) — інший вхід (типізована помилка), форма `?? "unknown"`, легітимний, але поза зоною.
- Retry: у T0 лише `RETRYABLE_CODES`/`isRetryableCode`. Агент `outcomeOf`: fate applied|unknown → verify, інакше таблиця коду → помилка запису БЕЗ fate дає `retry`. T4 (WIP): `fateOf(error)==="not_applied" && isRetryableCode` → без fate — ні. Розбіжність саме на випадку «виробник забув долю»; коментар agent/errors.ts:38-40 «не розходяться» гарантує лише таблицю.

## Лінза 1: виробники (перевірено в коді гілки)
- Хребет є на межі виклику: `inCall`→`boundary`/`fated` (call-scope.ts), клас долі методу — `RUNTIME_METHODS` Record (компілятор ловить пропуск).
- На виходах сервера хребта немає: `data-handler.ts::failure` і зовнішній catch обирають схему за `stage.fate === undefined`, не за режимом запиту → помилка запису без етапної долі проходить як помилка читання (так і виходить відкладений minor). `wireWriteErrorSchema` на дроті вимагає поле лише у клієнтському розборі.
- Агент: `tools.ts` catch — CommandFailure на записі завжди з `thrownFate`; `AgentWriteRefused` → not_applied; інше — rethrow → MCP `callCatalog` ставить `unknown` для запису. `catalog.unknown-object` без долі, але код не повторюваний. Тобто сьогодні небезпечного `retry` немає; ризик — лише дисципліна наступних змін (outcomeOf(undefined) → таблиця коду).
- Чотири різні предикати «це запис»: `isWriteEnvelope`, `request.type==="run"`, `isWriteTool`, `readOnlyHint`.
- Корінь — не `fate?` (кинуте значення не типізоване), а виходи-значення без режиму в типі: `DataResponse` vs `RunResponse`, одне `AgentToolError`.

## Перевірка агентських виходів (власна, tools.ts на гілці)
- СПРОСТОВАНО під час виконання (рядок нижче хибний): `cutCommandResult` завжди повертає `done` + `truncated`, а `tooLarge("row")` ~245 належить `cutPage` (читання); виняток побудови результату запису дає `command.internal` з `applied`.
- ~~ДЕФЕКТ~~: запис через агента — після `core.execute` (запис стоїть) `cutCommandResult` (tools.ts ~245) повертає `tooLarge("row")` → `catalog.result-too-large` БЕЗ fate; `outcomeOf(code, undefined)` → `fix_input`. Агент «виправляє вхід» і повторює запис → дубль. Порушує Р-880-3 («fits/renderResult/cutCommandResult → applied») та дух І-880-8. Не виняток, тож catch з `fate: "applied"` (tools.ts ~387) його не ловить.
- Решта: `invalidInput(…, write)` → not_applied; `unknown-tool` — до вибору інструмента; `unknown-object` без долі, код не повторюваний (fix_input) — безпечно, але при «закриваючому unknown» має явно стати not_applied; `agent-catalog.ts` withRequest → not_applied; MCP останній catch → unknown для запису. Інших хостів `catalog.call`, крім MCP, немає.
