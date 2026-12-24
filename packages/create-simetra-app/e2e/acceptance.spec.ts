// Приймання М4: зміна в одній вкладці доходить
// до інших сигналом під RLS, користувач без права читання рядка його не
// отримує, вихід в одній вкладці закриває іншу шиною, відкликане командою
// право прибирає дані з клієнта. Кожне «з'явилося/зникло» доводить механізм:
// кадр каналу → читання, надіслане після нього в межі → відповідь цього
// читання → інтерфейс (журнал сторінки `page-log.ts`), а межі — від останнього
// читання кожного вигляду, не статична довжина вікна.
// Сценарії йдуть послідовно; відкликання — останнім, бо міняє права R до кінця
// прогону воркера.
import { setTimeout as delay } from "node:timers/promises"
import type { BrowserContext, Page } from "@playwright/test"
import { VIEW_SELECTORS } from "@simetrajs/designer/testing"
import { MAX_BATCH_MS } from "simetra/data"
import { ZERO_UUID, type SessionClaims } from "simetra/model"
import runtimeCatalog from "../template/generated/runtime-catalog.json" with { type: "json" }
import { TAB_BUS_CHANNEL } from "../template/src/tab-bus"
import { revokeRole } from "../scripts/lib/seed.mts"
import { runTag } from "../../simetra/test/db/connection"
import {
  contextWithCookie,
  freshSession,
  holdDataFn,
  listRows,
} from "./browser"
import { expect, R_ROWS, signalsOf, test, type App } from "./fixtures"
import {
  RIGHTS_REACTION_MS,
  SIGNAL_REACTION_MS,
  attachPageLog,
  parseReadBody,
  boundCondition,
  epochSwitch,
  publicationsOf,
  stateFromReadAfterFrame,
  subscriptionReady,
  type LoggedRequest,
  type PageLog,
  type ReadAfterFrame,
  type ReadAfterFrameVerdict,
} from "./page-log"
import { decodeResponse } from "./serialization"

// Увесь файл — на застосунку з сигналами
test.use({ signals: true })
test.describe.configure({ mode: "serial" })

const CLIENT = runtimeCatalog.objects.find((o) => o.name === "Client")!.id
/** Канал змін нескоупленого `Client`: `simetra:<вид скоупу>:<скоуп>:<об'єкт>`. */
const CLIENT_CHANNEL = `simetra:${ZERO_UUID}:${ZERO_UUID}:${CLIENT}`
/**
 * Канал прав одного користувача (`docs/architecture/realtime.md`
 * «Сигнали прав»).
 */
const userChannel = (id: string) => `simetra-user:${id}`
const ASSIGNMENTS = { kind: "Catalog", name: "GlobalRoleAssignments" } as const
/** Значення засіяних рядків A (`seed.mjs`): код `C…` і опис `Client N`. */
const A_SEED_VALUE = /C\d{8}|Client \d+/
/** Дія «є нові рядки» панелі списку (`action.showNew`, обидві мови). */
const SHOW_NEW = /New rows — show|Є нові рядки — показати/
const CARD = '[data-region="card"]'

interface Row {
  id: string
  code: string
  description: string
}

// ------------------------------------------------------------- спостерігач

/**
 * Стан DOM із годинником сторінки: текст і значення полів вводу (картка, що
 * редагує, тримає значення в `<input>`); `frame` — номер кадру анімації.
 */
interface DomSample {
  at: number
  frame: number
  path: string
  text: string
}

/** Відповідь `dataFn`, як її отримала сторінка: кадр і тіло. */
interface PageResponse {
  at: number
  frame: number
  text: string
}

/**
 * Записувач до першого скрипту сторінки. Стан DOM — на кожну зміну дерева
 * (`MutationObserver`) і кожен кадр (`requestAnimationFrame`: значення
 * `<input>` змінюються властивістю, а не деревом); сусідні однакові стани
 * зливаються. Відповіді `dataFn` — з тим самим лічильником кадрів: момент,
 * коли сторінка отримала новий знімок прав, і стан DOM порівнюються одним
 * годинником сторінки, а не годинником тесту.
 */
async function recordDom(page: Page, dataPath: string): Promise<void> {
  await page.addInitScript((path) => {
    let frame = 0
    const samples: DomSample[] = []
    const responses: PageResponse[] = []
    const sample = () => {
      const values = [...document.querySelectorAll("input, textarea")].map(
        (node) => (node as HTMLInputElement).value
      )
      const next = {
        at: Date.now(),
        frame,
        path: location.pathname,
        text: `${document.body?.textContent ?? ""}\n${values.join("\n")}`,
      }
      const last = samples[samples.length - 1]
      if (last?.path === next.path && last.text === next.text) return
      samples.push(next)
    }
    const page = window as unknown as {
      __dom: DomSample[]
      __responses: PageResponse[]
      __frame: number
    }
    page.__dom = samples
    page.__responses = responses
    page.__frame = 0
    const fetchOf = window.fetch.bind(window)
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const response = await fetchOf(...args)
      if (new URL(response.url).pathname === path)
        void response
          .clone()
          .text()
          .then((text) => responses.push({ at: Date.now(), frame, text }))
      return response
    }
    const tick = () => {
      frame += 1
      page.__frame = frame
      sample()
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    new MutationObserver(sample).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    })
  }, dataPath)
}

/** Поточний кадр анімації сторінки: доказ, що лічильник кадрів іде. */
const frameNow = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __frame: number }).__frame)

/**
 * Сторінка отримала відповідь (сторінкова копія з тим самим
 * тілом, що в журналі) і після неї минув ще один кадр анімації: стан DOM на
 * кінець кадру `frame + 1` уже записано. Повертає кадр відповіді.
 */
async function appliedFrame(o: Observer, read: LoggedRequest): Promise<number> {
  const applied = (await pageResponses(o.page)).find(
    (response) => response.text === read.text
  )
  expect(applied, `${o.path}: the page got the response`).toBeDefined()
  await expect
    .poll(() => frameNow(o.page), { message: `${o.path}: frames go on` })
    .toBeGreaterThan(applied!.frame + 1)
  return applied!.frame
}

const pageResponses = (page: Page): Promise<PageResponse[]> =>
  page.evaluate(
    () => (window as unknown as { __responses: PageResponse[] }).__responses
  )

const domSamples = (page: Page): Promise<DomSample[]> =>
  page.evaluate(() => (window as unknown as { __dom: DomSample[] }).__dom)

/** Текст і значення полів області: те, що користувач бачить у ній зараз. */
function regionText(page: Page, selector: string): Promise<string> {
  return page.evaluate((s) => {
    const region = document.querySelector(s)
    if (region === null) return ""
    const values = [...region.querySelectorAll("input, textarea")].map(
      (node) => (node as HTMLInputElement).value
    )
    return `${region.textContent ?? ""}\n${values.join("\n")}`
  }, selector)
}

interface ObserverOptions {
  /** Скрипт до першого скрипту сторінки (`addInitScript`). */
  init?: (page: Page) => Promise<unknown>
  /** Передумова видимого стану після завантаження. */
  check?: (page: Page) => Promise<void>
}

class Observer {
  page!: Page
  log!: PageLog
  flush!: () => Promise<void>

  private constructor(
    private readonly context: BrowserContext,
    private readonly app: App,
    readonly path: string,
    private readonly ready: string,
    private readonly options: ObserverOptions
  ) {}

  static async open(
    context: BrowserContext,
    app: App,
    path: string,
    ready: string,
    options: ObserverOptions = {}
  ): Promise<Observer> {
    const observer = new Observer(context, app, path, ready, options)
    await observer.load()
    return observer
  }

  /** Нова вкладка того самого маршруту: журнал і запис DOM — з нуля. */
  private async load(): Promise<void> {
    this.page = await this.context.newPage()
    const attached = attachPageLog(this.page, {
      dataPath: `/_serverFn/${this.app.functionId("dataFn")}`,
      signalsPort: new URL(signalsOf(this.app).url).port,
    })
    this.log = attached.log
    this.flush = attached.flush
    await recordDom(this.page, `/_serverFn/${this.app.functionId("dataFn")}`)
    await this.options.init?.(this.page)
    await this.page.goto(this.app.origin + this.path)
    await this.page.locator(this.ready).waitFor()
    // Передумови видимого стану — і на вкладці, відкритій заново (`fresh`)
    await this.options.check?.(this.page)
  }

  /**
   * Передумова тригера: успішна відповідь `subscribe` на кожен канал і завершене
   * читання хвилі приєднання. Вкладка видима: прихована нічого не шле на кадр.
   */
  async subscribed(channels: readonly string[]): Promise<void> {
    await expect
      .poll(
        async () => {
          await this.flush()
          return channels.filter((c) => !subscriptionReady(this.log, c))
        },
        { message: `${this.path}: subscriptions ready` }
      )
      .toEqual([])
    expect(await this.page.evaluate(() => document.visibilityState)).toBe(
      "visible"
    )
  }

  /**
   * Умова меж перед тригером: якщо вигляд застарів (не перемикання епохи),
   * користувач відкриває вкладку заново — дія користувача, а не таймер, — і
   * умова перевіряється ще раз.
   */
  async fresh(channels: readonly string[]): Promise<void> {
    await this.flush()
    const verdict = boundCondition(this.log, Date.now())
    if (verdict.ok) return
    if (verdict.failures.some((f) => f.startsWith("undetermined")))
      throw new Error(`${this.path}: ${verdict.failures.join("; ")}`)
    await this.page.close()
    await this.load()
    await this.subscribed(channels)
  }
}

/** Межа часу від тригера, що лишилась: опитування не переживає `SIGNAL_REACTION_MS`. */
const left = (triggerAt: number): number =>
  Math.max(1, triggerAt + SIGNAL_REACTION_MS - Date.now())

/**
 * Стан приніс читання, надіслане після кадру каналу в межі.
 * Опитування лише чекає свідчень у журналі; межі судить помічник, а причина
 * відмови — у повідомленні.
 */
async function readAfterFrame(
  o: Observer,
  want: ReadAfterFrame,
  timeout: number
): Promise<Extract<ReadAfterFrameVerdict, { ok: true }>> {
  let verdict: ReadAfterFrameVerdict | undefined
  await expect
    .poll(
      async () => {
        await o.flush()
        verdict = stateFromReadAfterFrame(o.log, want)
        return verdict.ok ? "ok" : verdict.reason
      },
      { timeout, intervals: [50], message: `${o.path}: ${want.channel}` }
    )
    .toBe("ok")
  return verdict as Extract<ReadAfterFrameVerdict, { ok: true }>
}

/**
 * Умова меж у мить тригера для кожного спостерігача. Повертає
 * перевірку, що кличуть після кінцевого стану: перемикання епохи від початку
 * вікна до «зараз» ставить випадковий строк читання, і таке читання могло б
 * зарахуватись реакцією на кадр — тоді сценарій невизначений.
 */
async function boundAt(
  observers: readonly Observer[],
  triggerAt: number
): Promise<() => Promise<void>> {
  const since = new Map<Observer, number>()
  for (const o of observers) {
    await o.flush()
    const verdict = boundCondition(o.log, triggerAt)
    expect(verdict.failures, o.path).toEqual([])
    since.set(o, verdict.since!)
  }
  return async () => {
    for (const o of observers) {
      await o.flush()
      const switched = epochSwitch(o.log, since.get(o)!, Date.now())
      expect(
        switched === undefined ? undefined : `undetermined: ${switched}`,
        o.path
      ).toBeUndefined()
    }
  }
}

// ---------------------------------------------------------------- відповіді

interface ResponsePart {
  ok?: boolean
  value?: {
    rows?: Array<Record<string, unknown>>
    rightsVersion?: string
    snapshot?: { rights: Array<{ action: string; extent: string }> }
  }
}

function responseParts(text: string | undefined): ResponsePart[] {
  if (text === undefined) return []
  try {
    const { result } = decodeResponse(text) as {
      result?: { value?: { items?: ResponsePart[] } }
    }
    return result?.value?.items ?? []
  } catch {
    return []
  }
}

/** Частина запиту читання — `query` об'єкта `Client`, чий вигляд називає ключ. */
const partOfKey = (read: LoggedRequest, key: string): number =>
  read.items.findIndex(
    (item) =>
      item.type === "query" &&
      item.object === CLIENT &&
      item.view?.includes(key) === true
  )

/** Знімок прав відповіді, якщо вона його несе (частина `rights` зі `snapshot`). */
function rightsIn(
  text: string | undefined
): Array<{ action: string; extent: string }> | undefined {
  return responseParts(text).find((p) => p.value?.snapshot !== undefined)?.value
    ?.snapshot?.rights
}

/** `rightsVersion` частини `rights` відповіді, якщо вона є. */
const rightsVersionIn = (text: string | undefined): string | undefined =>
  responseParts(text).find((p) => p.value?.rightsVersion !== undefined)?.value
    ?.rightsVersion

const readsAny = (rights: Array<{ action: string; extent: string }>) =>
  rights.some((r) => r.action === "read" && r.extent === "any")

/** Рядки `Client` з бази: ключ, код і опис. */
const clientRows = (app: App, owner: string, limit: number) =>
  app.query<Row>(
    "SELECT id, code, description FROM app.client WHERE owner_id = $1 ORDER BY description, code LIMIT $2",
    [owner, limit]
  )

// --------------------------------------------------------------- сценарії

test.describe("M4 acceptance", () => {
  test("(а) a change in one tab of A reaches the other tab and R by a signal; B never receives the row", async ({
    app,
    browser,
  }) => {
    const { a, b, r } = app.users
    const [row] = await clientRows(app, a.id, 1)
    expect(row).toBeDefined()
    const marker = `acceptance-${runTag()}`
    const contexts: BrowserContext[] = []
    try {
      // Нова сесія A: сценарій (б) виходить, а сесія фікстури лишається решті
      const ctxA = await contextWithCookie(
        browser,
        app,
        await freshSession(app, a)
      )
      const ctxR = await contextWithCookie(browser, app, r.cookie)
      const ctxB = await contextWithCookie(browser, app, b.cookie)
      contexts.push(ctxA, ctxR, ctxB)
      const card = `/clients/${row!.id}`
      // Спостерігачі — до автора; картка тримає ключ рядка, тож сигнал його
      // перечитує, а не лише підказує «нові рядки»
      const showsRow = {
        check: async (page: Page) =>
          expect(await regionText(page, CARD)).toContain(row!.description),
      }
      const observers = {
        b: await Observer.open(
          ctxB,
          app,
          "/clients",
          VIEW_SELECTORS.listReady,
          {
            check: async (page) =>
              expect(await regionText(page, "body")).not.toMatch(A_SEED_VALUE),
          }
        ),
        r: await Observer.open(
          ctxR,
          app,
          card,
          VIEW_SELECTORS.cardReady,
          showsRow
        ),
        a2: await Observer.open(
          ctxA,
          app,
          card,
          VIEW_SELECTORS.cardReady,
          showsRow
        ),
      }
      const author = await ctxA.newPage()
      await author.goto(app.origin + card)
      await author.locator(VIEW_SELECTORS.cardReady).waitFor()

      const all = Object.values(observers)
      for (const o of all) await o.subscribed([CLIENT_CHANNEL])
      for (const o of all) await o.fresh([CLIENT_CHANNEL])

      await author
        .locator(
          'input[data-field="description"]:not([data-server] [data-field])'
        )
        .fill(marker)
      const triggerAt = Date.now()
      const noEpochSwitch = await boundAt(all, triggerAt)
      await author.getByRole("button", { name: /Save|Зберегти/ }).click()

      // Нове значення в другій вкладці A і в R у межі від тригера
      for (const o of [observers.a2, observers.r])
        await expect
          .poll(() => regionText(o.page, CARD), {
            timeout: left(triggerAt),
            intervals: [50],
            message: `${o.path}: the new value`,
          })
          .toContain(marker)
      for (const o of [observers.a2, observers.r]) {
        await readAfterFrame(
          o,
          {
            channel: CLIENT_CHANNEL,
            triggerAt,
            withinMs: MAX_BATCH_MS,
            carries: (text) => text.includes(marker),
          },
          left(triggerAt)
        )
      }

      // B отримав кадр і перечитав ключ, якого не знає (`docs/architecture/realtime.md` «Розбір і пачка»);
      // відповідь саме цього перечитування рядка не несе
      const reread = async () => {
        await observers.b.flush()
        const frames = publicationsOf(observers.b.log, CLIENT_CHANNEL).filter(
          (at) => at >= triggerAt && at <= triggerAt + SIGNAL_REACTION_MS
        )
        for (const frameAt of frames) {
          const read = observers.b.log.requests.find(
            (q) =>
              q.kind === "data" &&
              q.sentAt >= frameAt &&
              q.sentAt <= frameAt + MAX_BATCH_MS &&
              q.respondedAt !== undefined &&
              partOfKey(q, row!.id) >= 0
          )
          if (read !== undefined) return read
        }
        return undefined
      }
      await expect
        .poll(async () => (await reread()) !== undefined, {
          timeout: left(triggerAt),
          intervals: [50],
          message: "B: a frame and the re-read of the row key after it",
        })
        .toBe(true)
      const read = (await reread())!
      expect(read.status).toBe(200)
      const part = responseParts(read.text)[partOfKey(read, row!.id)]
      expect(part?.ok).not.toBe(false)
      expect(part?.value?.rows).toEqual([])
      for (const value of [marker, row!.code, row!.description, row!.id])
        expect(read.text).not.toContain(value)
      // Лише після того, як сторінка B отримала цю відповідь і минув ще
      // кадр анімації, — інтерфейс: ні значення, ні «нових рядків»
      const bApplied = await appliedFrame(observers.b, read)

      // Серверний шлях: HTML SSR прямого переходу B на картку рядка A
      const direct = await ctxB.newPage()
      const response = await direct.goto(app.origin + card)
      expect(response?.status()).toBe(200)
      expect(new URL(direct.url()).pathname).toBe(card)
      const html = (await response?.text()) ?? ""
      expect(html.length).toBeGreaterThan(0)
      for (const value of [marker, row!.code, row!.description])
        expect(html).not.toContain(value)

      // Маркера немає в жодній відповіді `dataFn` B за весь сценарій — кожна
      // прийшла й розбірна — і в жодному стані DOM B, зокрема в чинному після
      // кадру `bApplied + 1` і в останньому (після переходу SSR), і «нові
      // рядки» не з'являлись жодного разу
      const bReads = () =>
        observers.b.log.requests.filter((q) => q.kind === "data")
      await expect
        .poll(
          async () => (
            await observers.b.flush(),
            bReads().filter((q) => q.respondedAt === undefined).length
          ),
          { message: "B: every dataFn request answered" }
        )
        .toBe(0)
      for (const q of bReads()) {
        expect(q.text ?? "", q.url).not.toBe("")
        expect(q.text).not.toContain(marker)
      }
      expect(await frameNow(observers.b.page)).toBeGreaterThan(bApplied + 1)
      const bSamples = await domSamples(observers.b.page)
      expect(
        bSamples.filter((s) => s.frame <= bApplied + 1).length
      ).toBeGreaterThan(0)
      for (const sample of bSamples) {
        expect(sample.text).not.toContain(marker)
        expect(sample.text).not.toMatch(SHOW_NEW)
      }
      const bLast = await regionText(observers.b.page, "body")
      expect(bLast).not.toContain(marker)
      expect(bLast).not.toMatch(SHOW_NEW)

      // Умова меж після тригера: епоха не перемикалась у вікні
      await noEpochSwitch()
    } finally {
      for (const context of contexts) await context.close()
      // Рядок спільний для наступних сценаріїв воркера: значення повертається
      await app.query("UPDATE app.client SET description = $1 WHERE id = $2", [
        row!.description,
        row!.id,
      ])
    }
  })

  test("(б) sign-out in one tab of A sends the other to login by the tab bus alone", async ({
    app,
    browser,
  }) => {
    const { a } = app.users
    const [row] = await clientRows(app, a.id, 1)
    expect(row).toBeDefined()
    const context = await contextWithCookie(
      browser,
      app,
      await freshSession(app, a)
    )
    try {
      // A2 слухає ту саму шину, що й host, і її канал створено раніше за
      // канал host-а: подія доходить спершу до запису, тож її час не пізніший
      // за перехід, який робить обробник host-а (годинник сторінки)
      const a2 = await Observer.open(
        context,
        app,
        `/clients/${row!.id}`,
        VIEW_SELECTORS.cardReady,
        {
          init: (page) =>
            page.addInitScript((name) => {
              const events: Array<{ at: number; data: unknown }> = []
              ;(window as unknown as { __bus: typeof events }).__bus = events
              new BroadcastChannel(name).onmessage = (event) =>
                void events.push({ at: Date.now(), data: event.data })
            }, TAB_BUS_CHANNEL),
        }
      )
      const a1 = await context.newPage()
      await a1.goto(`${app.origin}/clients`)
      await a1.locator(VIEW_SELECTORS.listReady).waitFor()
      expect(await regionText(a2.page, CARD)).toContain(row!.description)
      // Хвиля приєднання завершена: її читання не потрапить у вікно виходу
      await a2.subscribed([CLIENT_CHANNEL])

      const signOutAt = Date.now()
      await a1.getByRole("button", { name: "Sign out" }).click()
      await expect(a2.page).toHaveURL(/\/login$/, {
        timeout: left(signOutAt),
      })
      await expect(a1).toHaveURL(/\/login$/)

      const events = await a2.page.evaluate(
        () =>
          (window as unknown as { __bus: Array<{ at: number; data: unknown }> })
            .__bus
      )
      expect(events.map((e) => e.data)).toEqual([
        { type: "signed-out", subject: a.id },
      ])
      const samples = await domSamples(a2.page)
      const transition = samples.findIndex((s) => s.path === "/login")
      expect(transition).toBeGreaterThan(0)
      // Подія раніше за перехід (обидва часи — годинник сторінки)
      expect(events[0]!.at).toBeLessThanOrEqual(samples[transition]!.at)
      // Між виходом і переходом A2 нічого не питала: ні `dataFn`, ні
      // маршрутів токенів, ні документа. Loader маршруту входу
      // (`loginMethodsFn`) — частина самого переходу, не його причина
      await a2.flush()
      expect(
        a2.log.requests
          .filter((q) => q.sentAt >= signOutAt)
          .filter((q) => ["data", "token", "navigation"].includes(q.kind))
          .map((q) => `${q.kind} ${q.url}`)
      ).toEqual([])
      // Після переходу значень рядка A сторінка не показує
      for (const sample of samples.slice(transition)) {
        expect(sample.text).not.toContain(row!.code)
        expect(sample.text).not.toContain(row!.description)
      }
    } finally {
      await context.close()
    }
  })

  test("(в) a right revoked by the rights command removes the data on the client", async ({
    app,
    browser,
  }) => {
    const { a, r } = app.users
    const { runtime, claims: admin } = app.runtimeAdmin
    const [aRow] = await clientRows(app, a.id, 1)
    const rRows = await clientRows(app, r.id, R_ROWS)
    expect(aRow).toBeDefined()
    expect(rRows).toHaveLength(R_ROWS)
    const rRow = rRows[0]!
    const channels = [CLIENT_CHANNEL, userChannel(r.id)]
    const context = await contextWithCookie(browser, app, r.cookie)
    try {
      // До відкликання R бачить рядки A: список і картку, і свою картку
      const list = await Observer.open(
        context,
        app,
        "/clients",
        VIEW_SELECTORS.listReady,
        {
          check: async (page) => {
            const text = await regionText(page, "body")
            expect(text).toMatch(A_SEED_VALUE)
            expect(text).toContain(rRow.description)
          },
        }
      )
      const cardA = await Observer.open(
        context,
        app,
        `/clients/${aRow!.id}`,
        VIEW_SELECTORS.cardReady,
        {
          check: async (page) => {
            const text = await regionText(page, CARD)
            expect(text).toContain(aRow!.code)
            expect(text).toContain(aRow!.description)
          },
        }
      )
      const cardR = await Observer.open(
        context,
        app,
        `/clients/${rRow.id}`,
        VIEW_SELECTORS.cardReady,
        {
          check: async (page) =>
            expect(await regionText(page, CARD)).toContain(rRow.description),
        }
      )
      const all = [list, cardA, cardR]
      for (const o of all) await o.subscribed(channels)
      for (const o of all) await o.fresh(channels)
      // Версія прав до тригера: знімок прийшов зі SSR, читання клієнта
      // несуть лише `rightsVersion` (`known` збігся). Що R читає рядки A,
      // уже доводить DOM вище
      const versionBefore = new Map(
        all.map((o) => {
          const last = o.log.requests
            .filter((q) => q.kind === "data" && rightsVersionIn(q.text))
            .at(-1)
          expect(last, o.path).toBeDefined()
          return [o, rightsVersionIn(last!.text)!] as const
        })
      )

      // Команда прав судить актора — та сама `delete` від R відмовлена
      const claimsR: SessionClaims = { sub: r.id, is_anonymous: false }
      const reader = runtime.catalog.roles?.find(
        (role) => role.name === "ClientReader"
      )?.id
      expect(reader).toBeDefined()
      const assignment = async () =>
        (
          await runtime.read(admin, { object: ASSIGNMENTS, limit: 200 })
        ).rows.find(
          (row) =>
            String(row.subject).toLowerCase() === r.id &&
            String(row.archetype).toLowerCase() === reader
        )
      const held = await assignment()
      expect(held).toBeDefined()
      const refused = await runtime
        .run(claimsR, {
          action: "delete",
          object: ASSIGNMENTS,
          id: String(held!.ref),
          expectedVersion: Number(held!.version),
        })
        .then(
          () => undefined,
          (error: unknown) => (error as { error?: { code?: string } }).error
        )
      expect(refused?.code).toBe("command.forbidden")
      expect(await assignment()).toEqual(held)

      // Картка R звужує права останньою, коли кінцевий стан інших уже видно,
      // а її перечитування запізнюється: проміжний стан не мить, а секунда
      let narrowCardR = () => {}
      const others = new Promise<void>((done) => (narrowCardR = done))
      await holdDataFn(cardR.page, app, (body) =>
        parseReadBody(body).some((item) => item.type === "rights")
          ? others
          : delay(1_000)
      )

      // Відкликання від адміністратора
      const triggerAt = Date.now()
      const noEpochSwitch = await boundAt(all, triggerAt)
      await revokeRole(runtime, admin.sub, r.id, "ClientReader")

      // Кінцевий стан: картка A — `removed`; у списку рядки R
      // на своїх місцях зі значеннями, решта слотів — `removed` без значень
      // (слот лишається, щоб не рухати сусідів, `docs/architecture/page-hosts.md` «Геометрія й розмітка»); сторінки R не на
      // вході
      const own = new Set(rRows.map((row) => row.id))
      const listState = async () => {
        const slots = await list.page.evaluate(() =>
          [...document.querySelectorAll("[data-row-key]")].map((node) => ({
            key: node.getAttribute("data-row-key") ?? "",
            state: node.getAttribute("data-state") ?? "",
            text: node.textContent ?? "",
          }))
        )
        return {
          own: slots
            .filter((s) => own.has(s.key) && s.state === "synced")
            .filter((s) => s.text.includes(rRow.description))
            .map((s) => s.key)
            .sort(),
          others: [
            ...new Set(
              slots.filter((s) => !own.has(s.key)).map((s) => s.state)
            ),
          ],
        }
      }
      await expect
        .poll(
          async () => ({
            cardA: await cardA.page.locator(CARD).getAttribute("data-state"),
            list: await listState(),
            cardR: await regionText(cardR.page, CARD),
            paths: all.map((o) => new URL(o.page.url()).pathname),
          }),
          { timeout: left(triggerAt), intervals: [50] }
        )
        .toEqual({
          cardA: "removed",
          list: { own: [...own].sort(), others: ["removed"] },
          cardR: expect.stringContaining(rRow.description) as unknown,
          paths: all.map((o) => o.path),
        })
      narrowCardR()

      // Механізм: кадр прав → читання `rights`, надіслане після нього в межі,
      // несе знімок без `read any` (кожна вкладка — свій рантайм)
      // Вкладка без видимих змін (своя картка R) читає права у власний
      // строк джиттера: чекаємо свідчення в журналі, межі судить помічник
      const snapshotRead = new Map<Observer, LoggedRequest>()
      for (const o of all) {
        const verdict = await readAfterFrame(
          o,
          {
            channel: userChannel(r.id),
            triggerAt,
            withinMs: RIGHTS_REACTION_MS,
            carries: (text) => {
              const rights = rightsIn(text)
              return (
                rights !== undefined &&
                !readsAny(rights) &&
                rightsVersionIn(text) !== versionBefore.get(o)
              )
            },
          },
          Math.max(
            1,
            triggerAt + SIGNAL_REACTION_MS + RIGHTS_REACTION_MS - Date.now()
          )
        )
        snapshotRead.set(o, verdict.read)
        if (o === cardR) {
          // Нові права на мить ховають і власну картку, доки її не перечитано:
          // кінцевий стан — після них, а не той, що був до них
          await appliedFrame(o, verdict.read)
          await expect
            .poll(
              async () => {
                const text = await regionText(cardR.page, CARD)
                return [rRow.code, rRow.description].filter(
                  (value) => !text.includes(value)
                )
              },
              {
                timeout: SIGNAL_REACTION_MS,
                intervals: [50],
                message: `${o.path}: the own row is back after the new rights`,
              }
            )
            .toEqual([])
        }
        if (o !== cardA) continue
        // Картка A — `removed` з перечитування без рядка (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»)
        const reread = o.log.requests.find((q) => {
          if (q.kind !== "data" || q.sentAt < verdict.read.sentAt) return false
          const at = partOfKey(q, aRow!.id)
          return at >= 0 && responseParts(q.text)[at]?.value?.rows?.length === 0
        })
        expect(reread, "the card re-read without the row").toBeDefined()
      }

      // «Жодного разу» (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»): прохід звуження ховає
      // значення в тому самому `commit`, що застосовує новий знімок прав. Тож
      // від відповіді читання `rights` з цим знімком (кадр сторінки, коли вона
      // його отримала) стан DOM на кінець наступного кадру анімації й усі
      // пізніші значень A не мають — аж до кінцевого стану. Запас у кадр —
      // розбір відповіді й рендер, не стала часу
      const shows = (text: string) =>
        text.includes(aRow!.code) ||
        text.includes(aRow!.description) ||
        A_SEED_VALUE.test(text)
      for (const o of [list, cardA]) {
        // Записи DOM — після того, як минув кадр `applied + 1`
        const applied = await appliedFrame(o, snapshotRead.get(o)!)
        const samples = await domSamples(o.page)
        const beforeTrigger = samples.filter((s) => s.at < triggerAt)
        expect(shows(beforeTrigger.at(-1)?.text ?? ""), o.path).toBe(true)
        // Стан, чинний на кінець кадру `applied + 1`, і всі пізніші
        const from = samples.findLastIndex((s) => s.frame <= applied + 1)
        const after = samples.slice(Math.max(from, 0))
        expect(after.length, o.path).toBeGreaterThan(0)
        expect(
          after.filter((s) => shows(s.text)).map((s) => s.frame - applied),
          `${o.path}: A values after the new rights (frames after the response)`
        ).toEqual([])
      }
      for (const sample of await domSamples(cardR.page))
        expect(shows(sample.text), cardR.path).toBe(false)

      // Умова меж після тригера: повторна підписка після зміни прав —
      // `subscribe` на тому самому сокеті, не нове `connect`; епоха рядків та сама
      await noEpochSwitch()
    } finally {
      await context.close()
    }
  })
})
