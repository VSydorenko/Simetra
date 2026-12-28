import { randomUUID } from "node:crypto"
import { connect, createServer, type Server, type Socket } from "node:net"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { buildClientCatalog } from "simetra/compiler"
import {
  RIGHTS_JITTER_MS,
  createDataRuntime,
  type DataLogEntry,
  type DataRuntime,
} from "simetra/data"
import {
  SignalAuthRefused,
  createCentrifugoTransport,
} from "simetra/data/centrifugo"
import {
  ZERO_UUID,
  channelTopic,
  parseTopic,
  type DataRequest,
  type SignalError,
  type SignalTransport,
} from "simetra/model"
import {
  createCommandRuntime,
  createDataHandler,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import {
  SignalTokenError,
  createCentrifugoTokens,
  type SignalTokens,
  type SigningKey,
} from "simetra/server/signals"
import {
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  RIGHTS_ADMIN_ID,
  TASK_VIEWER_ID,
  TICKET_READER_ID,
  TICKET_WRITER_ID,
  runTag,
} from "../../../simetra/test/support"
import { nodeExec, runContainers } from "../../../simetra/test/db/external"
import {
  downAllStands,
  startJwksServer,
  startSignalStand,
  type JwksServer,
  type SignalStand,
} from "../../../simetra/test/db/signal-stand"
import { runtimeHandleOf } from "../../../simetra/src/data/runtime/handle"
import { coreInternals } from "../../../simetra/src/data/store/core"
import { REJOIN_JITTER_MS } from "../../../simetra/src/data/store/receiver"
import type { ViewSnapshot } from "../../../simetra/src/data/store/types"
import {
  SIGNAL_POLL_INTERVAL_MS,
  centrifugoConfig,
} from "../tools/signals-config"
import { seedUnderMaintenance } from "./support/db"
import { heldStandConsumer } from "./support/stand-consumer"
import {
  ROLES,
  TICKET,
  assign,
  deltaLine,
  type Env,
  type Org,
  type Person,
  type Pools,
  heldEnv,
  heldLogin,
  seedOrg,
} from "./rights-admin-commands.support"

/**
 * Стенд транспорту й приймача (`docs/architecture/realtime.md` «Приймач», частина B5):
 * рантайм даних справжнього клієнта — `createDataRuntime`
 * над обробником даних розгорнутої цілі — з транспортом
 * `createCentrifugoTransport` до Centrifugo прогону. Токени — як у host-а:
 * `authorizeChannels` на кожен виклик, відмова — `SignalAuthRefused`. Що
 * Centrifugo віддає на розрив, рестарт, втрату стану потоку й відмову
 * токена, і як приймач це перетворює на перечитування чи `purge`, — вирішує
 * справжній сервер, фейк SDK цього не доводить.
 */

const MINUTE = 60_000
// TTL токена каналу за `docs/architecture/realtime.md` «Токени»; короткий токен
// підписано годинником порту так, щоб до `exp` лишалося кілька секунд
const CHANNEL_TTL_MS = 5 * MINUTE
const REFRESH_LEAD_MS = 15_000
// Скільки чекається подія, якої не має бути
const QUIET_MS = 1_000
// Скільки чекається, що відмовлений канал не перепросить токена
const NO_RETRY_MS = 3_000
// Хвиля приєднання — з джитером до 2 с (`REJOIN_JITTER_MS` приймача) плюс
// читання
const CONVERGE_MS = 10_000
// Код розриву HTTP API з повторним з'єднанням (3000–3499): клієнт не скидає
// стану підписок, тож відновлення з історії можливе (3014 скинув би його)
const RECONNECT_CODE = 3100
// Втрата стану потоку (Memory engine): метадані потоку живуть
// `history_meta_ttl`, після них наступна публікація відкриває нову епоху, і
// Centrifugo знімає живу підписку з 2500 «insufficient state»
const SHORT_HISTORY_TTL = "2s"
const SHORT_META_TTL = "4s"
const META_IDLE_MS = 8_000
// Перечитування не за сигналом (такт інтервалу) не мішає лічильникам запитів
const LIMITS = { revalidateIntervalMs: 30 * MINUTE }
// Хвиля першої підписки перечитує й знімок прав: відкликання до неї дало б
// `purge` заміною знімка, а не відмовою токена, яку доводять кейси відкликання
const WAVE_MS = REJOIN_JITTER_MS + QUIET_MS
// Доставка сигналу прав (від повернення `run` до події порту) — тим самим
// шляхом `LISTEN`, що й сигнал змін: менше за такт опитування споживача
const SIGNAL_DELIVERY_BOUND_MS = SIGNAL_POLL_INTERVAL_MS

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Чекає умови не довше `ms`, інакше — помилка з `message`. */
async function until(condition: () => boolean, ms: number, message: string) {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message)
    await sleep(50)
  }
}

/** Ключ Ed25519 у формі JWK порту. */
async function signingKey(kid: string, addedAt: Date): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as {
    privateKey: Parameters<typeof crypto.subtle.exportKey>[1]
  }
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  return {
    kid,
    privateJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d },
    addedAt,
  }
}

/** Подія порту, як її бачить приймач. */
type PortEvent =
  | { type: "signal"; channel: string; data: Record<string, unknown> }
  | { type: "error"; error: SignalError }
  | { type: "subscribed"; channel: string; recovered: boolean }

// Мітка часу отримання події — поза її формою: кейси порівнюють події цілком
const arrivals = new WeakMap<PortEvent, number>()
const logged = (log: PortEvent[], event: PortEvent) => {
  arrivals.set(event, performance.now())
  log.push(event)
}

/**
 * Затримка, яку кейс вмикає (`arm`) і відпускає (`release`); до `arm` і після
 * `release` — прозора. Так кейс лишає один шлях реакції з кількох, що дають
 * той самий наслідок (знімок, відмова каналу змін, відмова каналу прав).
 */
interface Hold {
  arm(): void
  release(): void
  /** Проміс, якого чекає затриманий виклик; `undefined` — не затримано. */
  passed(): Promise<void> | undefined
}

function hold(): Hold {
  let pending: Promise<void> | undefined
  let open = () => {}
  return {
    arm() {
      pending = new Promise((resolve) => {
        open = () => {
          pending = undefined
          resolve()
        }
      })
    },
    release: () => open(),
    passed: () => pending,
  }
}

/** Запит із частиною `rights` — читання знімка прав. */
const readsRights = (request: DataRequest) =>
  request.request.type === "read" &&
  request.request.items.some(
    (item) => (item as { type?: unknown }).type === "rights"
  )

/**
 * Транспорт, що записує кожну подію, яку дістає приймач. `handled` кличеться
 * синхронно після того, як приймач обробив відмову чи приєднання: стан ядра
 * цієї миті не змагається з читанням хвилі. `lostRights` —
 * сигнали каналів прав і користувача губляться до приймача: кейс доводить шлях
 * транспорту (відмову токена), а не реакцію приймача на сигнал прав.
 */
function recorded(
  inner: SignalTransport,
  log: PortEvent[],
  handled: (event: PortEvent) => void,
  lostRights = false
): SignalTransport {
  const lost = (channel: string) => {
    const kind = parseTopic(channel)?.kind
    return lostRights && (kind === "rights" || kind === "user")
  }
  return {
    subscribe: (channels, onSignal, onError) =>
      inner.subscribe(
        channels,
        (channel, payload) => {
          if (lost(channel)) return
          logged(log, {
            type: "signal",
            channel,
            data: payload as Record<string, unknown>,
          })
          onSignal(channel, payload)
        },
        (error) => {
          const event: PortEvent = { type: "error", error }
          logged(log, event)
          onError(error)
          handled(event)
        }
      ),
    onSubscribed: (handler) =>
      inner.onSubscribed((event) => {
        const joined: PortEvent = { type: "subscribed", ...event }
        logged(log, joined)
        handler(event)
        handled(joined)
      }),
    refreshTokens: (channels) => inner.refreshTokens(channels),
    close: () => inner.close(),
  }
}

/** Клієнт одного користувача: рантайм даних, його порт і токени. */
interface Client {
  readonly runtime: DataRuntime
  readonly port: PortEvent[]
  /** Слухачі миті після обробки події приймачем (див. `recorded`). */
  readonly handled: Set<(event: PortEvent) => void>
  /** Канали кожного виклику `getChannelToken`, по порядку. */
  readonly channelCalls: string[]
  readonly requests: DataRequest[]
  /** Мітка `performance.now()` кожного запиту, паралельно `requests`. */
  readonly requestedAt: number[]
  /** Журнал рантайму: метрики приймача йдуть сюди, а не в консоль прогону. */
  readonly journal: DataLogEntry[]
  transport(): SignalTransport
}

/** Утримуваний вигляд картки. */
interface Card {
  current(): ViewSnapshot
  release(): void
}

/**
 * `rightsDelivery` — гейт доставки сигналів прав
 * (`docs/architecture/realtime.md` «Приймач»).
 */
export function describeSignalReceiver(
  options: { rightsDelivery?: boolean } = {}
): void {
  describe("the signal receiver over the Centrifugo transport on the signal stand", () => {
    const target = heldEnv()
    let env: Env
    let a: Org
    let b: Org

    beforeAll(async () => {
      env = await target.open()
      a = await seedOrg(env.owner, {
        writer: [TICKET_WRITER_ID],
        reader: [TICKET_READER_ID],
        refreshed: [TICKET_READER_ID],
        expiring: [TICKET_READER_ID],
        member: [],
      })
      b = await seedOrg(env.owner, {
        writer: [TICKET_WRITER_ID],
        reader: [TICKET_READER_ID],
      })
    }, 180_000)
    afterAll(() => target.close(), 60_000)

    const login = heldLogin(() => env.url)
    let pools: Pools
    beforeAll(async () => {
      pools = await login.open()
    }, 60_000)
    afterAll(() => login.close(), 60_000)

    // Роль входу споживача прогону тієї самої форми, що `simetra_signals`,
    // над групою з грантами outbox з генератора (`grantStandConsumer`)
    const consumer = heldStandConsumer(() => env.url, "rcv")
    let consumerUrl: string
    beforeAll(async () => {
      consumerUrl = await consumer.open()
    }, 60_000)
    afterAll(() => consumer.close(), 60_000)

    const API_KEY = "signal-receiver-api-key"
    let key: SigningKey
    let tokens: SignalTokens
    let jwks: JwksServer
    let stand: SignalStand
    let runtime: CommandRuntime
    let handler: ReturnType<typeof createDataHandler>
    // Конфіг генератора під JWKS прогону; `http_api` — лише щоб тест міг
    // розірвати з'єднання користувача (`disconnect`), решта — як у розгортанні
    const config = (namespace: Record<string, unknown> = {}) => {
      const base = centrifugoConfig({
        projectName: env.model.project.name,
        origin: jwks.origin,
        issuer: jwks.origin,
        jwksUrl: jwks.jwksUrl,
      })
      return {
        ...base,
        channel: {
          ...base.channel,
          namespaces: base.channel.namespaces.map((n) =>
            n.name === "simetra" ? { ...n, ...namespace } : n
          ),
        },
        http_api: { key: API_KEY },
      }
    }
    beforeAll(async () => {
      key = await signingKey("k-rcv", new Date(Date.now() - 120 * MINUTE))
      jwks = await startJwksServer(() => tokens.jwks())
      tokens = await createCentrifugoTokens({
        keys: [key],
        audience: `centrifugo:${env.model.project.name}`,
        issuer: jwks.origin,
      })
      stand = await startSignalStand({
        databaseUrl: consumerUrl,
        notifyUrl: consumerUrl,
        config: config(),
        apiKey: API_KEY,
      })
      runtime = await createCommandRuntime({
        database: fromPgPool(pools.direct),
        catalog: env.catalog,
      })
      handler = createDataHandler(runtime)
    }, 120_000)
    afterAll(async () => {
      try {
        await downAllStands()
      } finally {
        await jwks?.close()
      }
    }, 60_000)

    // Рантайми кейсу: кожен закривається й на падінні, разом зі своїм
    // транспортом
    const open = new Set<DataRuntime>()
    afterEach(() => {
      for (const r of open) r.dispose()
      open.clear()
    })

    const objectId = () =>
      env.catalog.objects.find((o) => o.name === TICKET.name)!.id
    const channelOf = (org: Org) =>
      channelTopic({
        kind: "changes",
        scopeKindId: ORG_KIND_ID,
        scope: org.id,
        object: objectId(),
      })

    // Відмова host-а рівно за реалтайм «Порт каналу (T0)»: `signals.no-user`
    // гранту без користувача й канал поза грантом; решта помилок (мережа, 5xx)
    // — не відмова
    const refusalOf = (error: unknown): never => {
      if (error instanceof SignalTokenError && error.code === "signals.no-user")
        throw new SignalAuthRefused()
      throw error
    }

    // Канали прав, які приймач тримає за знімком особи (`docs/architecture/realtime.md` «Підписки»): скоуп її
    // організації, глобальний і користувача — і без права `read`.
    const rightsChannelsOf = (org: Org, person: Person) => [
      channelTopic({ kind: "rights", scopeKindId: ORG_KIND_ID, scope: org.id }),
      channelTopic({
        kind: "rights",
        scopeKindId: ZERO_UUID,
        scope: ZERO_UUID,
      }),
      channelTopic({ kind: "user", userId: person.user }),
    ]

    /**
     * Рантайм даних особи з транспортом до `url`; `channelPort` — порт
     * токена каналу на n-й виклик (від 0) цього каналу, типово — порт
     * прогону; `lostRights` — див. `recorded`; `rightsReads` — затримка
     * читань знімка прав; `tokenHold` — затримка n-го виклику токена каналу
     * до запиту гранту.
     */
    function client(
      person: Person,
      o: {
        url?: string
        channelPort?: (call: number, channel: string) => SignalTokens
        lostRights?: boolean
        rightsReads?: Hold
        tokenHold?: (call: number, channel: string) => Promise<void> | undefined
      } = {}
    ): Client {
      const port: PortEvent[] = []
      const handled: Client["handled"] = new Set()
      const channelCalls: string[] = []
      const requests: DataRequest[] = []
      const requestedAt: number[] = []
      const journal: DataLogEntry[] = []
      let transport: SignalTransport | undefined
      const data = createDataRuntime({
        catalog: buildClientCatalog(env.catalog, env.model),
        subject: person.session.sub,
        limits: LIMITS,
        log: (entry) => journal.push(entry),
        transport: (request) => {
          requests.push(request)
          requestedAt.push(performance.now())
          const read = () =>
            handler(person.session, request, { inProcess: true })
          const held = readsRights(request)
            ? o.rightsReads?.passed()
            : undefined
          return held === undefined ? read() : held.then(read)
        },
        signals: () => {
          transport = recorded(
            createCentrifugoTransport({
              url: o.url ?? stand.wsUrl,
              getConnectionToken: async () => {
                try {
                  const grant = await runtime.authorizeChannels(
                    person.session,
                    []
                  )
                  return (await tokens.connectionToken(grant)).token
                } catch (error) {
                  return refusalOf(error)
                }
              },
              getChannelToken: async (channel) => {
                const call = channelCalls.filter((c) => c === channel).length
                channelCalls.push(channel)
                const issuer = o.channelPort?.(call, channel) ?? tokens
                const held = o.tokenHold?.(call, channel)
                if (held !== undefined) await held
                let found: string | undefined
                try {
                  const grant = await runtime.authorizeChannels(
                    person.session,
                    [channel]
                  )
                  found = (await issuer.channelTokens(grant)).find(
                    (t) => t.channel === channel
                  )?.token
                } catch (error) {
                  return refusalOf(error)
                }
                if (found === undefined) throw new SignalAuthRefused()
                return found
              },
            }),
            port,
            (event) => {
              for (const listener of handled) listener(event)
            },
            o.lostRights
          )
          return transport
        },
      })
      open.add(data)
      return {
        runtime: data,
        port,
        handled,
        channelCalls,
        requests,
        requestedAt,
        journal,
        transport: () => transport!,
      }
    }

    function card(c: Client, key: string): Card {
      const view = runtimeHandleOf(c.runtime).core.view({
        kind: "card",
        object: `${TICKET.kind}.${TICKET.name}`,
        key,
      })
      const release = view.subscribe(() => {})
      return { current: () => view.getSnapshot(), release }
    }

    const rowOf = (snapshot: ViewSnapshot, key: string) => {
      const row = snapshot.rows.find((r) => r.key === key)
      // Лише варіант зі значеннями: `removed` і `hidden` не несуть ні версії,
      // ні значень
      return row === undefined ||
        row.state === "removed" ||
        row.state === "hidden"
        ? undefined
        : row
    }
    const versionIn = (c: Card, key: string) => rowOf(c.current(), key)?.version

    // Позначка розриву — внутрішній факт сховища, вигляд її не показує. Той
    // самий вираз, що `rowGapMarked` у `core-support.ts` ядра: імпорт того
    // файлу реєструє тут `afterEach` його оракулів. Спільне місце — #1312
    const gapMarked = (c: Client, key: string) =>
      coreInternals(runtimeHandleOf(c.runtime).core)
        .objects.get(`${TICKET.kind}.${TICKET.name}`)
        ?.rows.get(key)?.stale.disconnect !== undefined

    /**
     * Позначка й версія рядка одразу після кожної відмови й приєднання каналу
     * `ch` (чи з'єднання), від цієї миті. Спершу чекає рядка без
     * позначки: її дає й перше завантаження до першого приєднання, а кейс
     * доводить позначку від розриву.
     */
    async function watchGap(c: Client, view: Card, key: string, ch: string) {
      await until(
        () => !gapMarked(c, key),
        CONVERGE_MS,
        `the row ${key} is marked before the gap`
      )
      const seen: {
        type: PortEvent["type"]
        marked: boolean
        version: number | undefined
      }[] = []
      c.handled.add((event) => {
        const channel =
          event.type === "error" ? event.error.channel : event.channel
        if (channel !== undefined && channel !== ch) return
        seen.push({
          type: event.type,
          marked: gapMarked(c, key),
          version: versionIn(view, key),
        })
      })
      return seen
    }

    /**
     * Рядок стояв позначеним від розриву на старій версії й до приєднання
     * включно, а позначку зняло читання, що почалось після приєднання.
     */
    async function expectGapLifted(
      c: Client,
      seen: Awaited<ReturnType<typeof watchGap>>,
      key: string,
      ch: string,
      before: number
    ) {
      await until(
        () => !gapMarked(c, key),
        CONVERGE_MS,
        `the gap mark of ${key} was never lifted`
      )
      expect(seen[0]).toEqual({ type: "error", marked: true, version: before })
      expect(seen.find((e) => e.type === "subscribed")?.marked).toBe(true)
      const joinedAt = arrivals.get(subscribedOf(c, ch)[1]!)!
      expect(c.requestedAt.at(-1)).toBeGreaterThan(joinedAt)
    }

    const subscribedOf = (c: Client, channel: string) =>
      c.port.filter(
        (e): e is Extract<PortEvent, { type: "subscribed" }> =>
          e.type === "subscribed" && e.channel === channel
      )
    const errorsOf = (c: Client) =>
      c.port.flatMap((e) => (e.type === "error" ? [e.error] : []))
    const signalsAbout = (c: Client, id: string, from = 0) =>
      c.port
        .slice(from)
        .filter(
          (e) =>
            e.type === "signal" &&
            (e.data.keys as { id?: string } | undefined)?.id === id
        )

    /** Вигляд готовий, а канал пари — підписаний. */
    async function ready(c: Client, view: Card, key: string, channel: string) {
      await until(
        () => versionIn(view, key) !== undefined,
        CONVERGE_MS,
        `the card of ${key} never loaded: ${JSON.stringify(view.current())}`
      )
      await until(
        () => subscribedOf(c, channel).length > 0,
        CONVERGE_MS,
        `${channel} was never subscribed: ${JSON.stringify(c.port)}`
      )
    }

    const createTicket = async (person: Person, org: Org) => {
      const id = randomUUID()
      const { operations } = await runtime.run(person.session, {
        action: "create",
        object: TICKET,
        id,
        values: { description: "Ticket", org: org.id },
      })
      return { id, version: operations[0]!.row!.version as number }
    }
    const updateTicket = async (
      person: Person,
      ticket: { id: string; version: number },
      description: string
    ) => {
      const { operations } = await runtime.run(person.session, {
        action: "update",
        object: TICKET,
        id: ticket.id,
        expectedVersion: ticket.version,
        values: { description },
      })
      return { id: ticket.id, version: operations[0]!.row!.version as number }
    }
    const revoke = (assignment: string) =>
      seedUnderMaintenance(env.owner, async () => {
        await env.owner.query(
          "DELETE FROM public.org_role_assignments WHERE id = $1",
          [assignment]
        )
      })

    it("a signal reaches the reader of its scope exactly once, the reader of another scope gets no signal and sends no request", async () => {
      const inA = client(a.people.reader!)
      const inB = client(b.people.reader!)
      const ticketA = await createTicket(a.people.writer!, a)
      const ticketB = await createTicket(b.people.writer!, b)
      const cardA = card(inA, ticketA.id)
      const cardB = card(inB, ticketB.id)
      await ready(inA, cardA, ticketA.id, channelOf(a))
      await ready(inB, cardB, ticketB.id, channelOf(b))
      // Хвиля першої підписки ще може читати: лічильники — після неї
      await sleep(WAVE_MS)
      const requestsB = inB.requests.length
      const portB = inB.port.length
      const portA = inA.port.length

      const changed = await updateTicket(a.people.writer!, ticketA, "changed")
      await until(
        () => versionIn(cardA, ticketA.id) === changed.version,
        CONVERGE_MS,
        "the reader of A never saw the change"
      )
      expect(rowOf(cardA.current(), ticketA.id)?.values.description).toBe(
        "changed"
      )
      await sleep(QUIET_MS)
      const delivered = signalsAbout(inA, ticketA.id, portA)
      expect(delivered).toHaveLength(1)
      expect(delivered[0]).toMatchObject({
        channel: channelOf(a),
        data: { op: "update", row_ver: changed.version },
      })
      expect(inB.port.slice(portB)).toEqual([])
      expect(inB.requests).toHaveLength(requestsB)
      expect(
        inB.port.some((e) => e.type === "signal" && e.channel === channelOf(a))
      ).toBe(false)
    }, 60_000)

    it("a member without a read right: the receiver asks only the tokens of its rights channels, no change channel, and the grant gives none", async () => {
      const member = a.people.member!
      const ticket = await createTicket(a.people.writer!, a)
      const c = client(member)
      card(c, ticket.id)
      await until(
        () => runtimeHandleOf(c.runtime).core.rights() !== undefined,
        CONVERGE_MS,
        "the rights snapshot never arrived"
      )
      await sleep(QUIET_MS)
      // Учасник без `read` тримає канали прав свого скоупу, глобальний і
      // користувача (`docs/architecture/realtime.md` «Підписки»): права в скоупі можуть з'явитись; каналу змін — ні.
      const rights = rightsChannelsOf(a, member)
      expect(c.channelCalls).toEqual(rights)
      expect(
        c.port
          .filter((e) => e.type === "subscribed")
          .map((e) => (e as { channel: string }).channel)
          .sort()
      ).toEqual([...rights].sort())
      const grant = await runtime.authorizeChannels(member.session, [
        channelOf(a),
      ])
      expect(grant.channels).toEqual([])
      expect(await tokens.channelTokens(grant)).toEqual([])
    }, 60_000)

    it("a short disconnect with history: onSubscribed again with recovered: true, the missed signal reaches the receiver after it", async () => {
      const reader = a.people.reader!
      const ticket = await createTicket(a.people.writer!, a)
      const c = client(reader)
      const view = card(c, ticket.id)
      await ready(c, view, ticket.id, channelOf(a))
      const response = await fetch(`${stand.httpUrl}/api/disconnect`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": API_KEY },
        body: JSON.stringify({
          user: reader.user,
          disconnect: { code: RECONNECT_CODE, reason: "test gap" },
        }),
      })
      expect(await response.json()).toEqual({ result: {} })
      const changed = await updateTicket(a.people.writer!, ticket, "in the gap")
      // «Пропущено» — факт, а не припущення про вікно `minReconnectDelay`:
      // публікація вже в історії каналу, а повторної підписки ще немає, тож
      // наживо клієнт її не отримав. Інакше кейс червоний — живе доставлення
      // теж дало б `recovered: true`
      const deadline = Date.now() + CONVERGE_MS
      for (;;) {
        const published = (await stand.history(channelOf(a))).some(
          (p) =>
            (p.data.keys as { id?: string } | undefined)?.id === ticket.id &&
            p.data.row_ver === changed.version
        )
        if (published) break
        if (Date.now() > deadline)
          throw new Error("the change never reached the channel history")
        await sleep(20)
      }
      expect(
        subscribedOf(c, channelOf(a)),
        "the client resubscribed before the change was published: the gap missed nothing"
      ).toHaveLength(1)
      expect(signalsAbout(c, ticket.id)).toEqual([])
      await until(
        () => subscribedOf(c, channelOf(a)).length >= 2,
        CONVERGE_MS,
        `no resubscribe after the gap: ${JSON.stringify(c.port)}`
      )
      const resumed = c.port.indexOf(subscribedOf(c, channelOf(a))[1]!)
      expect(c.port[resumed]).toEqual({
        type: "subscribed",
        channel: channelOf(a),
        recovered: true,
      })
      // Розрив дійшов до приймача раніше за повторну підписку — без каналу
      expect(c.port.slice(0, resumed)).toContainEqual({
        type: "error",
        error: { kind: "transport" },
      })
      await until(
        () => signalsAbout(c, ticket.id, resumed).length > 0,
        CONVERGE_MS,
        "the missed signal never reached the receiver"
      )
      expect(signalsAbout(c, ticket.id)).toHaveLength(1)
      await until(
        () => versionIn(view, ticket.id) === changed.version,
        CONVERGE_MS,
        "the card never showed the change of the gap"
      )
    }, 60_000)

    it("a short disconnect with 50 changes of 50 rows: onSubscribed again with recovered: true, all 50 signals reach the receiver, every card shows its new version and no row stays marked", async () => {
      const COUNT = 50
      const reader = a.people.reader!
      const tickets: { id: string; version: number }[] = []
      for (let i = 0; i < COUNT; i++)
        tickets.push(await createTicket(a.people.writer!, a))
      // Розрив керований: клієнт ходить через TCP-прокси стенда, який можна
      // закрити на час 50 змін і відкрити знову. Серверний `disconnect` дає
      // повторне з'єднання за ~півсекунди — раніше, ніж встигають 50 змін
      const target = new URL(stand.wsUrl)
      const sockets = new Set<Socket>()
      const proxy: Server = createServer((inbound) => {
        const upstream = connect(Number(target.port), target.hostname)
        for (const socket of [inbound, upstream]) {
          sockets.add(socket)
          socket.on("close", () => sockets.delete(socket))
          socket.on("error", () => socket.destroy())
        }
        inbound.pipe(upstream)
        upstream.pipe(inbound)
      })
      const listen = (port: number) =>
        new Promise<void>((resolve, reject) => {
          proxy.once("error", reject)
          proxy.listen(port, "127.0.0.1", () => resolve())
        })
      await listen(0)
      const proxyPort = (proxy.address() as { port: number }).port
      try {
        const c = client(reader, {
          url: `ws://127.0.0.1:${proxyPort}${target.pathname}`,
        })
        const views = tickets.map((t) => card(c, t.id))
        for (let i = 0; i < COUNT; i++)
          await ready(c, views[i]!, tickets[i]!.id, channelOf(a))
        await sleep(WAVE_MS)
        // `close` чекає на всі з'єднання, тож їх рвуть до очікування
        const closed = new Promise<void>((resolve) =>
          proxy.close(() => resolve())
        )
        for (const socket of sockets) socket.destroy()
        await closed
        await until(
          () => c.port.some((e) => e.type === "error"),
          CONVERGE_MS,
          "the receiver never saw the connection cut"
        )
        expect(tickets.filter((t) => !gapMarked(c, t.id))).toEqual([])
        const changed = await Promise.all(
          tickets.map((t) => updateTicket(a.people.writer!, t, "in the gap"))
        )
        // Передумова: усі 50 публікацій уже в історії каналу, а повторної
        // підписки ще немає — наживо клієнт їх не отримав
        const deadline = Date.now() + CONVERGE_MS
        for (;;) {
          const history = await stand.history(channelOf(a), 200)
          const missing = changed.filter(
            (ch) =>
              !history.some(
                (p) =>
                  (p.data.keys as { id?: string } | undefined)?.id === ch.id &&
                  p.data.row_ver === ch.version
              )
          )
          if (missing.length === 0) break
          if (Date.now() > deadline)
            throw new Error(
              `${missing.length} of ${COUNT} changes never reached the channel history`
            )
          await sleep(20)
        }
        expect(
          subscribedOf(c, channelOf(a)),
          "the client resubscribed before the 50 changes were published: the gap missed nothing"
        ).toHaveLength(1)
        expect(tickets.flatMap((t) => signalsAbout(c, t.id))).toEqual([])
        await listen(proxyPort)
        await until(
          () => subscribedOf(c, channelOf(a)).length >= 2,
          30_000,
          `no resubscribe after the gap: ${JSON.stringify(c.port)}`
        )
        const resumed = c.port.indexOf(subscribedOf(c, channelOf(a))[1]!)
        // Шар адаптера: відновлення з історії й усі 50 публікацій у порту
        expect(c.port[resumed]).toEqual({
          type: "subscribed",
          channel: channelOf(a),
          recovered: true,
        })
        await until(
          () => tickets.every((t) => signalsAbout(c, t.id, resumed).length > 0),
          CONVERGE_MS,
          "not every missed signal reached the receiver"
        )
        for (const t of tickets) expect(signalsAbout(c, t.id)).toHaveLength(1)
        // Шар сховища: свіжість не залежить від `recovered` (ядро ставиться до
        // true як до false, #328) — після приєднання й першої хвилі жоден
        // рядок не позначений, а кожна картка показує нову версію
        await until(
          () =>
            changed.every(
              (ch, i) =>
                versionIn(views[i]!, ch.id) === ch.version &&
                !gapMarked(c, ch.id)
            ),
          CONVERGE_MS + WAVE_MS,
          "a card never showed the change of the gap fresh"
        )
        for (let i = 0; i < COUNT; i++)
          expect(
            rowOf(views[i]!.current(), changed[i]!.id)?.values.description
          ).toBe("in the gap")
      } finally {
        proxy.close()
        for (const socket of sockets) socket.destroy()
      }
    }, 120_000)

    it("a channel token refused after the right is revoked (explicit refreshTokens): auth for the channel, the pair purged, no new token request", async () => {
      const person = a.people.refreshed!
      const ticket = await createTicket(a.people.writer!, a)
      const c = client(person, { lostRights: true })
      const view = card(c, ticket.id)
      await ready(c, view, ticket.id, channelOf(a))
      await sleep(WAVE_MS)
      await revoke(a.assignments[`refreshed:${TICKET_READER_ID}`]!)
      const before = c.channelCalls.length
      await c.transport().refreshTokens()
      await until(
        () =>
          errorsOf(c).some(
            (e) => e.kind === "auth" && e.channel === channelOf(a)
          ),
        CONVERGE_MS,
        `no auth refusal of the channel: ${JSON.stringify(c.port)}`
      )
      // `refreshTokens()` без переліку поновлює кожен утримуваний канал: канали
      // прав і канал змін; відмовляє лише канал змін.
      const refreshed = [...rightsChannelsOf(a, person), channelOf(a)]
      expect(c.channelCalls.slice(before)).toEqual(refreshed)
      await until(
        () => rowOf(view.current(), ticket.id) === undefined,
        CONVERGE_MS,
        `the pair was not purged: ${JSON.stringify(view.current())}`
      )
      expect(view.current()).toMatchObject({
        status: "purged",
        reason: "access-changed",
      })
      await sleep(NO_RETRY_MS)
      expect(c.channelCalls.slice(before)).toEqual(refreshed)
    }, 60_000)

    it("the SDK's own channel token refresh by ttl after the right is revoked: auth for the channel and the pair purged", async () => {
      const person = a.people.expiring!
      const ticket = await createTicket(a.people.writer!, a)
      // Перший токен каналу спливає за кілька секунд: SDK сам поновлює його
      // за `ttl` відповіді підписки, без `refreshTokens`
      const short = await createCentrifugoTokens({
        keys: [key],
        audience: `centrifugo:${env.model.project.name}`,
        issuer: jwks.origin,
        now: () => new Date(Date.now() - CHANNEL_TTL_MS + REFRESH_LEAD_MS),
      })
      // Короткий токен — лише першому токену каналу змін; сигнали прав
      // загублено, тож поновлює лише сам SDK (сигнал користувача поновив би всі
      // токени раніше, реалтайм «Токени»).
      const c = client(person, {
        channelPort: (call, channel) =>
          call === 0 && channel === channelOf(a) ? short : tokens,
        lostRights: true,
      })
      const view = card(c, ticket.id)
      await ready(c, view, ticket.id, channelOf(a))
      await sleep(WAVE_MS)
      await revoke(a.assignments[`expiring:${TICKET_READER_ID}`]!)
      await until(
        () =>
          errorsOf(c).some(
            (e) => e.kind === "auth" && e.channel === channelOf(a)
          ),
        REFRESH_LEAD_MS + CONVERGE_MS,
        `the SDK refresh was never refused: ${JSON.stringify(c.port)}`
      )
      // Відмову дало саме поновлення SDK: другий виклик токена того самого каналу
      expect(c.channelCalls).toEqual([
        ...rightsChannelsOf(a, person),
        channelOf(a),
        channelOf(a),
      ])
      await until(
        () => rowOf(view.current(), ticket.id) === undefined,
        CONVERGE_MS,
        `the pair was not purged: ${JSON.stringify(view.current())}`
      )
      expect(view.current()).toMatchObject({
        status: "purged",
        reason: "access-changed",
      })
    }, 60_000)

    it("a restart of Centrifugo: onSubscribed again with recovered: false, and the re-read shows the change made while it was down", async () => {
      const ticket = await createTicket(a.people.writer!, a)
      const c = client(a.people.reader!)
      const view = card(c, ticket.id)
      await ready(c, view, ticket.id, channelOf(a))
      let changed: { id: string; version: number } | undefined
      const gap = await watchGap(c, view, ticket.id, channelOf(a))
      await stand.restart(async () => {
        changed = await updateTicket(a.people.writer!, ticket, "while down")
      })
      await until(
        () => subscribedOf(c, channelOf(a)).length >= 2,
        30_000,
        `no resubscribe after the restart: ${JSON.stringify(c.port)}`
      )
      expect(subscribedOf(c, channelOf(a))[1]).toEqual({
        type: "subscribed",
        channel: channelOf(a),
        recovered: false,
      })
      expect(errorsOf(c)).toContainEqual({ kind: "transport" })
      await until(
        () => versionIn(view, ticket.id) === changed!.version,
        CONVERGE_MS,
        `the re-read never showed the change: ${JSON.stringify(view.current())}`
      )
      expect(rowOf(view.current(), ticket.id)?.values.description).toBe(
        "while down"
      )
      // Значення може принести й читання, що стартувало до приєднання: позначку
      // розриву знімає лише перше читання після нього (`realtime.md` «Свіжість після розриву»)
      await expectGapLifted(c, gap, ticket.id, channelOf(a), ticket.version)
    }, 90_000)

    // Втрата на живому з'єднанні (передумова правила епох, `realtime.md` «Свіжість після розриву»): у Memory
    // engine одного вузла публікація потоку завжди доходить до хаба, тож
    // відтворюється лише втрата стану потоку — метадані спливли, наступна
    // публікація відкрила нову епоху й не дійшла. Окремий контейнер прогону
    // з конфігом генератора, де скорочено лише TTL історії простору
    // `simetra`; основний стенд на цей час зупинено — два споживачі одного
    // outbox ділили б його рядки
    it("a lost stream state on a live connection: 2500 gives transport for the channel and onSubscribed with recovered: false; the row is marked until the first read after the join", async () => {
      const ticket = await createTicket(a.people.writer!, a)
      await stand.stop()
      let gapStand: SignalStand | undefined
      try {
        gapStand = await startSignalStand({
          databaseUrl: consumerUrl,
          notifyUrl: consumerUrl,
          config: config({
            history_ttl: SHORT_HISTORY_TTL,
            history_meta_ttl: SHORT_META_TTL,
          }),
          apiKey: API_KEY,
        })
        const c = client(a.people.reader!, { url: gapStand.wsUrl })
        const view = card(c, ticket.id)
        await ready(c, view, ticket.id, channelOf(a))
        await sleep(META_IDLE_MS)
        const from = c.port.length
        const gap = await watchGap(c, view, ticket.id, channelOf(a))
        const changed = await updateTicket(a.people.writer!, ticket, "lost")
        await until(
          () => subscribedOf(c, channelOf(a)).length >= 2,
          CONVERGE_MS,
          `no resubscribe after the lost state: ${JSON.stringify(c.port)}`
        )
        // З'єднання живе: розрив — лише каналу, сигнал зміни не дійшов
        expect(c.port.slice(from)).toEqual([
          {
            type: "error",
            error: { kind: "transport", channel: channelOf(a) },
          },
          { type: "subscribed", channel: channelOf(a), recovered: false },
        ])
        await until(
          () => versionIn(view, ticket.id) === changed.version,
          CONVERGE_MS,
          `the read after the join never came: ${JSON.stringify(view.current())}`
        )
        // Позначка — від 2500, а не з першого завантаження вигляду
        await expectGapLifted(c, gap, ticket.id, channelOf(a), ticket.version)
        expect(rowOf(view.current(), ticket.id)).toMatchObject({
          version: changed.version,
          values: { description: "lost" },
        })
        expect(signalsAbout(c, ticket.id)).toEqual([])
      } finally {
        for (const r of open) r.dispose()
        open.clear()
        try {
          await gapStand?.down()
        } finally {
          await stand.start()
        }
      }
      // Контейнер кейсу прибрано, лишився тільки основний стенд прогону
      const left = (await runContainers(nodeExec)).filter(
        (container) => container.tag === runTag()
      )
      expect(left.map((container) => container.name)).toEqual([stand.name])
    }, 120_000)

    // Гейт доставки сигналів прав: сигнал прав, а не канал змін, веде
    // приймач до перечитування знімка, поновлення токенів і `purge`. Що
    // Centrifugo доставляє сигнал прав лише підписнику свого каналу й
    // відмовляє токен каналу прав після виходу зі скоупу — вирішує справжній
    // сервер; фейк SDK цього не доводить.
    if (options.rightsDelivery)
      describe("rights signals", () => {
        let c: Org
        let d: Org
        let role: { id: string; version: number }
        beforeAll(async () => {
          c = await seedOrg(env.owner, {
            // Видає роль читача квитків: лише з `RightsAdmin` команда
            // відмовляє `command.forbidden` (права квитків поза його ролями)
            admin: [ORG_ADMIN_ID, RIGHTS_ADMIN_ID],
            writer: [TICKET_WRITER_ID],
            reader: [TICKET_READER_ID],
            candidate: [],
            gone: [TICKET_READER_ID],
            refused: [TICKET_READER_ID],
            revoked: [TICKET_READER_ID],
          })
          d = await seedOrg(env.owner, {
            writer: [TICKET_WRITER_ID],
            reader: [TICKET_READER_ID],
          })
          // Роль скоупу, чию позначку видалення кейс змінює командою
          const id = randomUUID()
          const { operations } = await runtime.run(c.people.admin!.session, {
            action: "create",
            object: ROLES,
            id,
            values: {
              description: "Roles",
              org: c.id,
              archetype: TASK_VIEWER_ID,
            },
            tabularSections: { delta: [deltaLine("allow")] },
          })
          role = { id, version: operations[0]!.row!.version as number }
        }, 60_000)

        const ticketsOf = (org: Org) => channelOf(org)
        const rightsOf = (org: Org) =>
          channelTopic({
            kind: "rights",
            scopeKindId: ORG_KIND_ID,
            scope: org.id,
          })
        const userOf = (person: Person) =>
          channelTopic({ kind: "user", userId: person.user })
        const rightsReadsOf = (x: Client, from: number) =>
          x.requests
            .map((r, i) => ({ r, at: x.requestedAt[i]! }))
            .slice(from)
            .filter(({ r }) => readsRights(r))
        const authOf = (x: Client, channel: string) =>
          errorsOf(x).some((e) => e.kind === "auth" && e.channel === channel)
        const snapshotOf = (x: Client) =>
          runtimeHandleOf(x.runtime).core.rights()
        const scopesOf = (x: Client) =>
          snapshotOf(x)?.snapshot.scopeSets.map((s) => s.scope) ?? []
        // Вихід зі скоупу: призначення й членство одним оператором (тригер
        // бачить користувача рядка членства) — сигнал каналу користувача
        const leave = (org: Org, person: Person) =>
          seedUnderMaintenance(env.owner, async () => {
            await env.owner.query(
              "WITH gone AS (DELETE FROM public.org_role_assignments WHERE subject = $1 RETURNING 1) DELETE FROM public.org_member WHERE id = $1",
              [person.member]
            )
          })
        // Від повернення `run` до події порту, як у гейті доставки змін
        // (`signal-delivery.support.ts`): подія раніше за повернення — нуль
        const delivery = (event: PortEvent, committed: number) =>
          Math.max(0, arrivals.get(event)! - committed)

        /** Особа з карткою квитка свого скоупу, канали якої вже підписано. */
        async function holding(
          person: Person,
          org: Org,
          o: Parameters<typeof client>[1] = {}
        ) {
          const x = client(person, o)
          const ticket = await createTicket(org.people.writer!, org)
          const view = card(x, ticket.id)
          await ready(x, view, ticket.id, ticketsOf(org))
          await until(
            () =>
              [rightsOf(org), userOf(person)].every(
                (ch) => subscribedOf(x, ch).length > 0
              ),
            CONVERGE_MS,
            `the rights channels were never subscribed: ${JSON.stringify(x.port)}`
          )
          // Хвиля першої підписки ще може читати: лічильники — після неї
          await sleep(WAVE_MS)
          return { x, ticket, view }
        }

        it("a change of a scope role reaches the rights channel of its scope exactly once and starts a snapshot read within the jitter; the reader of another scope gets nothing and sends no request", async () => {
          const inC = await holding(c.people.reader!, c)
          const inD = await holding(d.people.reader!, d)
          const portC = inC.x.port.length
          const requestsC = inC.x.requests.length
          const portD = inD.x.port.length
          const requestsD = inD.x.requests.length
          // Рантайм — у процесі тесту: джитер вимоги 0 дає межі реакції запас
          // на все вікно джитера, а не на частку `QUIET_MS`
          const random = vi.spyOn(Math, "random").mockReturnValue(0)
          let committed: number
          try {
            await runtime.run(c.people.admin!.session, {
              action: "markDeletion",
              object: ROLES,
              id: role.id,
              expectedVersion: role.version,
              mark: true,
            })
            committed = performance.now()
            await until(
              () => rightsReadsOf(inC.x, requestsC).length > 0,
              CONVERGE_MS + RIGHTS_JITTER_MS,
              `the reader of C never read the snapshot: ${JSON.stringify(inC.x.port.slice(portC))}`
            )
          } finally {
            random.mockRestore()
          }
          // Строк вимоги — у вікні джитера; далі тиша обох клієнтів
          await sleep(RIGHTS_JITTER_MS + QUIET_MS)
          const delivered = inC.x.port.slice(portC)
          expect(delivered).toMatchObject([
            {
              type: "signal",
              channel: rightsOf(c),
              data: { op: "rights" },
            },
          ])
          const [read, ...more] = rightsReadsOf(inC.x, requestsC)
          expect(more).toEqual([])
          const signalAt = arrivals.get(delivered[0]!)!
          expect(read!.at - signalAt).toBeLessThan(RIGHTS_JITTER_MS + QUIET_MS)
          expect(delivery(delivered[0]!, committed)).toBeLessThan(
            SIGNAL_DELIVERY_BOUND_MS
          )
          expect(inD.x.port.slice(portD)).toEqual([])
          expect(inD.x.requests).toHaveLength(requestsD)
        }, 60_000)

        it("an assignment by a command reaches the user channel of its subject only: the read at the requirement refreshes the channel tokens once and the new snapshot joins the change channel", async () => {
          const candidate = c.people.candidate!
          const x = client(candidate)
          const ticket = await createTicket(c.people.writer!, c)
          card(x, ticket.id)
          await until(
            () =>
              rightsChannelsOf(c, candidate).every(
                (ch) => subscribedOf(x, ch).length > 0
              ),
            CONVERGE_MS,
            `the rights channels were never subscribed: ${JSON.stringify(x.port)}`
          )
          const other = await holding(c.people.reader!, c)
          await sleep(WAVE_MS)
          const port = x.port.length
          const calls = x.channelCalls.length
          const otherPort = other.x.port.length

          await runtime.run(
            c.people.admin!.session,
            assign(c.id, candidate.member, { archetype: TICKET_READER_ID })
          )
          const committed = performance.now()
          await until(
            () => subscribedOf(x, ticketsOf(c)).length > 0,
            CONVERGE_MS + RIGHTS_JITTER_MS,
            `the change channel was never joined: ${JSON.stringify(x.port.slice(port))}`
          )
          await sleep(QUIET_MS)
          const signals = x.port.slice(port).filter((e) => e.type === "signal")
          expect(signals).toMatchObject([
            { channel: userOf(candidate), data: { op: "rights" } },
          ])
          expect(delivery(signals[0]!, committed)).toBeLessThan(
            SIGNAL_DELIVERY_BOUND_MS
          )
          // Поновлення — один раз, у старті читання знімка (реалтайм «Токени»):
          // кожен утримуваний канал прав; далі — приєднання каналу змін за
          // новим знімком
          expect(x.channelCalls.slice(calls)).toEqual([
            ...rightsChannelsOf(c, candidate),
            ticketsOf(c),
          ])
          expect(
            other.x.port.slice(otherPort).filter((e) => e.type === "signal")
          ).toEqual([])
        }, 60_000)

        // `docs/architecture/client-data.md` «Сховища, власність рядка й версія» («Втрата доступу»): рядки скоупу прибирає заміна знімка — без `resume()`
        // хоста. Поновлення токенів затримано, тож відмови каналів у кейсі
        // немає і `purge` дає лише знімок
        it("a membership deleted under a live subscription: the user signal re-reads the snapshot and the rows of the scope go without resume()", async () => {
          const person = c.people.gone!
          const tokens = hold()
          const { x, ticket, view } = await holding(person, c, {
            tokenHold: (call) => (call > 0 ? tokens.passed() : undefined),
          })
          tokens.arm()
          const port = x.port.length
          try {
            await leave(c, person)
            await until(
              () => !scopesOf(x).includes(c.id),
              CONVERGE_MS + RIGHTS_JITTER_MS,
              `the snapshot was never re-read: ${JSON.stringify(x.port)}`
            )
            // Знімок перечитав саме сигнал користувача (реалтайм «Сигнали
            // прав»: вихід зі скоупу)
            expect(
              x.port.slice(port).filter((e) => e.type === "signal")
            ).toMatchObject([
              { channel: userOf(person), data: { op: "rights" } },
            ])
            await until(
              () => rowOf(view.current(), ticket.id) === undefined,
              CONVERGE_MS,
              `the rows of the scope stayed: ${JSON.stringify(view.current())}`
            )
            expect(view.current()).toMatchObject({
              status: "purged",
              reason: "access-changed",
            })
            expect(errorsOf(x).filter((e) => e.kind === "auth")).toEqual([])
          } finally {
            tokens.release()
          }
        }, 60_000)

        // Відмова токена каналу прав скоупу (`realtime.md` «Відмова й розрив»): `purge` пар скоупу. Читання
        // знімка й поновлення токена каналу змін затримано — інший шлях
        // `purge` у кейсі не відкривається
        it("the token of a scope rights channel refused after the membership is deleted: auth for the rights channel and the pairs of the scope purged before the snapshot", async () => {
          const person = c.people.refused!
          const reads = hold()
          const changes = hold()
          const { x, ticket, view } = await holding(person, c, {
            rightsReads: reads,
            tokenHold: (call, channel) =>
              call > 0 && channel === ticketsOf(c)
                ? changes.passed()
                : undefined,
          })
          const before = snapshotOf(x)
          reads.arm()
          changes.arm()
          try {
            await leave(c, person)
            await until(
              () => authOf(x, rightsOf(c)),
              CONVERGE_MS + RIGHTS_JITTER_MS,
              `the rights channel was never refused: ${JSON.stringify(x.port)}`
            )
            await until(
              () => rowOf(view.current(), ticket.id) === undefined,
              CONVERGE_MS,
              `the pair was not purged: ${JSON.stringify(view.current())}`
            )
            expect(view.current()).toMatchObject({
              status: "purged",
              reason: "access-changed",
            })
            expect(snapshotOf(x)).toBe(before)
            expect(authOf(x, ticketsOf(c))).toBe(false)
          } finally {
            reads.release()
            changes.release()
          }
          await until(
            () => !scopesOf(x).includes(c.id),
            CONVERGE_MS,
            "the snapshot was never re-read after the refusal"
          )
        }, 60_000)

        // Наскрізно з живими сигналами прав (без `lostRights`): відкликання →
        // сигнал користувача → `refreshTokens` у старті читання знімка →
        // `auth` каналу змін → `purge`. Читання знімка затримано, тож `purge`
        // дає саме відмова токена
        it("a revoked reader end to end: the user signal refreshes every channel token, the change channel is refused with auth and the pair purged before the snapshot", async () => {
          const person = c.people.revoked!
          const reads = hold()
          const { x, ticket, view } = await holding(person, c, {
            rightsReads: reads,
          })
          const before = snapshotOf(x)
          const calls = x.channelCalls.length
          reads.arm()
          try {
            await revoke(c.assignments[`revoked:${TICKET_READER_ID}`]!)
            await until(
              () => authOf(x, ticketsOf(c)),
              CONVERGE_MS + RIGHTS_JITTER_MS,
              `the change channel was never refused: ${JSON.stringify(x.port)}`
            )
            expect(x.channelCalls.slice(calls)).toEqual([
              ...rightsChannelsOf(c, person),
              ticketsOf(c),
            ])
            await until(
              () => rowOf(view.current(), ticket.id) === undefined,
              CONVERGE_MS,
              `the pair was not purged: ${JSON.stringify(view.current())}`
            )
            expect(view.current()).toMatchObject({
              status: "purged",
              reason: "access-changed",
            })
            expect(snapshotOf(x)).toBe(before)
          } finally {
            reads.release()
          }
          await until(
            () => snapshotOf(x) !== before,
            CONVERGE_MS,
            "the snapshot was never re-read after the revoke"
          )
          expect(scopesOf(x)).toContain(c.id)
        }, 60_000)
      })
  })
}
