// Журнал сторінки для приймання М4: час НАДСИЛАННЯ
// запитів (`page.on("request")`, а не лише відповіді), відповіді й кадри
// WebSocket-а Centrifugo з розбором команд. Помічники нижче доводять
// механізм: кадр каналу → читання, надіслане після нього в межі → відповідь
// цього читання. Усе, що ухвалює рішення, — чисті функції над знімком журналу,
// тож їх перевіряє тест на записаному журналі без браузера.
import type { Page } from "@playwright/test"
import {
  DEFAULT_CORE_LIMITS,
  MAX_BATCH_MS,
  RIGHTS_JITTER_MS,
} from "simetra/data"
import { decodeResponse } from "./serialization"

/**
 * Межа стану інтерфейсу від тригера: тригер → кадр → читання →
 * відповідь → DOM. Вікно пачкування читання-реакції (`docs/architecture/realtime.md` «Розбір і пачка») у ньому
 * вже враховано; значення — стала цього тесту, не платформна.
 */
export const SIGNAL_REACTION_MS = 5_000

/** Частка інтервалу перечитування, до якої такт свіжості ще не спрацював. */
const DUE_FRACTION = 0.9

// ------------------------------------------------------------------- типи

export interface ReadItem {
  type: "query" | "version" | "rights" | (string & {})
  /** Об'єкт (UUID) частини `query`. */
  object?: string
  /** Ідентичність виду: серіалізований запит частини `query` без `known`. */
  view?: string
}

export interface LoggedRequest {
  sentAt: number
  url: string
  /** `data` — `dataFn`; `token` — маршрути токенів сигналів; `navigation` — документ головного фрейму. */
  kind: "data" | "token" | "navigation" | "other"
  items: ReadItem[]
  /** Заповнюється, коли відповідь прийшла. */
  respondedAt?: number
  status?: number
  text?: string
}

export interface Command {
  kind: "connect" | "subscribe" | "pub" | "reply" | "other"
  /** Ідентифікатор команди (відповідь повторює його). */
  id?: number
  channel?: string
  /** Відповідь несе `error`. */
  error?: boolean
  /** Тип відповіді: що саме підтверджено (`subscribe`, `connect`). */
  replyTo?: "connect" | "subscribe"
}

export interface LoggedFrame {
  at: number
  /** Номер сокета сторінки: ідентифікатори команд діють у межах сокета. */
  socket: number
  direction: "sent" | "received"
  commands: Command[]
}

export interface PageLog {
  requests: LoggedRequest[]
  frames: LoggedFrame[]
}

// ------------------------------------------------------------------ розбір

/** Кадр Centrifugo — JSON-команди, розділені `\n`; порожня `{}` — пінг. */
export function parseCentrifugoFrame(
  payload: string,
  direction: "sent" | "received"
): Command[] {
  const commands: Command[] = []
  for (const line of payload.split("\n")) {
    if (line.trim() === "") continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof value !== "object" || value === null) continue
    const message = value as Record<string, unknown>
    const id = typeof message.id === "number" ? message.id : undefined
    const base = id === undefined ? {} : { id }
    if (direction === "sent") {
      const subscribe = message.subscribe as { channel?: unknown } | undefined
      if (subscribe !== undefined)
        commands.push({
          kind: "subscribe",
          ...base,
          ...(typeof subscribe.channel === "string"
            ? { channel: subscribe.channel }
            : {}),
        })
      else if (message.connect !== undefined)
        commands.push({ kind: "connect", ...base })
      else commands.push({ kind: "other", ...base })
      continue
    }
    const push = message.push as
      { channel?: unknown; pub?: unknown } | undefined
    if (push !== undefined) {
      commands.push(
        push.pub !== undefined && typeof push.channel === "string"
          ? { kind: "pub", channel: push.channel }
          : { kind: "other" }
      )
    } else if (id !== undefined && message.error !== undefined) {
      commands.push({ kind: "reply", ...base, error: true })
    } else if (id !== undefined && message.subscribe !== undefined) {
      commands.push({ kind: "reply", ...base, replyTo: "subscribe" })
    } else if (id !== undefined && message.connect !== undefined) {
      commands.push({ kind: "reply", ...base, replyTo: "connect" })
    } else commands.push({ kind: "other", ...base })
  }
  return commands
}

/** Частини тіла запиту `dataFn`: тип і об'єкт кожної, вид — за запитом. */
export function parseReadBody(postData: string | null): ReadItem[] {
  if (postData === null) return []
  try {
    const body = JSON.parse(postData) as { t?: unknown }
    const data = (
      decodeResponse(JSON.stringify(body.t)) as {
        data: {
          request: {
            items?: Array<{
              type: string
              query?: { object?: string }
            }>
          }
        }
      }
    ).data
    return (data.request.items ?? []).map((item) => {
      if (item.type !== "query" || item.query === undefined)
        return { type: item.type }
      // `known` — те, що ядро вже тримає: не ідентичність виду
      const { known: _known, ...query } = item.query as Record<string, unknown>
      return {
        type: item.type,
        ...(typeof query.object === "string" ? { object: query.object } : {}),
        view: JSON.stringify(query),
      }
    })
  } catch {
    return []
  }
}

// ------------------------------------------------------------------ запис

export interface PageLogOptions {
  /** Шлях `dataFn`: `/_serverFn/<id>`. */
  dataPath: string
  /** Порт Centrifugo прогону: інші сокети журнал не пише. */
  signalsPort: string
  /** Джерело часу; у тестах — підроблене. */
  now?: () => number
}

/** Підключає запис до сторінки; поверта живий журнал і `flush` відповідей. */
export function attachPageLog(page: Page, options: PageLogOptions) {
  const now = options.now ?? Date.now
  const log: PageLog = { requests: [], frames: [] }
  const entries = new Map<object, LoggedRequest>()
  const pending: Array<Promise<void>> = []
  let sockets = 0

  page.on("request", (request) => {
    const url = new URL(request.url())
    const isData = url.pathname === options.dataPath
    const isNavigation =
      request.isNavigationRequest() && request.frame() === page.mainFrame()
    const entry: LoggedRequest = {
      sentAt: now(),
      url: url.pathname,
      kind: isData
        ? "data"
        : url.pathname.startsWith("/simetra/signals/")
          ? "token"
          : isNavigation
            ? "navigation"
            : "other",
      items: isData ? parseReadBody(request.postData()) : [],
    }
    entries.set(request, entry)
    log.requests.push(entry)
  })
  page.on("response", (response) => {
    const entry = entries.get(response.request())
    if (entry === undefined) return
    pending.push(
      (async () => {
        const text = await response.text().catch(() => "")
        entry.respondedAt = now()
        entry.status = response.status()
        entry.text = text
      })()
    )
  })
  page.on("websocket", (ws) => {
    if (new URL(ws.url()).port !== options.signalsPort) return
    const socket = (sockets += 1)
    const record = (direction: "sent" | "received", payload: string) =>
      void log.frames.push({
        at: now(),
        socket,
        direction,
        commands: parseCentrifugoFrame(payload, direction),
      })
    ws.on("framesent", (frame) => record("sent", String(frame.payload)))
    ws.on("framereceived", (frame) => record("received", String(frame.payload)))
  })
  return {
    log,
    /** Дочекатися розбору відповідей, що вже прийшли. */
    async flush() {
      await Promise.all(pending)
    },
  }
}

// ---------------------------------------------------------------- помічники

function dataReads(log: PageLog): LoggedRequest[] {
  return log.requests.filter((request) => request.kind === "data")
}

/** Моменти кадрів публікації каналу (отримані), за зростанням. */
export function publicationsOf(log: PageLog, channel: string): number[] {
  return log.frames
    .filter((frame) => frame.direction === "received")
    .filter((frame) =>
      frame.commands.some((c) => c.kind === "pub" && c.channel === channel)
    )
    .map((frame) => frame.at)
}

/** Момент успішної відповіді `subscribe` на канал, якщо вона була. */
function subscribedAt(log: PageLog, channel: string): number | undefined {
  let found: number | undefined
  for (const frame of log.frames) {
    if (frame.direction !== "sent") continue
    const asked = frame.commands.find(
      (c) => c.kind === "subscribe" && c.channel === channel
    )
    if (asked === undefined) continue
    // Відповідь — перша після запиту в тому ж сокеті з тим самим id
    const reply = log.frames.find(
      (r) =>
        r.direction === "received" &&
        r.socket === frame.socket &&
        r.at >= frame.at &&
        r.commands.some((c) => c.kind === "reply" && c.id === asked.id)
    )
    const ok = reply?.commands.find(
      (c) => c.kind === "reply" && c.id === asked.id
    )
    if (reply !== undefined && ok?.error !== true) found = reply.at
  }
  return found
}

/**
 * Розібрана відповідь читання: конверт (`ok`), епоха рядків транзакції й
 * успіх кожної частини за порядком запиту. `undefined` — тіло не
 * розбирається (порожнє, не відповідь Start): це не успіх.
 */
export function parseReadResponse(
  text: string | undefined
): { ok: boolean; epoch: string | null; parts: boolean[] } | undefined {
  if (text === undefined) return undefined
  try {
    const { result } = decodeResponse(text) as {
      result?: {
        ok?: boolean
        value?: { epoch?: string | null; items?: Array<{ ok?: boolean }> }
      }
    }
    if (result === undefined) return undefined
    return {
      ok: result.ok !== false,
      epoch: result.value?.epoch ?? null,
      parts: (result.value?.items ?? []).map((item) => item.ok !== false),
    }
  } catch {
    return undefined
  }
}

/** Читання завершилось успіхом: 200 і розбірна відповідь з не відмовним конвертом. */
function succeeded(read: LoggedRequest): boolean {
  return (
    read.status === 200 &&
    read.respondedAt !== undefined &&
    parseReadResponse(read.text)?.ok === true
  )
}

/** Частини запиту читання, які сервер виконав (відмовна частина не рахується). */
function okItems(read: LoggedRequest): ReadItem[] {
  if (!succeeded(read)) return []
  const parts = parseReadResponse(read.text)!.parts
  return read.items.filter((_, i) => parts[i] !== false)
}

/**
 * Передумова тригера. Успішна відповідь `subscribe` на канал і
 * ЗАВЕРШЕНЕ читання хвилі приєднання: надіслане після відповіді, зі статусом
 * 200 і частиною, яку хвиля шле для цього каналу (`query` об'єкта каналу змін,
 * чий UUID — останній сегмент імені; для каналів прав — `rights`). Без цього
 * публікацію до підписки втрачено, а значення принесла б хвиля, не сигнал.
 */
export function subscriptionReady(log: PageLog, channel: string): boolean {
  const at = subscribedAt(log, channel)
  if (at === undefined) return false
  const isChanges = channel.startsWith("simetra:")
  const object = channel.split(":").at(-1)
  return dataReads(log).some(
    (read) =>
      read.sentAt >= at &&
      okItems(read).some((item) =>
        isChanges
          ? item.type === "query" && item.object === object
          : item.type === "rights"
      )
  )
}

export interface BoundOptions {
  revalidateIntervalMs?: number
  reactionMs?: number
}

export interface BoundVerdict {
  ok: boolean
  /** Причини відмови; порожньо при `ok`. */
  failures: string[]
  /**
   * Початок вікна епохи: найраніше з останніх читань видів і `rights` до
   * тригера. Після тригера перемикання з цієї миті перевіряє `epochSwitch`.
   */
  since?: number
}

/**
 * Умова меж у мить тригера. Для кожного виду сторінки й для
 * `rights` бере час надсилання останнього УСПІШНОГО читання до тригера (ядро
 * зсуває `refreshedAt` лише успіхом) і вимагає
 * `тригер − читання + SIGNAL_REACTION_MS < 0.9 × revalidateIntervalMs`: вікно
 * від тригера до межі інтерфейсу цілком лежить до того, як такт свіжості сам
 * перечитав би вид (тоді стан приніс би він, не сигнал). Перемикання епохи
 * (повторне `connect` сторінки чи нова епоха рядків після першого з цих
 * читань) ставить випадковий строк — вердикт «невизначено», а не зелений.
 */
export function boundCondition(
  log: PageLog,
  triggerAt: number,
  options: BoundOptions = {}
): BoundVerdict {
  const interval =
    options.revalidateIntervalMs ?? DEFAULT_CORE_LIMITS.revalidateIntervalMs
  const reaction = options.reactionMs ?? SIGNAL_REACTION_MS
  const budget = DUE_FRACTION * interval
  const failures: string[] = []
  const lastRead = new Map<string, number>()
  for (const read of dataReads(log)) {
    if (read.sentAt > triggerAt || !succeeded(read)) continue
    for (const item of okItems(read)) {
      const key =
        item.type === "query"
          ? `view ${item.view ?? item.object ?? "?"}`
          : item.type === "rights"
            ? "rights"
            : undefined
      if (key !== undefined)
        lastRead.set(key, Math.max(lastRead.get(key) ?? -Infinity, read.sentAt))
    }
  }
  if (!lastRead.has("rights"))
    failures.push("no rights read before the trigger")
  if (![...lastRead.keys()].some((key) => key.startsWith("view ")))
    failures.push("no view read before the trigger")
  for (const [key, sentAt] of lastRead) {
    const age = triggerAt - sentAt
    if (age + reaction >= budget)
      failures.push(
        `${key}: last read ${age} ms before the trigger, ${age} + ${reaction} >= ${budget}`
      )
  }
  if (lastRead.size === 0) return { ok: failures.length === 0, failures }
  const since = Math.min(...lastRead.values())
  const epochs = epochSwitch(log, since)
  if (epochs !== undefined)
    failures.push(`undetermined: ${epochs} (a random due moment applies)`)
  return { ok: failures.length === 0, failures, since }
}

/**
 * Ознака перемикання епохи у `[since, until]`: повторне `connect` (перше —
 * початкове з'єднання сторінки, не перемикання) чи інша епоха рядків у
 * відповідях читань, надісланих у цьому вікні. Після тригера — щоб читання
 * випадкового строку перемикання не зарахувалось реакцією на кадр.
 */
export function epochSwitch(
  log: PageLog,
  since: number,
  until = Infinity
): string | undefined {
  const connects = log.frames
    .filter(
      (frame) =>
        frame.direction === "sent" &&
        frame.commands.some((c) => c.kind === "connect")
    )
    .map((frame) => frame.at)
    .sort((a, b) => a - b)
  if (connects.slice(1).some((at) => at > since && at <= until))
    return "a reconnect after the last read"
  const epochs = new Set<string>()
  for (const read of dataReads(log)) {
    if (read.sentAt < since || read.sentAt > until) continue
    const epoch = parseReadResponse(read.text)?.epoch
    if (epoch !== null && epoch !== undefined) epochs.add(epoch)
  }
  return epochs.size > 1 ? "more than one row version epoch" : undefined
}

export interface ReadAfterFrame {
  channel: string
  /** Момент тригера: кадри раніше не рахуються, пізніші за `+ SIGNAL_REACTION_MS` — відмова. */
  triggerAt: number
  /** Межа читання-реакції від кадру: 2 с пачкування; для прав — плюс джиттер. */
  withinMs: number
  /** Чи несе тіло відповіді потрібний стан. */
  carries: (text: string) => boolean
  reactionMs?: number
}

/**
 * Межа читання-реакції на кадр прав: `RIGHTS_JITTER_MS`
 * (`docs/architecture/client-data.md` «Кеш прав клієнта» «Свіжість») і вікно
 * пачкування. */
export const RIGHTS_REACTION_MS = RIGHTS_JITTER_MS + MAX_BATCH_MS

export type ReadAfterFrameVerdict =
  | { ok: true; frameAt: number; read: LoggedRequest }
  | { ok: false; reason: string }

/**
 * «Стан X принесло читання, надіслане ПІСЛЯ кадру каналу Y у
 * межі». Кадр публікації саме цього каналу має прийти не пізніше
 * `тригер + SIGNAL_REACTION_MS`; читання, чий час надсилання лежить у
 * `[кадр, кадр + withinMs]` і чия успішна відповідь несе стан. Якщо стан
 * несло вже читання, надіслане між тригером і кадром, — відмова: його принесло
 * не сигнал. Читання до кадру (хай відповідь прийшла після) не годиться.
 */
export function stateFromReadAfterFrame(
  log: PageLog,
  want: ReadAfterFrame
): ReadAfterFrameVerdict {
  const reaction = want.reactionMs ?? SIGNAL_REACTION_MS
  const published = publicationsOf(log, want.channel).filter(
    (at) => at >= want.triggerAt
  )
  if (published.length === 0)
    return { ok: false, reason: `no publication frame on ${want.channel}` }
  const frames = published.filter((at) => at <= want.triggerAt + reaction)
  if (frames.length === 0)
    return {
      ok: false,
      reason: `the frame on ${want.channel} came later than ${reaction} ms after the trigger`,
    }
  const carrying = dataReads(log).filter(
    (read) =>
      succeeded(read) &&
      (read.respondedAt ?? 0) >= want.triggerAt &&
      want.carries(read.text ?? "")
  )
  if (carrying.length === 0)
    return { ok: false, reason: "no read response carries the state" }
  for (const frameAt of frames) {
    if (carrying.some((r) => r.sentAt < frameAt))
      return {
        ok: false,
        reason: "a read sent before the frame already carried the state",
      }
    // Читання, надіслане до тригера й відповіджене після, теж «до кадру»
    const read = carrying.find(
      (r) => r.sentAt >= frameAt && r.sentAt <= frameAt + want.withinMs
    )
    if (read !== undefined) return { ok: true, frameAt, read }
  }
  return {
    ok: false,
    reason: `the reads carrying the state were not sent within ${want.withinMs} ms after a frame on ${want.channel}`,
  }
}
