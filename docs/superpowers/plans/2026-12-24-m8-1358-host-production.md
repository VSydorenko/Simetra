# План #1358: production визначає лише host

**Статус:** чернетка. Приймає `lead-server`; зливає `chief-architect`.
**Якорі:** `main` 42663531f. Незлитого план не потребує; інші гілки цих файлів не чіпають.
**Порядок:** гілка `issue-1358-host-production`, один PR `Closes #1358`. Після нього — #1309, #754, #1318.
**Перевірки:** локально лише `run-tests … --filter <файл>`. Повні рівні, `packaging` і `host-template` — CI. Чужих стеків не спиняти.
**Готова форма:** відмова за замовчуванням і явний дозвіл поруч із ключами, як `fileStorageConfig` (розбір оточення в пакеті, виклик у host-і).

## Мета

Рішення «це production?» має одного власника — host. Пакет `NODE_ENV` для ключів агентів не читає: без ключів і без дозволу host-а він відмовляє.

**Поза межами:** токени, згода, форма `interaction` (#1309, #754); помилки бібліотеки в stderr (#1315).

## З'ясоване до плану

- **Плагін Nitro під `vite dev` іде.** Проба на Nitro 3.0.261103-rc: з хибним `SIMETRA_APP_ORIGIN` відмова є і від `startup-plugin.ts`, і від `server.ts`; процес далі живе й відповідає 500. Обидва місця потрібні: у production зупиняє плагін. Графи модулів у розробці окремі: `journal.full-mode` видано двічі.
- **Літерал у пакеті, встановленому з npm, не виміряно.** Після блоку це не має значення: у вході `agent-oauth` читання `NODE_ENV` немає.

## Контракт

```ts
export function agentOauthKeys(
  env: Readonly<Record<string, string | undefined>>,
  allow?: { processKeys: boolean }
): AgentOauthKeys | "process"

interface AgentOauthOptions {
  /** `"process"`: the host allows keys made by the process (development only). */
  keys: AgentOauthKeys | "process"
}
```

## Рішення

| # | Рішення | Вплив на спеку |
| --- | --- | --- |
| Р-1358-1 | `keys` — ключі або літерал `"process"`. `undefined` — відмова `agent-oauth.keys-required`, будь-що інше — `keys-invalid`. Обидві — у `refuseBadOptions`, після `origin`, до `Provider`, таймера, подій і запитів. | ADR-0207 п. 6, П4-F §5.4 |
| Р-1358-2 | `agentOauthKeys` без обох змінних дає `"process"` лише за `processKeys === true`, інакше кидає `keys-required`. Так відмова синхронна на старті, а не на першому запиті агента (ядро ліниве), і текст один. Одна змінна без другої — відмова завжди, як тепер. | П4-F §5.4 |
| Р-1358-3 | Production у шаблоні — одна функція `isProduction()` у `config.ts` з літералом `process.env.NODE_ENV`. Її беруть `authSecret`, `start-checks`, `mail-dev` і ключі агентів. | `host-template.md` |
| Р-1358-4 | `hostAgentOauthKeys` зникає. У `config.ts` лишається `agentKeys()` — один виклик `agentOauthKeys(process.env, { processKeys: !isProduction() })`; його беруть перевірка старту й `agent-oauth.ts`. Графи плагіна й SSR збираються окремо, і збірка з `NODE_ENV=development` підставляє в SSR `"development"`; старт такої збірки зупиняє плагін (І-4). | П4-F §5.4 |
| Р-1358-5 | Перевірки старту — одна функція `assertStartable()` у `start-checks.ts`. Плагін після неї видає лише попередження `host.signals-key`: у спільній функції воно йшло б двічі. | `host-template.md` |
| Р-1358-6 | Читання `NODE_ENV` у `src/shell/agent-oauth` забороняє лінт (`no-restricted-properties`, будь-який об'єкт), а не тест, що читає файли. | немає |

Текст відмови зберігає підрядок «are required in production»: наявні випадки e2e не міняються.

## Інтерфейси

- **Дає:** #1309 і #1318 — остаточний контракт `keys`.
- **Бере:** `isCanonicalOrigin` (`simetra/server`), `node:util` `types.isUint8Array`.

## Механізми блоку

| Концепт | Наявний механізм | Запит `orient` | Новий |
| --- | --- | --- | --- |
| дозвіл ключів процесу | `undefined` і `NODE_ENV` у `ephemeralKeys` | `orient agentOauthKeys` | ні: заміна форми |
| перевірки старту | `assertAuthStartable` | `orient assertAuthStartable` | ні: перелік переходить туди |
| канонічне походження | `isCanonicalOrigin` | `orient isCanonicalOrigin` | ні: копія в `appOrigin` зникає |

## Інваріанти безпеки (мутація мусить дати червоний тест)

- **І-1. Ядро без ключів і без дозволу не стартує** за будь-якого `NODE_ENV`: немає змінної, `development`, `production`. Мутація: вважати `undefined` дозволом. Тест пакета.
- **І-2. Розбір оточення без дозволу відмовляє.** Випадки: без `allow`; `processKeys: false`; істинне не-логічне значення. Мутація: `=== true` → перевірка на істинність; повернути `"process"` без дозволу.
- **І-3. Production-збірка без ключів не стартує й без змінної `NODE_ENV`.** Мутація: `isProduction` читає `NODE_ENV` деструктуризацією `process.env` (форму `process.env["NODE_ENV"]` збірник теж підставляє, тож вона еквівалентна). Тест — наявний випадок e2e `security.spec`. Він єдиний гейт літерала: ядро дозвіл host-а вже не перевіряє, тож випадок не послаблювати.
- **І-4. Обидва місця старту мають повний набір перевірок.** Мутації: прибрати виклик ключів з `assertStartable`; прибрати виклик `assertStartable` з плагіна, потім із `server.ts`. Тести — `startup-plugin`, `server-startup`.
- **І-5. Байти тіла `/token` судяться за типом, а не за realm.** `Uint8Array` з іншого контексту `vm` проходить, рядок — відмова. Мутація: повернути `instanceof`.
- **І-6. Лінт-заборона діє.** Негативний випадок на `process.env.NODE_ENV` і `env.NODE_ENV`. Мутація: прибрати правило.

## Глобальні обмеження

- Події, імена змінних і значення ключів не міняються; значень ключів у відмовах немає.
- Сумісності зі старою формою (`keys: undefined`) немає.
- `Guards:` `run-tests unit --filter tier-boundary`, `run-tests unit --filter core-error-source`, `run-tests unit --package template --filter template-tree`, `run-tests unit --package template --filter lint-rules`.

## Задачі

### Задача 0. Якорі, ADR і спека

`orient --plan`, `doc anchors`. ADR-0207 п. 6, П4-F §5.4 і §6, `host-template.md` («Відмови старту», «Сервер авторизації агентів», «Ефемерні ключі»). **Готово:** `doc anchors` і `doc lint` чисті.

### Задача 1. Контракт ключів у пакеті (ризикова: ключі й особа)

`contract.ts`, `key-env.ts`, `keys.ts`, `core.ts`, `provider.ts`, `index.ts`, `request-guard.ts`, лінт пакета, README за потреби. **Готово:** І-1, І-2, І-5, І-6 із червоними мутаціями. **Доказ:** `run-tests unit --filter shell/agent-oauth`, `run-tests unit --filter tier-boundary`. Перелік експортів входу не міняється. Після 0.

### Задача 2. Шаблон: один production, один перелік старту (ризикова: ключі)

`config.ts`, `start-checks.ts`, `startup-plugin.ts`, `server.ts`, `agent-oauth.ts`, `mail-dev.ts`; `app-database.test.ts` за типом. `appOrigin()` судить `isCanonicalOrigin` з `simetra/server`, власна копія через `new URL` зникає. **Готово:** І-3, І-4 із червоними мутаціями; літерал `process.env.NODE_ENV` у `src` шаблону один. **Доказ:** `run-tests unit --package template --filter` для `startup-plugin`, `server-startup`, `config`, `host-events`, `mail`; `run-tests e2e --filter security.spec`. Після 1; один PR, бо контракт і споживач міняються разом.

## Задачі власника

Немає.

## Аудит

Один раунд над 11e00253f: Sonnet «план проти спеки й коду», Opus «безпека й старе покоління» з питаннями хибно-зеленого гейта для інваріантів. Знайдено: 0 blocker, 0 major, 2 minor (`appOrigin` не було в задачі 2; мутація І-3 мала еквівалентну форму), обидві виправлено. Спростованих немає. Уточнено обґрунтування Р-1358-4. Тригера другого раунду й Codex немає.
