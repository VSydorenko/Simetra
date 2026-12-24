# План #1308: ядро сервера авторизації агентів — у пакет `simetra`

**Статус:** чернетка. Приймає `lead-server`; зливає `chief-architect`.
**Приймання:** `chief-architect`: диф прав і токенів (задачі 2–4).
**Якорі:** `main` 96f4f59bc. Незлитого план не потребує. Перед здачею — merge `main`.
**Порядок:** гілка `issue-1308-agent-oauth-core`, один PR `Closes #1308`. Після нього — #1309, #754, #890, #454.
**Перевірки:** локально лише `run-tests … --filter <файл>`. DB-тести пакета — `run-tests db --filter`, шаблону — `run-tests db --package e2e --filter`. Повні рівні, `packaging` і `host-template` — CI. Чужих стеків не спиняти.
**Готова форма:** `simetra/shell/mcp` — окремий вхід T6, необов'язковий точний peer, лінт-зона, тест пакування.

## Мета

Виправлення безпеки ядра доходить до споживача з оновленням пакета. Код живе в `packages/simetra/src/shell/agent-oauth/`, процес лишається в host-і. У шаблоні — зв'язування; стара тека `template/src/server/agent-oauth/` зникає тим самим PR.

**Поза межами:** #754, #890, #454; екрани; профіль `supabase`; спільні помічники лінивого завантаження й транзакції; розбір ключів сигналів.

**Поведінка токенів, згоди, відкликання, ротації й закріплення не змінюється.** Дозволені зміни — лише Р-1308-3, Р-1308-4, Р-1308-5 і Р-1308-13; Р-1308-12 міняє місце захисту, а не його дію.

## Контракт входу

Один підшлях `simetra/shell/agent-oauth` і файл `simetra/shell/agent-oauth/schema.sql`. Імпорт підшляху не вантажить ні `oidc-provider`, ні `srvx`.

```ts
/**
 * What the core needs of a `pg` pool of the auth role; `pg.Pool` fits.
 * The pool must keep the default type parsers of `pg`: the core reads
 * `boolean` as a boolean, `timestamptz` as a `Date` and `jsonb` parsed.
 */
export interface AgentOauthQueryable {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: unknown[]; rowCount: number | null }>
}
export interface AgentOauthPool extends AgentOauthQueryable {
  connect(): Promise<AgentOauthQueryable & { release(): void }>
}

export interface AgentOauthKeys {
  cookieKeys: string[]
  signingKey: { kty: "OKP"; crv: "Ed25519"; x: string; d: string }
}
/** Both variables or neither; throws at start on a bad value, or without them in production. */
export function agentOauthKeys(
  env: Readonly<Record<string, string | undefined>>
): AgentOauthKeys | undefined

export interface AgentOauthOptions {
  origin: string // canonical origin of the application, also the issuer
  pool: AgentOauthPool
  keys: AgentOauthKeys | undefined // undefined: keys of the process with a warning event; refused in production
  verifySession(
    headers: Headers
  ): Promise<{ sub: string; is_anonymous: boolean } | null>
  diagnostics?: DiagnosticSink // default: defaultSink of simetra/server
}
export interface AgentOauth {
  /**
   * The paths of the authorization server, matched exactly; any other path is
   * 404 before the library. Holds every guard of them: the
   * request is pinned to `origin`, client `X-Forwarded-*` and `Forwarded` are
   * dropped, `resource` on /token is checked before the library, 413 over the limit.
   */
  fetch(request: Request): Promise<Response>
  verifyAgentToken(o: { requiresTenant: boolean }): VerifyAgentToken
  interaction(o: { requiresTenant: boolean }): AgentInteraction
  inputHashKey(): Uint8Array // inputHashKey of createMcpEntry
}
/** Loads oidc-provider and srvx, starts the sweep timer. Call once per process. */
export function createAgentOauth(o: AgentOauthOptions): Promise<AgentOauth>

/** Routing only: its paths go to `fetch` of the loaded core, the rest to `inner`. `load` runs on the first such request. */
export function withAgentOauth<Rest extends unknown[]>(
  inner: (request: Request, ...rest: Rest) => Response | Promise<Response>,
  load: () => Promise<Pick<AgentOauth, "fetch">>
): (request: Request, ...rest: Rest) => Promise<Response>

export const AGENT_MCP_PATH: "/mcp"
export function isAgentEntryPath(pathname: string): boolean

/**
 * `interactionDetails`, `submitConsent` and `abortInteraction` work only on the
 * path /agent/connect/<uid>: the interaction cookie is bound to it, so a Server
 * Function never receives it. `listAgentGrants` and `revokeAgentGrant` work on any path.
 */
export interface AgentInteraction {
  interactionDetails(request: Request): Promise<InteractionOutcome<AgentInteractionView>>
  submitConsent(request: Request, input: { tenant?: string | null; csrf: string }): Promise<Response>
  abortInteraction(request: Request, input: { csrf: string }): Promise<Response>
  listAgentGrants(request: Request): Promise<InteractionOutcome<AgentGrantView[]>>
  revokeAgentGrant(request: Request, grantId: string): Promise<InteractionOutcome<void>>
}
// AgentInteractionView, AgentGrantView, InteractionOutcome: fields as today
```

Зв'язування в шаблоні — новий `src/server/agent-oauth.ts`: `agentOauth(): Promise<AgentOauth>`, один екземпляр на процес, невдалий старт не кешується. Його беруть `server.ts`, `agent-entry.ts` і майбутні сторінки згоди.

```ts
// src/server.ts
withAgentEntry(
  withAgentOauth(createStartHandler(defaultStreamHandler), async () =>
    (await import("./server/agent-oauth")).agentOauth()
  )
)
```

**Вимог до entry немає.** Адресу клієнта ядро не читає, а клієнтські `X-Forwarded-*` і `Forwarded` стирає. Межу читання `/token` тримає саме.

## Рішення

| # | Рішення | Спека |
| --- | --- | --- |
| Р-1308-1 | Код — у пакеті T6, процес, пул, ключі й сесія — у host-і. Рішення `chief-architect` в #1308. | П4-F §3, §5.4; новий ADR уточнює ADR-0106 |
| Р-1308-2 | Одна фабрика `createAgentOauth`. `Provider`, адаптер, транспорт CIMD і гачки тестів — внутрішні; тести пакета беруть їх відносним шляхом. Публічної підміни транспорту CIMD немає: вона вимикала б захист від SSRF. | П4-F §3 «Інтерфейси» |
| Р-1308-3 | Адреса клієнта зникає з ядра: її читає лише device flow, а він вимкнений. **Клас відхилення: одне очікування тесту.** У «pins the request to the app origin» `x-forwarded-for` стає `null` замість `10.0.0.7`. Адреса в контракт не повертається: обмеження частоти за адресою — обов'язок входу host-а, стеля анонімних взаємодій — ядра (#454). | П4-F §5.4 «Оточення» |
| Р-1308-4 | Перевірка `resource` на `/token` читає не більше 56 КБ (межа `lib/shared/selective_body.js`). `content-length` понад межу — 413 без читання; потік — 413, щойно межу перейдено, решту скасовано. Лічаться байти потоку. Помилка читання від межі host-а йде далі без змін. Прочитані байти передаються бібліотеці, другого читання немає. | П4-F §5.4 «Шаблон host-а» |
| Р-1308-12 | Увесь захист шляхів сервера авторизації — у `AgentOauth.fetch`; `withAgentOauth` лише маршрутизує й ліниво вантажить. `fetch` сам звіряє шлях тим самим `isAgentOauthPath` і на решту дає 404 до бібліотеки: її маршрутизатор не розрізняє регістру й відкидає кінцевий `/`. Походження одне — з `createAgentOauth`. **Клас відхилення: форма тесту.** Відмова до бібліотеки доводиться тим, що обробник бібліотеки не викликано, а не тим, що ядро не завантажено. | П4-F §5.4 «Шаблон host-а» |
| Р-1308-5 | `revokeAgentGrant` кличе `checkRequestOrigin` (`simetra/server`) з `Origin` і `Sec-Fetch-Site` запиту та `expectedOrigin: origin` до читання сесії; факти складає `requestOriginOf` (`simetra/server`), спільна з вартовим шаблону; відмова 403. Рішення `chief-architect`, окремий рядок в ADR і в тілі PR. | П4-F §5.4, §6 |
| Р-1308-13 | Сувора перевірка типу `is_anonymous` у порту токена: далі йдуть лише `false` і `null`, решта — відмова. `isAnonymous` у відповіді порту дає те саме правило, без окремого порівняння. Рішення `chief-architect`; рядок в ADR і в тілі PR. | П4-F §5.4 |
| Р-1308-14 | `createAgentOauth` відмовляє на старті на хибні `origin` і `keys`, до створення провайдера й таймера; значення не виправляє. `origin` судить `isCanonicalOrigin` — правило `checkRequestOrigin`, віддане з `simetra/server`; `keys` — та сама перевірка значень, що в `agentOauthKeys`. Значень ключів у тексті відмови немає. `keys: undefined` — без змін. Мутації: прибрати перевірку `origin`; прибрати перевірку ключів у фабриці; вставити значення ключа в текст. | П4-F §5.4 «Оточення» |
| Р-1308-6 | Журнал — `DiagnosticSink`: `diagnosticEventBase` + `emitDiagnostic`, причина — `causeOf`. Імена `host.agent-oauth-revoke`, `-sweep`, `-ephemeral-keys` і рівні не змінюються. | `host-template.md` «Журнал» |
| Р-1308-7 | Пул — мінімальний структурний тип, а не `PgPoolLike`: той віддає текст, а перевірки аноніма, строку й атомарного вживання стоять на `boolean`, `Date` і `rowCount`. | ADR |
| Р-1308-8 | DDL — файл `schema.sql` в `exports`, а не константа: `db-setup` іде звичайним `node`, а входи `simetra` у воркспейсі — сирий TS, який `node` не резолвить. Крок шаблону читає файл через `createRequire(...).resolve`. | П4-F §5.4 |
| Р-1308-9 | Майбутня зміна таблиць — ідемпотентний оператор у кінці `schema.sql` (`ADD COLUMN IF NOT EXISTS`), а host повторює крок `db:setup` після оновлення пакета. Руйнівна зміна — окреме рішення. Механізму версій немає. #754 таблиць не міняє. | ADR, `host-template.md` |
| Р-1308-10 | `oidc-provider` 9.12.2 і `srvx` 1.0.8 — точні необов'язкові peer і devDependencies `simetra`; у шаблоні лишаються прямими залежностями. | `dependency-monitoring.md` |
| Р-1308-11 | Локальні вирази UUID замінює `UUID_TEXT` з `simetra/model`. Друга перевірка пари Ed25519 лишається: її прибере перенесення розбору ключів сигналів. | немає |

## Інтерфейси

- **Дає:** #1309 і екранам F5 — `AgentInteraction` через `agentOauth()` шаблону. #1309 підміняє мережу CIMD у тестовому процесі (`node:https`, `node:dns`), а не опцією ядра.
- **Бере:** `VerifyAgentToken`, `DiagnosticSink`, `causeOf`, `UUID_TEXT` (T0); `diagnosticEventBase`, `emitDiagnostic`, `defaultSink`, `checkRequestOrigin`, `requestOriginOf`, `isCanonicalOrigin` (T3).

## Механізми блоку

| Концепт | Наявний механізм | Запит `orient` | Новий |
| --- | --- | --- | --- |
| підшлях T6 з необов'язковим peer | `src/shell/mcp`, `MCP_SDK_PATTERN` | `orient createMcpEntry` | ні |
| подія журналу поза T3 | `emitDiagnostic`, `diagnosticEventBase` | `orient emitDiagnostic` | ні |
| правило походження | `checkRequestOrigin` | `orient checkRequestOrigin` | ні |
| факти походження запиту | `httpOrigin` шаблону | `orient requestOriginOf` | так: `requestOriginOf` у `simetra/server`; ядро host-коду не імпортує, тож копія шаблону зникає |
| розбір оточення в пакеті | `fileStorageConfig` | `orient fileStorageConfig` | ні |
| файл не-JS в `exports` | стилі `ui/*.css`, `copy` у `tsdown.config.ts` | — | ні |
| читання тіла з межею | `limitBody` шаблону: обгортка потоку для host-а | `orient limitBody` | так, задача 4: межа одного читання в T6, host-код пакет не імпортує |
| структурний тип пула | `PgPoolLike` | `orient PgPoolLike` | так, задача 2; причина — Р-1308-7 |

## Інваріанти безпеки (мутація мусить дати червоний тест)

- **І-1. Клієнт не підставляє адреси й походження.** Мутації: пропустити `x-forwarded-for`; пропустити `forwarded`; повернути читання `x-simetra-client-ip`; перенести закріплення в `withAgentOauth`. Тести кличуть `fetch` напряму.
- **І-2. `/token` не вживає код чи токен до перевірки `resource`.** Тести кличуть `fetch` напряму; `/token/` і `/TOKEN` дають 404, обробник бібліотеки не викликано. Мутації: прибрати звірку шляху у `fetch`; прибрати перевірку; пропустити запит понад 56 КБ далі замість 413; судити лише за `content-length`. Межі: рівно 56 КБ проходить, на байт більше — 413, потік без `content-length` — 413, менша межа host-а дає 413 host-а: випадок шаблону судить тіло відмови entry (`command.invalid`, `requestId`). Мутація: ядро ковтає помилку потоку й відповідає саме; її вбиває тест пакета з власною помилкою потоку.
- **І-3. Чуже походження гранту не відкликає.** Мутації: прибрати перевірку; поставити її після читання сесії. Випадки: чужий `Origin`; без `Origin` і без `Sec-Fetch-Site`. В обох — 403, грант живий, `verifySession` не викликано. Усі наявні виклики `revokeAgentGrant`, також негативні, несуть заголовки свого походження і судять статус: 404 — чужий грант, 401 — без сесії. Інакше відмова за походженням сховала б їх. Мутація: прибрати умову `user_id` із запиту.
- **І-4. Ядро ліниве й необов'язкове.** Імпорт входу з `dist` без двох peer успішний. Мутація: вхід імпортує важкий модуль статично — вхід тягне `oidc-provider`.
- **І-5. Набір захисту не зменшився.** Тести токенів, CSRF, SSRF, ротації, відкликання, закріплення й прибирання переходять без зміни очікувань, крім Р-1308-3 і Р-1308-12. Доказ — порівняння імен тестів до і після.
- **І-6. Production без ключів не стартує.** Ядро й саме відмовляє на `keys: undefined` за `NODE_ENV=production` процесу, як сьогодні `agentOauthProvider`. Мутації: прибрати цю відмову (тест пакета); читати ключі лише в `load`; її вбивають `server-startup` і `startup-plugin`.
- **І-8. Сувора перевірка типу `is_anonymous`.** Пул віддає `"t"` і `"true"` — відмова; `false` і `null` проходять. Мутація: повернути попереднє порівняння. Рівень — unit із пулом-підміною.
- **І-7. Секрет не потрапляє в подію.** Тест ефемерних ключів судить події приймача: немає жодного ключа cookie і немає `signingKey.d`. Мутація: покласти `signingKey.d` у подію. Тест збою мосту переходить без змін.

## Де житимуть тести

| Файл шаблону | Куди |
| --- | --- |
| `agent-oauth-safe-fetch`, `-sweep`, `-cimd.db`, `-flows.db`, `-interaction.db`, `-sweep.db` | `packages/simetra/src/shell/agent-oauth/__tests__/` |
| `agent-oauth-mount` | туди ж; випадок «an over-limit /token body is the entry's 413» лишається в шаблоні |
| `agent-entry.db` | увесь файл — у пакет, вхід — `createMcpEntry` без обгортки шаблону. Каталог — синтетична фікстура пакета з одним довідником замість `generated/runtime-catalog.json`; `requestIdOf` дає стенд. Межу `requestId` шаблону вже тримає `agent-entry-wiring` |
| `agent-entry` | випадки `agentInputHashKey` і «the light path constants are the paths the adapter serves» — у пакет, решта лишається |
| `config` («agentOauthKeys») | у пакет; виклик дістає `env` параметром |
| `host-events` (три події `host.agent-oauth-*`) | у пакет, приймач — `DiagnosticSink`; у шаблоні лишається один випадок: подія ядра доходить до журналу процесу |
| «refuses an agent access token on the signals token route» | у пакет: справжній токен агента не є сесією Better Auth, контроль — справжня сесія. У шаблоні — unit-випадок маршруту токенів сигналів: `Authorization: Bearer` без cookie дістає відмову |
| `agent-entry-wiring`, `agent-oauth-lazy`, `server-startup`, `startup-plugin` | лишаються. У `agent-entry-wiring` підміна — обгортка `createAgentOauth` з `simetra/shell/agent-oauth`, що міняє лише `verifyAgentToken`; очікування ті самі. У решти — лише шляхи |
| `agent-oauth-helpers`, `fixtures/cimd` | стенд — `packages/simetra/test/db/agent-oauth-stand.ts` над тегованою базою (зразок `taggedModelDatabase`, `migrateBetterAuth`); фікстури — поряд із тестами. `agent-oauth-keys` лишається в шаблоні для тестів старту, стенд пакета генерує ключі сам |

`simetra` не залежить від `@simetrajs/designer`, тож стенд пакета не бере `createRunDatabase`.

## Глобальні обмеження

- Очікування тестів не змінювати, крім Р-1308-3 і Р-1308-12. Для `-sweep` і `host-events` очікування перекладаються з рядка журналу на запис приймача: `EventName` → `event.name`, `SeverityText` → `event.severity`, `cause.message` → `cause`. Посилити очікування дозволено там, де це названо в інваріантах. Змінюються імпорти, стенд і форма виклику.
- `pg` у виробничому коді `simetra` немає, навіть `import type`. Локальний `oidc-provider.d.ts` не потрапляє в публічні `.d.ts`.
- Заголовки копій `munin-mcp` переходять із файлами; `Modified:` доповнити.
- Вада безпеки, знайдена дорогою, — рядок `lead-server`, не правка й не публічний текст.
- `Guards:` `run-tests unit --filter tier-boundary`, `run-tests unit --filter host-tests-core-guard`, `run-tests unit --filter lint-rules`, `run-tests unit --filter server-sources`, `run-tests unit --filter role-switch`, `run-tests unit --filter skip-boundary`, `run-tests unit --filter event-base-guard`, `run-tests unit --package template --filter template-tree`.

## Задачі

### Задача 0. Якорі, ADR і спека

`orient --plan`, `doc anchors`. ADR за номером із `doc adr-free` (зараз вільний 0207): Р-1308-1, -5, -7, -9, -13. Поправки П4-F §3, §5.4, §6. **Готово:** `doc anchors` і `doc lint` чисті. Зберегти перелік імен тестів `agent-*`, `config`, `host-events`.

### Задача 1. Підшлях, залежності, лінт-зона

`package.json` (`exports`, `publishConfig`, peer, dev), `tsdown.config.ts`, `eslint.tier-zones.js`, `tier-boundary.test.ts`; у `published-packages.pack.test.ts` — перелік `exports`, файли `dist` і `schema.sql`, точні peer. Зона: `oidc-provider`, `srvx` і теку `agent-oauth` імпортує лише `src/shell/agent-oauth`; блок `src/shell/mcp` дістає цю заборону, блок `agent-oauth` — заборону SDK MCP. Чанки з модулями теки `agent-oauth` кладе в `dist/shell/agent-oauth/` функція `outputOptions.chunkFileNames`: типово вони лягають у корінь `dist`, і тест «each tier is self-contained» його відмовляє. Група чанка не годиться: вона виносить у корінь `rolldown-runtime` і додає експорти в `index.js` (перевірено пробою збірки). Важкі модулі вхід бере лише динамічним `import()`. `@modelcontextprotocol/client` 2.4.0 — devDependency `simetra` для стенду. **Готово:** негативні тести зони червоні без правила. **Доказ:** `run-tests unit --filter tier-boundary`. Після 0.

### Задача 2. Ядро в пакеті (ризикова: токени й особа)

Файли теки — у пакет; параметри замість `../config`, `../journal`, `../auth-db`; фабрика; захист у `fetch` (Р-1308-12); `schema.sql`. Unit-тести переходять тут. У `published-packages.pack.test.ts` — імпорт входу без peer і з peer та перелік дозволених імпортів. Локально цей файл іде після `pnpm build:packages`, також після кожної мутації: інакше тест читає старий `dist`. Споживач без peer доводить, що `oidc-provider` і `srvx` не встановлено. Тека шаблону лишається робочою до задачі 5, тож сторож інваріантів є на кожному коміті. Поведінку тут не міняти. **Готово:** перенесені unit-тести зелені, публічні `.d.ts` не згадують `oidc-provider`, мутація І-4 червона. **Доказ:** `run-tests unit --filter shell/agent-oauth`; пакування — той файл локально, повністю — CI. Після 1.

### Задача 3. DB-стенд і DB-тести в пакеті (ризикова: токени, відкликання)

Стенд і перенесені DB-тести доводять тотожність до будь-якої зміни поведінки. База тегована й видаляється також після збою; сторож стека зелений. Локальні типи `oidc-provider.d.ts` мусять бачити обидва `tsconfig` пакета: стенд і тека `src/shell` перевіряються різними. **Готово:** перенесені DB-тести зелені з тими самими іменами. **Доказ:** `run-tests db --filter agent-oauth`. Після 2.

### Задача 4. Дозволені зміни поведінки (ризикова: токени, відкликання)

Р-1308-3, Р-1308-4, Р-1308-5, Р-1308-13 — окремий коміт на кожну. **Готово:** мутації І-1, І-2, І-3, І-8 червоні. **Доказ:** `run-tests unit --filter shell/agent-oauth` і `run-tests db --filter agent-oauth`: випадки «does not burn the token» і «does not consume the code» ідуть над справжньою бібліотекою. Після 3.

### Задача 5. Перемикання шаблону

`src/server/agent-oauth.ts`, `server.ts`, `agent-entry.ts`, `config.ts`, `db-setup-steps.mjs`; видалити стару теку й перенесені тести. Відмова старту за ключами лишається при імпорті entry. **Готово:** `git grep "server/agent-oauth/"` у шаблоні порожній; тести І-6 зелені; порівняння імен тестів із задачі 0 без утрат; новий DB-випадок шаблону `agent-oauth-schema.db.test.ts`: `migrateAgentOauth` двічі поспіль на базі прогону, обидві таблиці є. Повний `db:setup` на спільному стеку не запускати: `simetra roles` там відмовляє (`roles.shared-cluster`). **Доказ:** `run-tests unit --package template --filter agent`, те саме з `--filter server-startup` і `--filter startup-plugin`, `run-tests db --package e2e --filter agent-oauth-schema`. Після 4.

### Задача 6. Документи

`host-template.md` (зв'язування, журнал, повтор `db:setup` після оновлення), `dependency-monitoring.md` (шляхи, `ctx.ip`, межа 56 КБ), `THIRD_PARTY_NOTICES`. **Готово:** `doc anchors` і `doc lint` чисті; старих шляхів у `docs/` поза ADR і дослідженнями немає. Після 5.

## Задачі власника

Немає.

## Підсумок аудиту

Раунд 1, три лінзи: «план проти спеки й коду» (Sonnet), «безпека» (Opus), «чесність гейта» (Sonnet) — 0 blocker, 3 major, 10 minor, усі внесено. Раунд 2 за різницею правок (Opus) — 1 major безпеки: `fetch` мусить сам звіряти точний шлях; внесено в Р-1308-12 та І-2. Обидва major безпеки — в одній зоні, межі `fetch` і маршрутизації; після Р-1308-12 правило діє в одному місці. Codex (підтверджений major у зоні прав) — 0 blocker, 5 major, 1 minor, усі про докази й тести: 5 внесено, 1 спростовано. Спростована: «нове ядро без DB-тестів між задачами 2 і 3» — до задачі 5 його ніхто не запускає, шаблон працює на старій теці. Відкритих blocker і major немає.
