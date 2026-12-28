import type { CommandError } from "simetra/model"
import { describe, expect, it } from "vitest"
import { coreInternals } from "../core"
import { mutationStatus } from "../mutation-status"
import type { CoreLimits, Mutation } from "../types"
import { S, TASK, key, settle, watch } from "./core-support"
import {
  K,
  cardOf,
  harness,
  holdReads,
  mounted,
  rowOf,
} from "./overlay-harness"

/*
 * Текст застосунку й нестача у відмові — теж значення (спека життєвого циклу
 * §5.4): вони зникають разом зі значеннями мутації. Кожне місце, де журнал
 * тримає відмову, має свій випадок: пропущене лишило б чужі дані на екрані
 * людини, що втратила доступ до рядка.
 */

const TEXT = "Борг клієнта 125 000"
const BARE = {
  code: "command.rejected",
  reason: "client-debt",
  fate: "not_applied",
  operation: "update",
} as const
const TOLD: CommandError = {
  ...BARE,
  // `path` мають інші коди, а `message` ще є на дроті: зникає кожне поле.
  path: "title",
  pathKind: "attribute",
  message: { uk: TEXT },
  problems: [
    { code: "client-debt", path: "title", message: { uk: TEXT } },
    { code: "fill.required", path: "lines.1.qty" },
  ],
  problemsTruncated: true,
  shortage: {
    register: { kind: "AccumulationRegister", name: "Stock" },
    resource: "quantity",
    key: { product: TEXT },
  },
}
/** Та сама відмова з кодом, який можна повторити. */
const BUSY = { ...TOLD, code: "command.busy" } as const

async function open(error: CommandError = TOLD, limits?: Partial<CoreLimits>) {
  const h = harness(limits)
  const { card, seen, version } = await mounted(h)
  h.port.hold = true
  h.port.refuse = error
  const edit = (values = { title: "b" }) =>
    h.core.update(TASK, K, values, { expectedVersion: version })
  const answer = async () => {
    h.port.release()
    await settle()
  }
  return {
    h,
    card,
    /** Останній вигляд відпустив рядок, і слот пішов зі сховища. */
    async dropSlot() {
      seen.unsubscribe()
      await new Promise((resolve) => setTimeout(resolve, 40))
      await settle()
      expect(
        coreInternals(h.core).objects.get(TASK)!.rows.get(K)
      ).toBeUndefined()
    },
    edit,
    answer,
    purge: () =>
      h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token()),
    async refused() {
      const m = edit()
      await answer()
      // Без цього випадок доводив би, що тексту не було й до стирання.
      expect(errorOf(m)).toEqual(error)
      return m
    },
  }
}

/** Картку відкрито знову: читання каже, що рядка немає. */
async function reopened(h: Awaited<ReturnType<typeof open>>["h"], id = K) {
  const card = cardOf(h.core, id)
  watch(card)
  await settle()
  expect(card.getSnapshot().rows).toEqual([])
}

const statusOf = (m: Mutation) => mutationStatus(m)
const errorOf = (m: Mutation): unknown => {
  const status = statusOf(m)
  if ("error" in status) return status.error
  return "result" in status && !status.result.ok
    ? status.result.error
    : undefined
}

describe("the text of a refusal goes with the values", () => {
  it("a purge while the refusal is on the screen", async () => {
    const t = await open()
    const m = await t.refused()
    t.purge()
    expect(errorOf(m)).toEqual(BARE)
    expect(statusOf(m).state).toBe("failed")
  })

  it("the row became unavailable: its view too", async () => {
    const t = await open()
    const m = await t.refused()
    expect(JSON.stringify(rowOf(t.card))).toContain(TEXT)
    t.h.fake.setVisibleScopes([])
    t.card.refresh()
    await settle()
    expect(rowOf(t.card).state).toBe("removed")
    expect(errorOf(m)).toEqual(BARE)
    expect(JSON.stringify(rowOf(t.card))).not.toContain(TEXT)
  })

  it("a row whose access is being checked gives none; confirmed, it gives the refusal back", async () => {
    const t = await open()
    const m = await t.refused()
    holdReads(t.h.fake)
    t.h.core.commit((w) => w.hide(TASK, [K]), t.h.core.token())
    await settle()
    expect(rowOf(t.card).state).toBe("hidden")
    expect(JSON.stringify(rowOf(t.card))).not.toContain(TEXT)
    expect(errorOf(m)).toEqual(BARE)
    t.h.fake.hold = undefined
    t.h.fake.deliverAll()
    t.card.refresh()
    await settle()
    expect(rowOf(t.card).state).not.toBe("hidden")
    expect(errorOf(m)).toEqual(TOLD)
  })

  // Відповідь після зникнення слота: доступу так ніхто й не підтвердив.
  it("the slot of a hidden row is dropped before the refusal: neither the status nor settled has it", async () => {
    const t = await open(TOLD, { releaseDelayMs: 10 })
    const m = t.edit()
    holdReads(t.h.fake)
    t.h.core.commit((w) => w.hide(TASK, [K]), t.h.core.token())
    await t.dropSlot()
    await t.answer()
    expect(errorOf(m)).toEqual(BARE)
    expect(await m.settled).toEqual({ ok: false, error: BARE })
  })

  it("the slot of a row with values is dropped before the refusal: the text stays", async () => {
    const t = await open(TOLD, { releaseDelayMs: 10 })
    const m = t.edit()
    await t.dropSlot()
    await t.answer()
    expect(errorOf(m)).toEqual(TOLD)
  })

  it("the slot of a hidden row is dropped with its last view: the text does not return", async () => {
    const t = await open(TOLD, { releaseDelayMs: 10 })
    const m = await t.refused()
    holdReads(t.h.fake)
    t.h.core.commit((w) => w.hide(TASK, [K]), t.h.core.token())
    await t.dropSlot()
    expect(errorOf(m)).toEqual(BARE)
  })

  // Слот пішов видимим, а доступ зник потім: каже про це лише нове читання.
  describe("the access is lost after the last view has gone", () => {
    const lose = async (t: Awaited<ReturnType<typeof open>>) => {
      await t.dropSlot()
      t.h.fake.setVisibleScopes([])
      await reopened(t.h)
    }

    it("a refusal already told", async () => {
      const t = await open(TOLD, { releaseDelayMs: 10 })
      const m = await t.refused()
      await lose(t)
      expect(errorOf(m)).toEqual(BARE)
    })

    it("a refusal yet to come: settled has none too", async () => {
      const t = await open(TOLD, { releaseDelayMs: 10 })
      const m = t.edit()
      await lose(t)
      await t.answer()
      expect(errorOf(m)).toEqual(BARE)
      expect(await m.settled).toEqual({ ok: false, error: BARE })
    })

    it("a new row not in the base yet keeps its refusal", async () => {
      const t = await open()
      const m = t.h.core.create(TASK, { title: "n" }, {
        key: key(9),
        scope: S,
      } as never)
      await reopened(t.h, key(9))
      await t.answer()
      expect(errorOf(m)).toEqual(TOLD)
    })
  })

  it.each(["command.rejected", "command.busy"] as const)(
    "%s with an unknown fate over a hidden row: the status has none",
    async (code) => {
      const t = await open({ ...TOLD, code, fate: "unknown" })
      const m = t.edit()
      await t.answer()
      holdReads(t.h.fake)
      t.h.core.commit((w) => w.hide(TASK, [K]), t.h.core.token())
      await settle()
      expect(statusOf(m).state).toBe("unknown")
      expect(errorOf(m)).toEqual({ ...BARE, code, fate: "unknown" })
    }
  )

  it("the refusal comes over a hidden row: settled has none", async () => {
    const t = await open()
    const m = t.edit()
    holdReads(t.h.fake)
    t.h.core.commit((w) => w.hide(TASK, [K]), t.h.core.token())
    await t.answer()
    expect(await m.settled).toEqual({ ok: false, error: BARE })
  })

  it("the answer comes after the purge: neither the status nor settled has it", async () => {
    const t = await open()
    const m = t.edit()
    t.purge()
    await t.answer()
    expect(errorOf(m)).toEqual(BARE)
    expect(await m.settled).toEqual({ ok: false, error: BARE })
  })

  it("a refused create, by the purge of its scope", async () => {
    const t = await open()
    const m = t.h.core.create(TASK, { title: "n" }, {
      key: key(9),
      scope: S,
    } as never)
    await t.answer()
    expect(errorOf(m)).toEqual(TOLD)
    t.h.core.commit((w) => w.purge(TASK, { scope: S }), t.h.core.token())
    expect(errorOf(m)).toEqual(BARE)
  })
})

// Поза журналом стирання мутації вже не знайде.
describe("a mutation outside the journal keeps no text", () => {
  it("cancelled after the refusal", async () => {
    const t = await open()
    const m = await t.refused()
    const status = statusOf(m)
    expect("cancel" in status && status.cancel?.()).toBe(true)
    expect(statusOf(m).state).toBe("settled")
    expect(errorOf(m)).toEqual(BARE)
  })

  it("cancelled in flight: the late refusal reaches settled without it", async () => {
    const t = await open()
    const m = t.edit()
    t.h.fake.setVisibleScopes([])
    t.card.refresh()
    await settle()
    const status = statusOf(m)
    expect("cancel" in status && status.cancel?.()).toBe(true)
    await t.answer()
    expect(await m.settled).toEqual({ ok: false, error: BARE })
  })

  it("dismissed with an unknown fate", async () => {
    const t = await open({ ...TOLD, fate: "unknown" })
    const m = t.edit()
    await t.answer()
    const status = statusOf(m)
    expect("dismiss" in status && status.dismiss?.()).toBe(true)
    expect(errorOf(m)).toEqual({ ...BARE, fate: "unknown" })
  })

  it("replaced by a newer mutation", async () => {
    const t = await open()
    const m = await t.refused()
    t.edit({ title: "c" })
    expect(statusOf(m).state).toBe("settled")
    expect(errorOf(m)).toEqual(BARE)
  })

  it("its attempt replaced by a retry", async () => {
    const t = await open(BUSY)
    const m = await t.refused()
    const status = statusOf(m)
    expect("retry" in status && status.retry?.()).toBeTruthy()
    expect(statusOf(m).state).toBe("settled")
    expect(errorOf(m)).toEqual({ ...BARE, code: "command.busy" })
  })

  it("the core closed over it", async () => {
    const t = await open()
    const m = await t.refused()
    t.h.core.close("disposed")
    const status = statusOf(m)
    if ("dismiss" in status) status.dismiss?.()
    expect(statusOf(m).state).toBe("settled")
    expect(errorOf(m)).toEqual(BARE)
  })
})
