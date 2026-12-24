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
  keys: AgentOauthKeys | undefined // undefined: keys of the process, with a warning event
  verifySession(
    headers: Headers
  ): Promise<{ sub: string; is_anonymous: boolean } | null>
  diagnostics?: DiagnosticSink // default: defaultSink of simetra/server
}
export interface AgentOauth {
  /**
   * The paths of the authorization server. Holds every guard of them: the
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
| Р-1308-3 | Адреса клієнта зникає з ядра: її читає лише device flow, а він вимкнений. **Клас відхилення: одне очікування тесту.** У «pins the request to the app origin» `x-forwarded-for` стає `null` замість `10.0.0.7`. Адреса в контракт не повертається: частоту за адресою тримає вхід host-а, стелю анонімних взаємодій — ядро (#454). | П4-F §5.4 «Оточення» |
| Р-1308-4 | Перевірка `resource` на `/token` читає не більше 56 КБ (межа `lib/shared/selective_body.js`). `content-length` понад межу — 413 без читання; потік — 413, щойно межу перейдено, решту скасовано. Лічаться байти потоку. Помилка читання від межі host-а йде далі без змін. Прочитані байти передаються бібліотеці, другого читання немає. | П4-F §5.4 «Шаблон host-а» |
| Р-1308-12 | Увесь захист шляхів сервера авторизації — у `AgentOauth.fetch`; `withAgentOauth` лише маршрутизує й ліниво вантажить. Походження одне — з `createAgentOauth`. **Клас відхилення: форма тесту.** Відмова до бібліотеки доводиться тим, що обробник бібліотеки не викликано, а не тим, що ядро не завантажено. | П4-F §5.4 «Шаблон host-а» |
| Р-1308-5 | `revokeAgentGrant` кличе `checkRequestOrigin` (`simetra/server`) з `Origin` і `Sec-Fetch-Site` запиту та `expectedOrigin: origin` до читання сесії; відмова 403. Рішення `chief-architect`, окремий рядок в ADR і в тілі PR. | П4-F §5.4, §6 |
| Р-1308-13 | Сувора перевірка типу `is_anonymous` у порту токена: далі йдуть лише `false` і `null`, решта — відмова. `isAnonymous` у відповіді порту дає те саме правило, без окремого порівняння. Рішення `chief-architect`; рядок в ADR і в тілі PR. | П4-F §5.4 |
| Р-1308-6 | Журнал — `DiagnosticSink`: `diagnosticEventBase` + `emitDiagnostic`, причина — `causeOf`. Імена `host.agent-oauth-revoke`, `-sweep`, `-ephemeral-keys` і рівні не змінюються. | `host-template.md` «Журнал» |
| Р-1308-7 | Пул — мінімальний структурний тип, а не `PgPoolLike`: той віддає текст, а перевірки аноніма, строку й атомарного вживання стоять на `boolean`, `Date` і `rowCount`. | ADR |
| Р-1308-8 | DDL — файл `schema.sql` в `exports`, а не константа: `db-setup` іде звичайним `node`, а входи `simetra` у воркспейсі — сирий TS, який `node` не резолвить. Крок шаблону читає файл через `createRequire(...).resolve`. | П4-F §5.4 |
| Р-1308-9 | Майбутня зміна таблиць — ідемпотентний оператор у кінці `schema.sql` (`ADD COLUMN IF NOT EXISTS`), а host повторює крок `db:setup` після оновлення пакета. Руйнівна зміна — окреме рішення. Механізму версій немає. #754 таблиць не міняє: йому потрібна лише перевірка членства. | ADR, `host-template.md` |
| Р-1308-10 | `oidc-provider` 9.12.2 і `srvx` 1.0.8 — точні необов'язкові peer і devDependencies `simetra`; у шаблоні лишаються прямими залежностями. | `dependency-monitoring.md` |
| Р-1308-11 | Локальні вирази UUID замінює `UUID_TEXT` з `simetra/model`. Друга перевірка пари Ed25519 лишається: її прибере перенесення розбору ключів сигналів. | немає |

## Інтерфейси

- **Дає:** #1309 і екранам F5 — `AgentInteraction` через `agentOauth()` шаблону. #1309 підміняє мережу CIMD у тестовому процесі (`node:https`, `node:dns`), а не опцією ядра.
- **Бере:** `VerifyAgentToken`, `DiagnosticSink`, `causeOf`, `UUID_TEXT` (T0); `diagnosticEventBase`, `emitDiagnostic`, `defaultSink`, `checkRequestOrigin` (T3).

## Механізми блоку

| Концепт | Наявний механізм | Запит `orient` | Новий |
| --- | --- | --- | --- |
| підшлях T6 з необов'язковим peer | `src/shell/mcp`, `MCP_SDK_PATTERN` | `orient createMcpEntry` | ні |
| подія журналу поза T3 | `emitDiagnostic`, `diagnosticEventBase` | `orient emitDiagnostic` | ні |
| правило походження | `checkRequestOrigin` | `orient checkRequestOrigin` | ні |
| розбір оточення в пакеті | `fileStorageConfig` | `orient fileStorageConfig` | ні |
| файл не-JS в `exports` | стилі `ui/*.css`, `copy` у `tsdown.config.ts` | — | ні |
| читання тіла з межею | `limitBody` шаблону: обгортка потоку для host-а | `orient limitBody` | так, задача 3: межа одного читання в T6, host-код пакет не імпортує |
| структурний тип пула | `PgPoolLike` | `orient PgPoolLike` | так, задача 2; причина — Р-1308-7 |

## Інваріанти безпеки (мутація мусить дати червоний тест)

- **І-1. Клієнт не підставляє адреси й походження.** Мутації: пропустити `x-forwarded-for`; пропустити `forwarded`; повернути читання `x-simetra-client-ip`; перенести закріплення в `withAgentOauth`. Тести кличуть `fetch` напряму.
- **І-2. `/token` не вживає код чи токен до перевірки `resource`.** Тести кличуть `fetch` напряму. Мутації: прибрати перевірку; пропустити запит понад 56 КБ далі замість 413; судити лише за `content-length`. Межі: рівно 56 КБ проходить, на байт більше — 413, потік без `content-length` — 413, менша межа host-а дає 413 host-а.
- **І-3. Чуже походження гранту не відкликає.** Мутації: прибрати перевірку; поставити її після читання сесії. Випадки: чужий `Origin`; без `Origin` і без `Sec-Fetch-Site`. В обох — 403, грант живий, `verifySession` не викликано.
- **І-4. Ядро ліниве й необов'язкове.** Імпорт входу з `dist` без двох peer успішний. Мутація: повернути групу чанка без `includeDependenciesRecursively: false` — вхід статично тягне `oidc-provider`.
- **І-5. Набір захисту не зменшився.** Тести токенів, CSRF, SSRF, ротації, відкликання, закріплення й прибирання переходять без зміни очікувань, крім Р-1308-3 і Р-1308-12. Доказ — порівняння імен тестів до і після.
- **І-6. Production без ключів не стартує.** Мутація: читати ключі лише в `load`.
- **І-8. Сувора перевірка типу `is_anonymous`.** Пул віддає `"t"` і `"true"` — відмова; `false` і `null` проходять. Мутація: повернути попереднє порівняння. Рівень — unit із пулом-підміною.
- **І-7. Секрет не потрапляє в подію.** Наявний тест ефемерних ключів і тест збою мосту.

## Де житимуть тести

| Файл шаблону | Куди |
| --- | --- |
| `agent-oauth-safe-fetch`, `-sweep`, `-cimd.db`, `-flows.db`, `-interaction.db`, `-sweep.db` | `packages/simetra/src/shell/agent-oauth/__tests__/` |
| `agent-oauth-mount` | туди ж; випадок «an over-limit /token body is the entry's 413» лишається в шаблоні |
| `agent-entry.db` | випадки порту токена, гранту й прибирання — у пакет, вхід через `createMcpEntry`; «refuses an agent access token on the signals token route» лишається в шаблоні |
| `agent-entry` | випадок `agentInputHashKey` — у пакет, решта лишається |
| `config` («agentOauthKeys») | у пакет; виклик дістає `env` параметром |
| `host-events` (три події `host.agent-oauth-*`) | у пакет, приймач — `DiagnosticSink`; у шаблоні лишається один випадок: подія ядра доходить до журналу процесу |
| `agent-entry-wiring`, `agent-oauth-lazy`, `server-startup`, `startup-plugin` | лишаються; міняються лише шляхи підмін |
| `agent-oauth-helpers`, `agent-oauth-keys`, `fixtures/cimd` | стенд — `packages/simetra/test/db/agent-oauth-stand.ts` над тегованою базою (зразок `taggedModelDatabase`, `migrateBetterAuth`); фікстури — поряд із тестами |

`simetra` не залежить від `@simetrajs/designer`, тож стенд пакета не бере `createRunDatabase`.

## Глобальні обмеження

- Очікування тестів не змінювати, крім Р-1308-3 і Р-1308-12. Змінюються імпорти, стенд і форма виклику.
- `pg` у виробничому коді `simetra` немає, навіть `import type`. Локальний `oidc-provider.d.ts` не потрапляє в публічні `.d.ts`.
- Заголовки копій `munin-mcp` переходять із файлами; `Modified:` доповнити.
- Вада безпеки, знайдена дорогою, — рядок `lead-server`, не правка й не публічний текст.
- `Guards:` `run-tests unit --filter tier-boundary`, `run-tests unit --filter host-tests-core-guard`, `run-tests unit --filter lint-rules`, `run-tests unit --filter server-sources`.

## Задачі

### Задача 0. Якорі, ADR і спека

`orient --plan`, `doc anchors`. ADR за номером із `doc adr-free` (зараз вільний 0206): Р-1308-1, -5, -7, -9, -13. Поправки П4-F §3, §5.4, §6. **Готово:** `doc anchors` і `doc lint` чисті. Зберегти перелік імен тестів `agent-*`, `config`, `host-events`.

### Задача 1. Підшлях, залежності, лінт-зона

`package.json` (`exports`, `publishConfig`, peer, dev), `tsdown.config.ts`, `eslint.tier-zones.js`, `tier-boundary.test.ts`. Зона: `oidc-provider`, `srvx` і теку `agent-oauth` імпортує лише `src/shell/agent-oauth`; блок `src/shell/mcp` дістає цю заборону, блок `agent-oauth` — заборону SDK MCP. **Готово:** негативні тести зони червоні без правила. **Доказ:** `run-tests unit --filter tier-boundary`. Після 0.

### Задача 2. Перенесення ядра (ризикова: токени й особа)

Файли теки — `git mv`; параметри замість `../config`, `../journal`, `../auth-db`; фабрика; `schema.sql`. Unit-тести переходять тут. Р-1308-13 — окремим комітом після перенесення. **Готово:** перенесені unit-тести зелені, публічні `.d.ts` не згадують `oidc-provider`. **Доказ:** `run-tests unit --filter shell/agent-oauth`. Після 1.

### Задача 3. Межа читання `/token` і адреса клієнта (ризикова: токени)

Р-1308-3, Р-1308-4. **Готово:** мутації І-1 та І-2 червоні. **Доказ:** `run-tests unit --filter mount`. Після 2.

### Задача 4. DB-стенд і DB-тести в пакеті (ризикова: токени, відкликання)

Стенд, перенесені DB-тести, Р-1308-5. База тегована й видаляється також після збою; сторож стека зелений. **Готово:** мутація І-3 червона, імена тестів збігаються. **Доказ:** `run-tests db --filter agent-oauth`. Після 3.

### Задача 5. Зв'язування шаблону

`src/server/agent-oauth.ts`, `server.ts`, `agent-entry.ts`, `config.ts`, `db-setup-steps.mjs`; видалити стару теку й перенесені тести. Відмова старту за ключами лишається при імпорті entry. **Готово:** `git grep "server/agent-oauth/"` у шаблоні порожній; тести І-6 зелені; `db:setup` двічі поспіль проходить на базі стенду. **Доказ:** `run-tests unit --package template --filter agent`, `run-tests db --package e2e --filter agent-entry`. Після 4.

### Задача 6. Пакування

`published-packages.pack.test.ts`: `exports`, файли `dist` і `schema.sql`, peer, імпорт входу без peer і з peer, перелік дозволених імпортів. **Готово:** мутація І-4 червона. **Доказ:** CI `packaging`; локально — лише цей файл після `pnpm build:packages`. Після 5.

### Задача 7. Документи

`host-template.md` (зв'язування, журнал, повтор `db:setup` після оновлення), `dependency-monitoring.md` (шляхи, `ctx.ip`, межа 56 КБ), `THIRD_PARTY_NOTICES`. **Готово:** `doc anchors` і `doc lint` чисті; старих шляхів у `docs/` поза ADR і дослідженнями немає. Після 5.

## Задачі власника

Немає.

## Підсумок аудиту

Ще не проведено.
