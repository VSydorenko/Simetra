import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  READ_BATCH_MAX,
  type DataResponse,
  type DataTransport,
} from "simetra/model"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import {
  OBJECTS,
  TASK,
  isValued,
  key,
  seed,
  settle,
} from "../../store/__tests__/core-support"
import { createFakeSource } from "../../store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../store/testing/test-runtime"
import type { ViewSpec } from "../../store/types"
import { runtimeHandleOf } from "../handle"
import { createDataRuntime, type DataRuntimeOptions } from "../runtime"

/*
 * Межа часу читання й повтор прав після збою (`docs/architecture/client-data.md`
 * «Швидкодія», «Пакет читань»). Форма — як у застосунку: усі об'єкти читає
 * Server Function, тож права й рядки їдуть одним HTTP-запитом; окреме джерело
 * рядків (типове в `createTestRuntime`) сховало б затримку прав. Часи —
 * літерали: межа 30 с, інтервал звірки 60 с.
 */

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const go = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}
const SECOND = 1_000
const card = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})

/** Частина запиту `read`: конверт типізує її як `unknown`. */
interface ReadItem {
  readonly type: "query" | "rights" | "version"
}

interface Sent {
  /** Склад запиту: `rights+query+query`. */
  readonly parts: string
  readonly signal: AbortSignal | undefined
  /** Пізня відповідь завислого запиту: сервер відповідає зараз. */
  readonly answer: (serverHash?: string) => Promise<void>
}

function open(
  options: {
    limits?: DataRuntimeOptions["limits"]
    /** `false` — транспорт не читає `signal`: обірваний запит висить далі. */
    honours?: boolean
  } = {}
) {
  const objects = OBJECTS.map((e) => ({ ...e, rights: catalogRights() }))
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  seed(fake, 1, 50)
  const sent: Sent[] = []
  const state: { hangs: (items: readonly ReadItem[]) => boolean } = {
    hangs: () => false,
  }
  const over =
    (transport: DataTransport): DataTransport =>
    (body, requestOptions) => {
      const { request } = body
      const items = () => (request as { items: readonly ReadItem[] }).items
      if (request.type !== "read") return transport(body, requestOptions)
      const signal = requestOptions?.signal
      let resolve: (response: DataResponse) => void = () => {}
      sent.push({
        parts: items()
          .map((item) => item.type)
          .join("+"),
        signal,
        answer: async (serverHash) => {
          const response = await transport(body)
          resolve(
            serverHash === undefined ? response : { ...response, serverHash }
          )
          await settle()
        },
      })
      if (!state.hangs(items())) return transport(body)
      return new Promise((done, reject) => {
        resolve = done
        if (options.honours !== false)
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError"))
          )
      })
    }
  const catalog = testCatalog(objects)
  const { runtime } = createTestRuntime({
    fake,
    catalog,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    create: (wired) =>
      createDataRuntime({
        ...wired,
        sources: undefined,
        catalog,
        transport: over(wired.transport),
      }),
  })
  const { core } = runtimeHandleOf(runtime)
  return {
    runtime,
    core,
    fake,
    sent,
    state,
    /** Склад запитів від позиції `from`. */
    partsFrom: (from: number) => sent.slice(from).map((s) => s.parts),
    show: (n: number) => {
      const view = core.view(card(n))
      view.subscribe(() => {})
      return view
    },
    /** Сервер забирає в користувача право читати. */
    revoke() {
      fake.rightsSnapshot = {
        ...fake.rightsSnapshot,
        scopeSets: [],
        rights: [],
      }
      fake.rightsVersion = "2".repeat(64)
    },
  }
}

const hasRows = (items: readonly ReadItem[]) =>
  items.some((item) => item.type === "query")
const hasRights = (items: readonly ReadItem[]) =>
  items.some((item) => item.type === "rights")

describe("the deadline of a read", () => {
  it("fails a hung read with command.timeout 30 s after it was sent and aborts it", async () => {
    const h = open()
    h.state.hangs = hasRows
    const view = h.show(1)
    await go(29 * SECOND)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.signal?.aborted).toBe(false)
    expect(view.getSnapshot().status).toBe("loading")
    await go(1 * SECOND)
    expect(h.sent[0]!.signal?.aborted).toBe(true)
    // Перше завантаження ще повторює себе, тож `status` лишається `loading`.
    expect(view.getSnapshot().error?.code).toBe("command.timeout")
    h.runtime.dispose()
  })

  it("keeps an answer that comes before the deadline and leaves no timer of it", async () => {
    const h = open()
    h.state.hangs = hasRows
    const view = h.show(1)
    await go(15 * SECOND)
    h.state.hangs = () => false
    await h.sent[0]!.answer()
    expect(view.getSnapshot().status).toBe("ready")
    await go(20 * SECOND)
    expect(h.sent[0]!.signal?.aborted).toBe(false)
    expect(view.getSnapshot().status).toBe("ready")
    h.runtime.dispose()
  })

  it.each([true, false])(
    "frees the read slots of four hung reads (the transport honours the signal: %s)",
    async (honours) => {
      const h = open({ honours })
      const first = h.show(1)
      await go(100)
      expect(first.getSnapshot().status).toBe("ready")
      h.state.hangs = hasRows
      // Чотири запити різних ходів займають усі місця; п'ятий чекає в черзі.
      const from = h.sent.length
      for (let n = 2; n <= 6; n++) {
        h.show(n)
        await settle()
      }
      const fifth = h.core.view(card(6))
      expect(h.sent.length - from).toBe(4)
      h.state.hangs = () => false
      await go(30 * SECOND)
      expect(fifth.getSnapshot().status).toBe("ready")
      h.runtime.dispose()
    }
  )

  it("takes nothing from an answer that comes after the deadline", async () => {
    const h = open({ honours: false })
    const view = h.show(1)
    h.core.onRightsChange(() => {})
    await go(100)
    const before = h.core.rights()
    h.state.hangs = () => true
    await go(60 * SECOND)
    const late = h.sent.at(-1)!
    expect(late.parts).toBe("rights+query")
    await go(30 * SECOND)
    expect(late.signal?.aborted).toBe(true)
    // Після межі сервер відповідає на старий запит: рядок новіший, право
    // забрано, хеш сервера інший.
    h.fake.edit(TASK, key(1), { title: "late" })
    h.revoke()
    const from = h.sent.length
    await late.answer("f".repeat(64))
    expect(h.core.rights()).toBe(before)
    const [row] = view.getSnapshot().rows
    expect(row !== undefined && isValued(row) && row.values.title).not.toBe(
      "late"
    )
    // Новий хеш просив би `version` і права: цю відповідь ніхто не взяв.
    expect(h.sent.length).toBe(from)
    h.runtime.dispose()
  })

  it("aborts the hung read, refuses the queue and leaves no timer when the runtime closes", async () => {
    const h = open()
    h.state.hangs = () => true
    for (let n = 1; n <= 5; n++) {
      h.show(n)
      await settle()
    }
    expect(h.sent).toHaveLength(4)
    h.runtime.dispose()
    await settle()
    expect(h.sent.map((s) => s.signal?.aborted)).toEqual([
      true,
      true,
      true,
      true,
    ])
    // Закриття — не межа часу: причина скасування інша.
    expect(String(h.sent[0]!.signal?.reason)).toContain("closed")
    expect(h.sent).toHaveLength(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("takes the deadline from limits.readTimeoutMs", async () => {
    const h = open({ limits: { readTimeoutMs: 5 * SECOND } })
    h.state.hangs = hasRows
    const view = h.show(1)
    await go(5 * SECOND)
    expect(view.getSnapshot().error?.code).toBe("command.timeout")
    h.runtime.dispose()
  })
})

describe("the rights read after a failure", () => {
  it.each([1, READ_BATCH_MAX + 1])(
    "applies a revoked right past a neighbour that hangs every time (%i cards)",
    async (cards) => {
      const h = open()
      const view = h.show(1)
      for (let n = 2; n <= cards; n++) h.show(n)
      h.core.onRightsChange(() => {})
      await go(100)
      expect(view.getSnapshot().status).toBe("ready")
      h.state.hangs = hasRows
      h.revoke()
      const from = h.sent.length
      // Перший інтервал: права в одному запиті з рядком, що завис.
      await go(60 * SECOND)
      expect(h.sent[from]!.parts).toMatch(/^rights\+query/)
      await go(30 * SECOND)
      expect(view.getSnapshot().status).not.toBe("purged")
      // Строк знімка — інтервал від тієї відправки: права йдуть самі.
      await go(30 * SECOND)
      expect(h.partsFrom(from)).toContain("rights")
      expect(view.getSnapshot().status).toBe("purged")
      h.runtime.dispose()
    }
  )

  it("sends rights and rows in one request while nothing fails, apart after a failure, together after a success", async () => {
    const h = open()
    h.show(1)
    h.core.onRightsChange(() => {})
    await go(100)
    let from = h.sent.length
    await go(60 * SECOND)
    expect(h.partsFrom(from)).toEqual(["rights+query"])
    // Один хід: права й нова картка просяться разом.
    const ask = async (n: number) => {
      from = h.sent.length
      h.core.requestRights()
      h.show(n)
      await settle()
      return h.partsFrom(from)
    }
    expect(await ask(2)).toEqual(["rights+query"])
    h.state.hangs = hasRights
    expect(await ask(3)).toEqual(["rights+query"])
    h.state.hangs = () => false
    await go(30 * SECOND)
    // Права — першими: у черзі обмежувача вони не чекають сусіда.
    expect(await ask(4)).toEqual(["rights", "query"])
    expect(await ask(5)).toEqual(["rights+query"])
    h.runtime.dispose()
  })

  it("delivers the rights read apart before its neighbour answers", async () => {
    const h = open()
    const view = h.show(1)
    await go(100)
    h.state.hangs = hasRights
    h.core.requestRights()
    await go(30 * SECOND)
    h.state.hangs = hasRows
    h.revoke()
    h.core.requestRights()
    h.show(2)
    await settle()
    expect(h.partsFrom(h.sent.length - 2)).toEqual(["rights", "query"])
    expect(view.getSnapshot().status).toBe("purged")
    h.runtime.dispose()
  })
})
