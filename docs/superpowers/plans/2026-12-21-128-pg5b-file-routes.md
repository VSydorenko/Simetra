# ПГ-5 Б — маршрути файлів шаблону: план реалізації

> **Статус:** прийнято `chief-architect` 2026-12-21 з правками Р-ПГ5Б-13 (відмова `files-not-configured`) і Р-ПГ5Б-15 (cron у документі механізму). Форма — ескіз:
> рішення, інтерфейси, інваріанти, задачі з «готово». Тест-кейси, імена й
> дрібні кроки виконавець пише сам за кодом.
> **Перед стартом:** `orient --plan <цей файл>`.
> **Якорі «після #979»** (#974, шаблон поза монорепо, PR відкритий): шляхи
> тестових помічників шаблону, `vitest.config.ts` шаблону, скрипт `dev`. Хто
> зливається другим — `git merge origin/main`; без rebase.
> **Спільні стеки.** Стеки не стартувати й не зупиняти; `docker/postgres-stack/`
> не змінювати. Локально — лише цільові `run-tests <level> --filter <file>` чи
> `--changed`. Повні рівні `unit`, `db`, `e2e` запускає CI на draft PR після
> кожного push; `db-supabase` не запускається (ADR-0117).
> **Ревізія механізму перед планом:**
> `.agents/briefs/128-file-routes/mechanism-review-files.md`.

**Goal.** Застосунок шаблону приймає й віддає файли за спекою профілю
`postgres` §8.2: один шлях завантаження, один шлях читання, видалення й заміна —
наявною командою `markDeletion`. Шаблон має Garage у стеку розробки й команди
оператора прив'язки та звірки. Мертва декларація `project.storageBuckets`
прибрана.

**Architecture.** Ядро T3 (`checkUpload` → `FileStore.put` → `attachFile`,
`reconcileFiles`, `bindFileStore`) не змінюється. Нове — лише в шаблоні host-а:
два маршрути `/api/files/…`, модуль клієнта S3, ліміти host-а, скрипти
оператора. Конвеєр шаблону стандартизується, а не обходиться: одна форма
HTTP-відмови, режим вартового для читання, точний виняток межі тіла, злиття
заголовків маршруту в `decorate`.

**Spec.** [Профіль `postgres`](../specs/2026-11-08-postgres-profile-design.md)
§8 (8.1, 8.2, 8.4), §10.3, §12 (рядок ПГ-5);
[хости П4-D](../specs/2026-11-08-p4-d-hosts-design.md) §4.4;
[шаблон host-а](../../architecture/host-template.md); ADR-0060, ADR-0117,
ADR-0123; спека промоції (рядок `storageBuckets`). Правила тестів — скіл
`writing-tests`; журнал — скіл `tech-journal`.

## Global Constraints

- Коментарі — українською, «чому». Повідомлення, JSDoc експорту — англійською;
  кожна відмова для споживача — чотири частини (що, правило, виправлення, код).
- Коміти — Conventional Commits з українським описом, без трейлерів.
- T3 і T0 не змінюються, крім Р-ПГ5Б-1 (видалення `storageBuckets`) і
  формулювання JSDoc `reconcileFiles` (Р-ПГ5Б-11).
- `@aws-sdk/*` у `src/**` шаблону — лише в `src/server/files.ts` (грант лінту
  шаблону); скрипти оператора `scripts/files-*.mjs` будують свій клієнт S3 і
  рантайм самі (`pg`, `createCommandRuntime`, `fromPgPool`, `fromS3Client` з
  `simetra/server`), бо `node` без збирача не вантажить `src/server/*.ts`.
  Версія — та сама, що в devDependencies `simetra`.
- Ім'я файлу, значення заголовка `X-Simetra-File` і `fields` не потрапляють у
  події й атрибути `host.*` ні в якому режимі. Виняток розбору заголовка (JSON,
  Zod) не передається в журнал як `cause`: його текст цитує вхід. Причина
  оператора від T3 (`cause` події виклику) у повному режимі може цитувати рядок
  бази — це свідомий виняток ADR-0173, цей блок його не змінює.
- Без шимів: старий шлях прибирається в тій самій зміні.

## Decisions

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-ПГ5Б-1 | `project.storageBuckets` видаляється повністю: схема T0 і JSON-схема, `identity.ts` (обидві перевірки й коди `storage.bucket-duplicate`, `storage.scope-kind-unknown`), `contracts.storageBuckets`, `canonical.ts`, коментар `standard.ts`, тести, kitchen-sink, скіл дизайнера. Файл проєкту з полем — звичайна відмова схеми. Пункт боргу #128 закривається. Прийнято архітекторкою. | спека промоції: рядок `storageBuckets` прибрати; спека профілю §8.1 «Прийнята таблиця вкладень» — без змін |
| Р-ПГ5Б-2 | Підписаних і публічних посилань на байти немає (ADR-0060, ADR-0123). | немає |
| Р-ПГ5Б-3 | Маршрутів два: `POST /api/files/$object` (завантаження) і `GET /api/files/$object/$id` (читання). Видалення й заміна — наявна `markDeletion` через Server Function даних; endpoint-ів для них немає. Прийнято архітекторкою. | §8.2 «Видалення», «Завантаження» (заміна), P4-D §4.4, рядок обсягу #128 |
| Р-ПГ5Б-4 | Заміна — два кроки клієнта (новий рядок, потім `markDeletion` старого). Збій другого лишає старий рядок видимим і непозначеним; повтор безпечний. | §8.2: рядок відомого обмеження |
| Р-ПГ5Б-5 | Права на байти судить лише рядок файлу: `checkUpload` + `attachFile` для запису, `runtime.read` під роллю запиту для читання. Рядок, що посилається на файл, прав не дає (§8.1: `storage` несумісна з `containerBinding`). | немає |
| Р-ПГ5Б-6 | Один власник форми HTTP-відмови сирого маршруту — модуль шаблону `route-refusal`: статус, тіло `{ reason, requestId }`, заголовок `Request-Id`, подія журналу `host.*` рівня `info`. Ним користуються `guardRequest.response`, файлові маршрути й `signal-routes.ts`; тіло відмов сигналів отримує `requestId` — тести сигналів правляться навмисно. `invitation-request.ts` HTTP-відповіді не будує (типізований конверт) — не переводиться. Переведення `signal-routes.ts` — лише якщо файли не перетинаються з #979; інакше issue. | `docs/architecture/host-template.md` «Журнал», «Маршрути сигналів» |
| Р-ПГ5Б-7 | `guardRequest` отримує режим читання: лише сесія й «не анонім», без правила походження. Його вживає тільки `GET` файлу. Причина: пряма адреса дає `Sec-Fetch-Site: none` і відмову 403; cookie `SameSite=lax` (`auth.ts`), а відповідь — `attachment` під CSP `sandbox; default-src 'none'`, тож міжсайтова навігація нічого не розкриває. Режим читання кличе `getSession` з `query: { disableRefresh: true }` (better-auth 1.7.12 `api/routes/session.mjs`): запит без правила походження не продовжує сесію записом і `Set-Cookie`. Прийнято архітекторкою з умовою тесту заголовків (І9). | `docs/architecture/host-template.md` «Інваріанти» п. 2: «на шляхах запису» |
| Р-ПГ5Б-8 | `createEntryFetch` не застосовує `limitBody` лише до `POST` з шляхом, що точно збігається з `/api/files/<сегмент>` (один сегмент, без хвоста). Предикат — одна експортована функція. Межу тіла завантаження тримає маршрут (`maxBytes` об'єкта). | P4-D §4.4 — уже так; `docs/architecture/host-template.md` «Серверний entry» |
| Р-ПГ5Б-9 | `decorate` зливає заголовки маршруту, а не затирає: CSP маршруту лишається й отримує `frame-ancestors 'none'`; `cache-control`, поставлений маршрутом, лишається. Решта заголовків — як зараз. | `docs/architecture/host-template.md` «Серверний entry» |
| Р-ПГ5Б-10 | Метадані завантаження — заголовок `X-Simetra-File`: base64url від JSON за суворою Zod-схемою (`name`, `scope?`, `fields?`), межа довжини заголовка. Тип вмісту — `Content-Type` запиту, без параметрів, малими літерами. Id рядка генерує сервер; поля `id` у схемі немає. Відповідь — JSON `{ ok: true, id, requestId }` чи `{ ok: false, error: WireCommandError, requestId }`; помилка `attachFile` несе `fate`. | P4-D §4.4 (форма заголовка) |
| Р-ПГ5Б-11 | Компенсаційний `FileStore.delete` — лише коли `attachFile` відмовив з `fate: "not_applied"`, і коли вікно Р-ПГ5Б-12 сплило до `attachFile`. JSDoc `reconcileFiles` і §8.2: «єдина звірка», а не «єдине місце» видалення. | §8.2 «Звірка», крок 5 |
| Р-ПГ5Б-12 | Ліміти host-а — опції конфігу шаблону (env, з типовими значеннями): одночасних завантажень на користувача, бюджет буфера процесу (сума піків завантажень у польоті; пік одного — 2 × `maxBytes`, за коментарем `put` у `file-store.ts`; множник — в одному місці), вікно від початку `put` до `attachFile` (≤ 10 хв). Перевищення одночасних чи бюджету — 503 до читання тіла; вікно сплило — обрив потоку, який маршрут передає в `put`, видалення байтів, відмова. Резерв бюджету й слот звільняються лише після завершення промісу `put`, а не за таймером. Ліміти — на процес; кілька процесів — рядок відомого обмеження. | §8.2: рядок відомого обмеження |
| Р-ПГ5Б-13 | Сховище файлів у шаблоні необов'язкове, як сигнали: змінні `SIMETRA_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_REGION` — усі або жодної (часткова множина — відмова старту з кодом). Без них файлові маршрути відповідають відмовою `route-refusal` зі статусом 404 і `reason` `files-not-configured`; текст за «Messages for agents» (що не так, правило, які змінні задати); скрипти оператора відмовляють тим самим кодом. | `docs/architecture/host-template.md` «Відмови старту» |
| Р-ПГ5Б-14 | Відповідь читання будує одна функція шаблону `fileResponse`: `Content-Disposition: attachment; filename*=UTF-8''…` (ім'я без керівних символів, `/`, `\`, кодування RFC 5987), `Content-Type` з `mediaTypes` об'єкта, інакше `application/octet-stream`, `nosniff`, `Cross-Origin-Resource-Policy: same-origin`, CSP `sandbox; default-src 'none'`, `Cache-Control: private, no-store`. D6 #444 бере її ж і додає свою політику кешу. | §8.2 «Читання»: CSP як ADR-0123 |
| Р-ПГ5Б-15 | Звірка й прив'язка — скрипти оператора шаблону: `files:bind` (викликає й `db:setup`, коли S3 задано) і `files:reconcile` (друкує `ReconcileReport`, ненульовий код на `refused`; запуск — cron оператора). Таймера звірки в процесі сервера немає. | §8.2 «Звірка»: «фонове завдання host-а» → «команда оператора за розкладом» |
| Р-ПГ5Б-16 | Стек розробки шаблону отримує Garage (сервіс compose з профілем `files`); `db:dev` пише змінні S3 у `.env.dev`, створює ключ і бакет. Демо-довідник `ClientFile` зі `storage` і грантом ролі шаблону; `strip-demo` його прибирає. | немає |
| Р-ПГ5Б-17 | Прибиральник бакета тегу вже є (`removeEmptyRunBucket`, `packages/simetra/test/db/external.ts`): порожній бакет видаляє, непорожній звітує (§10.3, `AGENTS.md`). Нового коду прибиральника немає; текст обсягу #128 «спорожнення бакета з об'єктами» виправляється. Рядок ПГ-5 «прибирання своїх об'єктів тестами»: e2e сам видаляє свої ключі тестовим клієнтом S3 (`packages/simetra/test/db/s3.ts`) в `afterAll`, тож бакет прогону лишається порожнім. | рядок обсягу #128 |

## Interfaces

| Інтерфейс | Дає | Бере |
| --- | --- | --- |
| `POST /api/files/$object`, заголовок `X-Simetra-File`, відповідь Р-ПГ5Б-10 | цей блок | #491 (UI поля файлу) |
| `GET /api/files/$object/$id` | цей блок | #491 |
| `fileResponse` (Р-ПГ5Б-14) | цей блок | D6 #444 (публічний маршрут файлу) |
| модуль `route-refusal`, режим читання `guardRequest`, предикат винятку межі тіла | цей блок | наступні сирі маршрути шаблону |
| `checkUpload`, `attachFile`, `reconcileFiles`, `bindFileStore`, `FileStore`, `fromS3Client`, `fileObjectKey` | ПГ-5 А (злито) | цей блок, без змін |
| `markDeletion` через Server Function даних | наявне | #491 для видалення й заміни |

## Механізми блоку

| Поняття блоку | Наявний механізм | Запит `orient` |
| --- | --- | --- |
| допуск запиту (походження, сесія, анонім) | `guardRequest` (`template/src/server/request-guard.ts`) — режим читання додається, другого вартового немає | `orient guardRequest` |
| форма HTTP-відмови | нове: модуль `route-refusal`, власник для всіх сирих маршрутів | `orient refused` |
| межа тіла | `limitBody` у `createEntryFetch`; виняток — один предикат | `orient createEntryFetch` |
| заголовки безпеки відповіді | `decorate` у `template/src/server.ts`, злиття замість затирання | `orient decorate` |
| `requestId`, контекст виклику | `requestContextOf` (`request-context.ts`) | `orient requestContextOf` |
| подія журналу | `journal().host` (`journal.ts`); нові імена — рядки таблиці `docs/architecture/host-template.md` «Журнал» | `orient journal` |
| права на файл, ключ, облік | ПГ-5 А: `checkUpload`, `attachFile`, `fileObjectKey`, `storage_headroom` | `orient checkUpload` |
| видалення байтів | `reconcileFiles` + компенсація Р-ПГ5Б-11 | `orient reconcileFiles` |
| видалення й заміна рядка | `markDeletion` через `dataFn` | `orient handleDataRequest` |
| ліміти host-а | нове; наявні обмежувачі (`sign-in-code-slot.ts`, ліміт Better Auth) — інша сутність, не копія | `orient --map "rate limit"` |
| необов'язкова підсистема за env | зразок сигналів (`SIMETRA_SIGNALS_URL`/`_KEYS`, `start-checks.ts`) | `orient assertAuthStartable` |

## Security invariants

Кожен — тест, що червоніє на названій мутації. Тести маршрутів ідуть через
`createEntryFetch` (а не лише обробник), з фальшивим `FileStore`, що рахує
виклики.

| # | Інваріант | Мутація, що має почервоніти |
| --- | --- | --- |
| І1 | Без сесії чи з анонімною — 401, нуль `put` | вартовий прибрано з `POST` |
| І2 | Міжсайтовий `POST` — 403 до будь-якого кроку з сесією | правило походження після сесії чи прибране |
| І3 | `checkUpload` = `null` — 403, нуль `put` | відмову `null` проігноровано |
| І4 | `Content-Length` > `maxBytes` — 413 до читання тіла; тіло понад `maxBytes` без `Content-Length` — 413, байтів у сховищі немає; `Content-Encoding` не `identity` — відмова | попередню перевірку довжини прибрано; межу `put` взято з `PAYLOAD_MAX_BYTES` |
| І5 | Виняток `limitBody` — лише `POST /api/files/<сегмент>`; `/api/files/a/b`, `/api/filesx`, `PUT` на той самий шлях — під межею | збіг за префіксом |
| І6 | Тип поза `mediaTypes` — 415, нуль `put` | перевірку типу перенесено після `put` |
| І7 | Ключ виводить сервер: заголовок з полем `id` чи зайвим полем — 400 | схема не сувора |
| І8 | Чужий, відсутній рядок і рядок іншого об'єкта — однаковий 404 (статус, тіло, заголовки), нуль `get` | `get` до `runtime.read`; різна відповідь для «не можна» |
| І9 | Відповідь читання через `createEntryFetch` несе `attachment`, `nosniff`, `Cross-Origin-Resource-Policy: same-origin`, CSP з `sandbox`, `default-src 'none'` і `frame-ancestors 'none'`, `private, no-store` | `decorate` затирає CSP чи кеш |
| І10 | Ім'я з CR/LF, `/`, `\`, `"` не ламає заголовок і не вводить нового | екранування імені прибрано |
| І11 | Компенсаційний `delete` — лише на `not_applied` і на сплилому вікні; на `unknown` і `applied` байти лишаються | `delete` на будь-якій відмові; без `delete` на `not_applied` |
| І12 | Жодна подія й атрибут `host.*` не несе імені файлу, значення `X-Simetra-File` чи `fields`, зокрема в повному режимі; невалідний заголовок не дає `cause` з його текстом | ім'я додано в атрибути події |
| І13 | Слот одночасності й частка бюджету звільняються на кожній гілці (успіх, відмова, обрив потоку, виняток) і лише після завершення `put`; N+1-е завантаження чи перевищення бюджету піків — 503 до читання тіла | звільнення не в `finally`; звільнення за таймером вікна до завершення `put`; резерв 1 × `maxBytes` |
| І14 | Сесію перевіряють ще раз перед `attachFile`; відкликана за час `put` — відмова й компенсаційний `delete` | повторну перевірку прибрано |
| І15 | Без конфігу S3 файлові маршрути — 404 з `reason` `files-not-configured` і текстом, що називає змінні; часткова множина змінних — відмова старту | маршрут працює з частковим конфігом; голий 404 без `reason` |

## Tasks

### Task 0: Якорі й поправки спек

- **Файли:** цей план; спека профілю §8.1–§8.2, §12; P4-D §4.4; спека промоції; `docs/architecture/host-template.md`; issue #128 (рядок обсягу, борг)
- **Готово, коли:** `orient --plan` і `doc anchors` чисті; поправки за стовпцем «Вплив» таблиці рішень; перетин файлів із PR #979 записано в план (Р-ПГ5Б-6)
- **Після:** —
- **Перевірка:** `doc anchors && doc lint`

### Task 1: Видалити `storageBuckets` (Р-ПГ5Б-1)

- **Файли:** `simetra/src/model/schemas/project.ts`, `schemas/project.schema.json`, `compiler/stages/identity.ts`, `compiler/contracts.ts`, `compiler/canonical.ts`, `model/kinds/standard.ts`, діагностики й повідомлення, тести, kitchen-sink, `designer/skills/simetra-metadata/SKILL.md`
- **Готово, коли:** `rg storageBuckets` поза історією спек — нуль; проєкт із полем — відмова схеми (тест)
- **Після:** 0
- **Перевірка:** `run-tests unit --changed`; `pnpm metadata:check`

### Task 2: Стандарт конвеєра шаблону (Р-ПГ5Б-6…9)

- **Файли:** `template/src/server/route-refusal.ts`, `request-guard.ts`, `server.ts`, `signal-routes.ts`
- **Готово, коли:** І5, І9 (на заглушці маршруту з власним CSP) зелені; наявні тести вартового й запрошень зелені без зміни очікувань; у тестах сигналів змінюється лише тіло відмови (`requestId`)
- **Після:** 0
- **Перевірка:** `run-tests unit --filter <тест entry шаблону>`

### Task 3: Конфіг файлів і клієнт S3 (Р-ПГ5Б-12, 13, 16)

- **Файли:** `packages/create-simetra-app/template/src/server/config.ts`, `start-checks.ts`, `files.ts`, `eslint.config.js` (грант), `packages/create-simetra-app/template/docker/compose.yaml`, `packages/create-simetra-app/template/scripts/db-dev.mjs`, `db-setup.mjs`, `package.json`
- **Готово, коли:** І15 зелений; негативний тест лінту `@aws-sdk/*` поза `files.ts`; `db:dev up --files` піднімає Garage з ключем і бакетом
- **Після:** 2
- **Перевірка:** `run-tests unit --filter <тест конфігу й лінту>`

### Task 4: Маршрут завантаження

- **Файли:** `template/src/routes/api/files/$object.ts`, `template/src/server/file-routes.ts`
- **Готово, коли:** І1–І7, І11–І14 зелені
- **Після:** 3
- **Перевірка:** `run-tests unit --filter file-routes`

### Task 5: Маршрут читання й `fileResponse`

- **Файли:** `template/src/routes/api/files/$object.$id.ts`, `file-routes.ts`
- **Готово, коли:** І8–І10, І12 зелені
- **Після:** 4
- **Перевірка:** `run-tests unit --filter file-routes`

### Task 6: Скрипти оператора й демо (Р-ПГ5Б-15, 16)

- **Файли:** `template/scripts/files-*.mjs`, `metadata/catalogs/ClientFile`, роль шаблону, `strip-demo.mjs`, `generated/` (регенерація)
- **Готово, коли:** `files:reconcile` на `refused` — ненульовий код; демо після `strip-demo` без `ClientFile`; `metadata:check` і `generated-fresh` зелені
- **Після:** 3
- **Перевірка:** `run-tests unit --filter strip-demo`; `pnpm metadata:check`

### Task 7: e2e на стенді з Garage

- **Файли:** `create-simetra-app/e2e/files.spec.ts`, фікстура e2e (бакет прогону, змінні S3, `files:bind`), `packages/create-simetra-app/scripts/lib/app-database.mts` (`appServerEnv` з опцією `files`, як `signals`) і його тест, `packages/create-simetra-app/scripts/lib/demo.mts` (S3 і прив'язка для `pnpm demo`, спека §10), `playwright-gate.mjs` (новий файл специфікації)
- **Готово, коли:** повний цикл: завантаження → читання з тими самими байтами → `markDeletion`; чужий рядок — 404 без звернення до бакета; анонім і користувач без права — нуль байтів у бакеті; 413; після прогону бакет тегу порожній
- **Після:** 4, 5, 6
- **Перевірка:** `run-tests e2e --filter files`

### Task 8: Документ механізму

- **Файли:** `docs/architecture/host-template.md` (будова, entry, маршрути файлів, події журналу, інваріанти, обмеження; для звірки — приклад рядка cron і наслідок, якщо її не запускати)
- **Готово, коли:** `doc anchors && doc lint` чисті; рядок «Маршруту завантаження файлів немає» прибрано
- **Після:** 7
- **Перевірка:** `doc anchors && doc lint`

Ваги: 0, 8 — тривіальні; 1, 3, 6 — стандартні; 2, 4, 5, 7 — ризикові.
Реалізація й рев'ю задач 2, 4, 5 — Opus; решта — Sonnet. Push —
`pr-gate open --draft` з `Refs #128` після задачі 1. Фінальне рев'ю блоку —
лінза безпеки Opus.

## Owner tasks

Немає: `AGENTS.md` (правило бакета тегу) не змінюється — Р-ПГ5Б-17.

## Audit summary

Раунд 1 (2026-12-21): Sonnet «план проти спеки й коду» + ідентифікатори рішень,
Opus «безпека й старе покоління». Блокерів і security major — 0, тож раунду 2 й
Codex немає. Sonnet — 3 major, 1 minor, усі підтверджено в коді й внесено:
`invitation-request.ts` HTTP-відмови не будує, а тест сигналів чекає `{ reason }`
(Р-ПГ5Б-6, задача 2); скрипти не можуть імпортувати `src/server/*.ts` (Global
Constraints); e2e лишав би непорожній бакет тегу (Р-ПГ5Б-17, задача 7); змінні
S3 не доходили б до сервера e2e і `pnpm demo` (задача 7). Opus — 3 minor,
перевірено й внесено, бо дешеві: причина T3 у повному режимі журналу (Global
Constraints, І12); пік `put` 2 × `maxBytes` і звільнення резерву після `put`
(Р-ПГ5Б-12, І13); `Cross-Origin-Resource-Policy` і `disableRefresh` у режимі
читання (Р-ПГ5Б-7, Р-ПГ5Б-14, І9). Не перевірено аудитом і лишено виконавцю:
чи Start не читає тіло `POST` до обробника серверного маршруту (І4 через
`createEntryFetch` це покаже), чи oidc-provider ставить власні CSP чи
`cache-control`, які тепер збереже злиття Р-ПГ5Б-9.
