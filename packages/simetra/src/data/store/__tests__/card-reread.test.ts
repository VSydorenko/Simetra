import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cardStore, type RereadAnswer } from "../../card-reader"
import { DISCARDS_MAX, DISCARD_PAUSE_MS } from "../session"
import {
  TASK,
  isCard,
  isSection,
  key,
  readsOf,
  seed,
  setup,
  settle,
} from "./core-support"

// `reread()` картки (план #1260, Р-1260-3): «прочитано» — лише застосована
// відповідь читання, яке почалося після виклику. Кожен випадок спершу доводить,
// що стан вигляду досягнуто, і лише тоді судить відповідь.

const K = key(1)
const EA = "00000000-0000-4000-8000-00000000000a"
const EB = "00000000-0000-4000-8000-00000000000b"

const cores: { close(reason: "disposed"): void }[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  for (const core of cores.splice(0)) core.close("disposed")
  vi.useRealTimers()
})

function harness(options: Parameters<typeof setup>[0] = {}) {
  const h = setup({ mode: "manual", ...options })
  cores.push(h.core)
  seed(h.fake, 1, 1)
  h.fake.setLines(TASK, K, "lines", [{ ref: key(11), qty: 1 }])
  const card = (tabularSections: readonly string[] = []) =>
    cardStore(h.core, undefined, { object: TASK, id: K, tabularSections })
  /** Відповідає на все, що летить, доки нових читань немає. */
  const drain = async () => {
    await settle()
    while (h.fake.pending.length > 0) {
      h.fake.deliverAll()
      await settle()
    }
  }
  /** Картка, прочитана й спокійна. */
  const loaded = async (tabularSections?: readonly string[]) => {
    const reader = card(tabularSections)
    const release = reader.subscribe(() => {})
    await drain()
    expect(reader.getSnapshot().status).toBe("ready")
    return { reader, release }
  }
  const cards = () => readsOf(h.fake, TASK).filter(isCard).length
  return { ...h, card, drain, loaded, cards }
}

/** Відповідь і чи вже осіла. */
function watch(promise: Promise<RereadAnswer>) {
  const seen: { answer: RereadAnswer | undefined } = { answer: undefined }
  void promise.then((answer) => (seen.answer = answer))
  return seen
}

const titleOf = (reader: ReturnType<typeof cardStore>) => {
  const { row } = reader.getSnapshot()
  return row !== undefined && "values" in row ? row.values.title : undefined
}

const linesOf = (reader: ReturnType<typeof cardStore>) =>
  reader.getSnapshot().tabularSections.lines?.lines.length

const completeOf = (reader: ReturnType<typeof cardStore>) =>
  reader.getSnapshot().tabularSections.lines?.complete

describe("reread — прочитано", () => {
  it("завантажений вигляд: одне нове читання; знімок уже несе його відповідь", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    const before = h.cards()
    h.fake.edit(TASK, K, { title: "new" })
    const seen = watch(reader.reread())
    await settle()
    expect(h.cards()).toBe(before + 1)
    expect(seen.answer).toBeUndefined()
    let shown: unknown
    void reader.reread().then(() => (shown = titleOf(reader)))
    await h.drain()
    expect(seen.answer).toBe("read")
    expect(shown).toBe("new")
  })

  it("перше завантаження в польоті: його відповідь не рахується, йде ще одне читання", async () => {
    const h = harness()
    const reader = h.card()
    reader.subscribe(() => {})
    await settle()
    expect(h.cards()).toBe(1)
    expect(reader.getSnapshot().status).toBe("loading")
    const seen = watch(reader.reread())
    h.fake.take().answer()
    await settle()
    // Стан досягнуто: перша відповідь застосована, картка показує рядок.
    expect(titleOf(reader)).toBe("t1")
    expect(seen.answer).toBeUndefined()
    expect(h.cards()).toBe(2)
    await h.drain()
    expect(seen.answer).toBe("read")
  })

  it("перечитування завантаженого вигляду вже летить: його відповідь не рахується", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    reader.refresh()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const seen = watch(reader.reread())
    h.fake.take().answer()
    await settle()
    expect(seen.answer).toBeUndefined()
    await h.drain()
    expect(seen.answer).toBe("read")
  })

  it("системне перечитування, яке летить, витіснено: рахується лише нове читання", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const seen = watch(reader.reread())
    await settle()
    expect(h.fake.pending).toHaveLength(2)
    h.fake.take(0).answer()
    await settle()
    expect(seen.answer).toBeUndefined()
    await h.drain()
    expect(seen.answer).toBe("read")
  })

  it("наступне завантаження вже в черзі іншого виклику: обидві обіцянки осідають ним", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    reader.refresh()
    await settle()
    const first = watch(reader.reread())
    const second = watch(reader.reread())
    const before = h.cards()
    await h.drain()
    expect(h.cards()).toBe(before + 1)
    expect([first.answer, second.answer]).toEqual(["read", "read"])
  })

  it("перше завантаження впало: reread читає знову", async () => {
    const h = harness()
    const reader = h.card()
    reader.subscribe(() => {})
    await settle()
    h.fake.take().fail({ code: "command.busy" })
    await settle()
    expect(reader.getSnapshot().status).toBe("error")
    const seen = watch(reader.reread())
    await h.drain()
    expect(seen.answer).toBe("read")
    expect(titleOf(reader)).toBe("t1")
  })

  it("рядка немає: «прочитано» з порожньою карткою", async () => {
    const h = harness()
    const reader = cardStore(h.core, undefined, { object: TASK, id: key(9) })
    reader.subscribe(() => {})
    await h.drain()
    const seen = watch(reader.reread())
    await h.drain()
    expect(seen.answer).toBe("read")
    expect(reader.getSnapshot().row).toBeUndefined()
  })

  it("purged: відкривається знову", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    expect(reader.getSnapshot().status).toBe("purged")
    const seen = watch(reader.reread())
    await h.drain()
    expect(seen.answer).toBe("read")
    expect(titleOf(reader)).toBe("t1")
  })

  it("усі вигляди картки: доки ТЧ не прочитана, відповіді немає", async () => {
    const h = harness()
    const { reader } = await h.loaded(["lines"])
    const seen = watch(reader.reread())
    await settle()
    const section = h.fake.pending.filter(isSection)
    expect(section.length).toBeGreaterThan(0)
    for (const read of h.fake.pending.filter((r) => !isSection(r)))
      h.fake.take((r) => r === read).answer()
    await settle()
    expect(seen.answer).toBeUndefined()
    await h.drain()
    expect(seen.answer).toBe("read")
  })
})

// Шапка й ТЧ осідають у різні миті, а відповідь — про картку цілком.
describe("reread — усі вигляди в одну мить", () => {
  /** Шапка вже летить, `reread()` ставить її в чергу, а ТЧ відповіла першою. */
  async function sectionFirst() {
    // Без відомої епохи версій ядро не підтверджує жодного рядка (`complete`).
    const h = harness({ epoch: EA })
    const { reader } = await h.loaded(["lines"])
    h.core.view({ kind: "card", object: TASK, key: K }).refresh()
    await settle()
    const old = [...h.fake.pending]
    expect(old).toHaveLength(1)
    const seen = watch(reader.reread())
    await settle()
    for (const read of h.fake.pending.filter((r) => !old.includes(r)))
      h.fake.take((r) => r === read).answer()
    await settle()
    // Стан досягнуто: ТЧ прочитано, шапка ще летить.
    expect(h.fake.pending).toEqual(old)
    expect(seen.answer).toBeUndefined()
    return { ...h, reader, seen }
  }

  it("шапка принесла новішу версію, ніж ТЧ: відповідь чекає нового читання ТЧ", async () => {
    const h = await sectionFirst()
    // v2 приносить наступник: нове читання ТЧ тоді йде окремим запитом, а не
    // разом із шапкою, і шапка осідає першою.
    h.fake.take().answer()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.fake.edit(TASK, K, { title: "v2" })
    h.fake.setLines(TASK, K, "lines", [
      { ref: key(11), qty: 1 },
      { ref: key(12), qty: 2 },
    ])
    h.fake.take().answer()
    await settle()
    expect(titleOf(h.reader)).toBe("v2")
    expect(linesOf(h.reader)).toBe(1)
    expect(completeOf(h.reader)).toBe(false)
    expect(h.fake.pending.some(isSection)).toBe(true)
    expect(h.seen.answer).toBeUndefined()
    await h.drain()
    expect(h.seen.answer).toBe("read")
    expect(linesOf(h.reader)).toBe(2)
    expect(completeOf(h.reader)).toBe(true)
  })

  it("purge після відповіді ТЧ, картку відкрито знову, ТЧ збійнула: не прочитано", async () => {
    const h = await sectionFirst()
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    h.reader.refresh()
    await settle()
    while (h.fake.pending.length > 0) {
      const read = h.fake.take()
      if (isSection(read)) read.fail({ code: "command.busy" })
      else read.answer()
      await settle()
    }
    // Стан досягнуто: шапка знову є, а ТЧ порожня через збій.
    expect(titleOf(h.reader)).toBe("t1")
    expect(h.reader.getSnapshot().status).toBe("error")
    expect(h.seen.answer).toBe("not-read")
  })

  it("новіше за прочитане вже відоме: «прочитано», а рядок застарілий", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    const seen = watch(reader.reread())
    await settle()
    const read = h.fake.take()
    h.core.commit((w) => w.markStale(TASK, [K], 99), h.core.token())
    read.answer()
    await settle()
    expect(reader.getSnapshot().row?.state).toBe("stale")
    expect(seen.answer).toBe("read")
  })
})

describe("reread — не прочитано", () => {
  it("збій читання; рядок показано попередній", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    const seen = watch(reader.reread())
    await settle()
    h.fake.take().fail({ code: "command.busy" })
    await settle()
    expect(seen.answer).toBe("not-read")
    expect(titleOf(reader)).toBe("t1")
  })

  it("збій читання самої ТЧ", async () => {
    const h = harness()
    const { reader } = await h.loaded(["lines"])
    const seen = watch(reader.reread())
    await settle()
    for (const read of h.fake.pending.filter(isSection))
      h.fake.take((r) => r === read).fail({ code: "command.busy" })
    await h.drain()
    expect(seen.answer).toBe("not-read")
  })

  it("вигляд ніхто не тримає: нічого не читає", async () => {
    const h = harness()
    const reader = h.card()
    const seen = watch(reader.reread())
    await settle()
    expect(seen.answer).toBe("not-read")
    expect(h.cards()).toBe(0)
  })

  it.each(["картка завантажена", "перше завантаження впало"])(
    "шлюз відмовляє читанню несумісного об'єкта: %s",
    async (state) => {
      const h = harness()
      const reader = h.card()
      reader.subscribe(() => {})
      await settle()
      if (state === "картка завантажена") h.fake.take().answer()
      else h.fake.take().fail({ code: "command.busy" })
      await settle()
      h.core.staleClient(TASK)
      await settle()
      expect(reader.getSnapshot().isStale).toBe(true)
      const before = h.cards()
      const seen = watch(reader.reread())
      await settle()
      expect(seen.answer).toBe("not-read")
      expect(h.cards()).toBe(before)
    }
  )

  it.each(["у польоті", "у черзі"])(
    "вигляд звільнено, поки читання %s",
    async (where) => {
      const h = harness({ limits: { releaseDelayMs: 10 } })
      const { reader, release } = await h.loaded()
      if (where === "у черзі") {
        reader.refresh()
        await settle()
      }
      const seen = watch(reader.reread())
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      release()
      await vi.advanceTimersByTimeAsync(11)
      await settle()
      expect(seen.answer).toBe("not-read")
    }
  )

  it("старе читання летить, а новому шлюз відмовив: відповідь старого не рахується", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    reader.refresh()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.core.staleClient(TASK)
    const seen = watch(reader.reread())
    await h.drain()
    expect(seen.answer).toBe("not-read")
  })

  it("об'єкт став несумісним, поки reread чекає в черзі: відповідь старого читання не рахується", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    reader.refresh()
    await settle()
    const seen = watch(reader.reread())
    h.core.staleClient(TASK)
    await h.drain()
    expect(seen.answer).toBe("not-read")
  })

  it("летить системне перечитування, а шлюз відмовив: осідають обидві обіцянки", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.core.staleClient(TASK)
    const first = watch(reader.reread())
    const second = watch(reader.reread())
    await settle()
    // Стан досягнуто: обидві чекають чужого польоту.
    expect([first.answer, second.answer]).toEqual([undefined, undefined])
    await h.drain()
    expect([first.answer, second.answer]).toEqual(["not-read", "not-read"])
  })

  it("вимога підтвердження, яку схована вкладка відкладає, лишилась", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    const seen = watch(reader.reread())
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.core.setVisible({ kind: "card", object: TASK, key: K }, false)
    h.core.commit((w) => {
      w.hide(TASK, [key(2)])
      w.markViews(TASK, { unconfirmedSince: h.core.readEpoch() + 1 })
    }, h.core.token())
    h.fake.take().answer()
    await settle()
    // Стан досягнуто: відповідь застосовано, нового читання немає.
    expect(h.fake.pending).toHaveLength(0)
    expect(seen.answer).toBe("not-read")
  })

  // Перше читання застосовано, а обіцянка ще чекає наступного: доказ уже є, тож
  // судити мусить теперішній стан вигляду.
  it.each(["purged", "нове відкриття впало"])(
    "читання застосовано, далі purge: %s",
    async (then) => {
      const h = harness()
      const { reader } = await h.loaded()
      const seen = watch(reader.reread())
      await settle()
      reader.refresh()
      h.fake.edit(TASK, K, { title: "applied" })
      h.fake.take().answer()
      await settle()
      expect(titleOf(reader)).toBe("applied")
      expect(seen.answer).toBeUndefined()
      expect(h.fake.pending).toHaveLength(1)
      h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
      if (then !== "purged") reader.refresh()
      while (h.fake.pending.length > 0) {
        h.fake.take().fail({ code: "command.busy" })
        await settle()
      }
      expect(seen.answer).toBe("not-read")
      expect(reader.getSnapshot().status).toBe(
        then === "purged" ? "purged" : "error"
      )
    }
  )

  it("purge у тому самому такті, що й застосована відповідь", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    let applied = false
    reader.subscribe(() => {
      if (applied || titleOf(reader) !== "applied") return
      applied = true
      h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    })
    const seen = watch(reader.reread())
    await settle()
    h.fake.edit(TASK, K, { title: "applied" })
    h.fake.take().answer()
    await settle()
    expect(applied).toBe(true)
    expect(seen.answer).toBe("not-read")
  })

  it("purge після старту й невдале нове відкриття", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    const seen = watch(reader.reread())
    await settle()
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    await h.drain()
    expect(seen.answer).toBe("not-read")
    expect(reader.getSnapshot().row).toBeUndefined()
  })

  it("відповіді покинутої епохи відкинуто до межі; повернення чинної — «прочитано»", async () => {
    const outcome = async (recovers: boolean) => {
      const h = harness({ epoch: EA })
      const { reader } = await h.loaded()
      h.fake.epoch = EB
      const switched = watch(reader.reread())
      await h.drain()
      expect(switched.answer).toBe("read")
      h.fake.epoch = EA
      const seen = watch(reader.reread())
      await settle()
      h.fake.deliverAll()
      await settle()
      // Стан досягнуто: відповідь є, але її відкинуто, і йде пауза.
      expect(h.fake.pending).toHaveLength(0)
      expect(seen.answer).toBeUndefined()
      if (recovers) h.fake.epoch = EB
      // Рівно пауза повтору, що подвоюється: довший крок дав би таймаут
      // читання, на яке ще не відповіли.
      for (let i = 0; i < DISCARDS_MAX && seen.answer === undefined; i++) {
        await vi.advanceTimersByTimeAsync(DISCARD_PAUSE_MS * 2 ** i)
        await h.drain()
      }
      return seen.answer
    }
    expect(await outcome(true)).toBe("read")
    expect(await outcome(false)).toBe("not-read")
  })
})

describe("reread — закрито", () => {
  it.each(["у польоті", "у черзі"])(
    "рантайм закрито, поки читання %s",
    async (where) => {
      const h = harness()
      const { reader } = await h.loaded()
      if (where === "у черзі") {
        reader.refresh()
        await settle()
      }
      const seen = watch(reader.reread())
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      h.core.close("disposed")
      await settle()
      expect(seen.answer).toBe("closed")
    }
  )

  it("ключа немає: читати нічого, тож не «прочитано»", async () => {
    const h = harness()
    const none = cardStore(h.core, undefined, { object: TASK, id: null })
    expect(await none.reread()).toBe("not-read")
    expect(h.cards()).toBe(0)
  })

  it("рантайм уже закрито або його немає", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    h.core.close("disposed")
    expect(await reader.reread()).toBe("closed")
    const none = cardStore(undefined, "signed-out", { object: TASK, id: K })
    expect(await none.reread()).toBe("closed")
    expect(none.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "signed-out",
    })
  })
})

describe("знімок читача", () => {
  it("той самий об'єкт, доки нічого не змінилось; слухач закриття бачить уже нередаговану картку", async () => {
    const h = harness()
    const { reader } = await h.loaded()
    const shown = reader.getSnapshot()
    expect(reader.getSnapshot()).toBe(shown)
    expect(shown.editable).toBe(true)
    const heard: string[] = []
    reader.subscribe(() => heard.push(reader.getSnapshot().writable))
    h.core.close("disposed")
    expect(heard).toEqual(["stale-client"])
    expect(reader.now()).toEqual({ row: undefined, purged: true })
  })
})
