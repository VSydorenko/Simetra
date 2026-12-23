import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { modelRun, settleRuns } from "./core-support"
import { REVALIDATE_MS, type Profile, type Step } from "./core-model-steps"
import { runModel } from "./core-model"
import { resetWriteCounters, writeCounters } from "./journal-model"
import {
  coreJournalJudgements,
  resetCoreJournalJudgements,
} from "./core-model-judged"

/*
 * Входи суддів журналу в раннері ядра (спека #810 §5.8, `core-model-judged.ts`):
 * спрямовані реплеї контрприкладів випадкового пошуку, які закріплений сид
 * запису не проходить. Кожен — один факт адаптера (джерело стирання, ключ,
 * який тримає перечитування підтвердження); без нього суддя засуджує
 * нинішній код хибно, тож реплей червоніє, коли факт адаптера зламано.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

const replay = (
  steps: Step[],
  preloaded: boolean,
  profile: Profile,
  beforeWrite: boolean
) =>
  modelRun(
    runModel(
      steps,
      preloaded,
      profile,
      [],
      true,
      true,
      true,
      REVALIDATE_MS,
      true,
      { beforeWrite }
    )
  )

describe("the journal judges in the core runner read the facts of the run", () => {
  // Ключ `removed` приходить у відповіді списку кількох ключів, яка його не
  // містить: ядро могло стерти чергу ключа, модель цього не бачить (Н-2,
  // спека #810 §5.11) — виклик над `removed` лишається «невідомо», таблиця дій його не
  // судить.
  it("a list answer without a removed key leaves a call made over it unknown (Н-2)", async () => {
    resetCoreJournalJudgements()
    await replay(
      [
        { t: "move", k: 0 },
        { t: "race", group: 0, settle: "now" },
        { t: "answer", pick: 0, how: "missing", at: 1 },
        { t: "update", k: 0, lazy: false, base: 0 },
      ],
      true,
      "full",
      false
    )
    expect(
      coreJournalJudgements.unknown["таблиця дій"]["Н-2"] ?? 0
    ).toBeGreaterThan(0)
  })

  // Стирання пари (`eraseScope`) бере ключі за мутаціями з полями в журналі,
  // що стартували в її скоупі; осіла мутація ключа (поза журналом) черги не
  // стирає.
  it("a scope erasure picks keys only by calls in the journal", async () => {
    await replay(
      [
        { t: "write", k: 3, lazy: false, base: 2, based: true, same: true },
        { t: "access", which: 1 },
        { t: "ownFirst", scope: 0 },
        { t: "answer", pick: 4, how: "stale", at: 4 },
        { t: "update", k: 3, lazy: false, base: 0 },
        { t: "run", pick: 3, how: "forbidden", at: 0 },
        { t: "chanAuth", ch: 0 },
      ],
      false,
      "scroll",
      true
    )
  })

  // Обмежувач читань повний, а читання списку з кількома ключами — не
  // перечитування підтвердження (воно — одним ключем): ключ зайнятий, а
  // виклик, що покриває відмову, журналу не росте й на ньому.
  it("a list read of several keys is not the confirming re-read waiting in the limiter", async () => {
    await replay(
      [
        { t: "rights", what: "hold", object: 2, scope: 1 },
        { t: "write", k: 0, lazy: false, base: 1, based: true, same: true },
        { t: "onMutation", pick: 1, what: "purge" },
        { t: "write", k: 4, lazy: true, base: 0, based: true, same: false },
        { t: "hide", org: true, k: 3 },
        { t: "write", k: 2, lazy: false, base: 1, based: true, same: false },
        { t: "write", k: 2, lazy: false, base: 1, based: true, same: false },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 0, lazy: false, base: 1, based: true, same: false },
        { t: "update", k: 4, lazy: true, base: 0 },
        { t: "answer", pick: 6, how: "ok", at: 0 },
        { t: "churn", v: 7, scroll: true },
        { t: "mark", k: 2, mark: true, base: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "race", group: 5, settle: "later" },
        { t: "answer", pick: 0, how: "stale", at: 1 },
        { t: "answer", pick: 6, how: "ok", at: 6 },
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
      ],
      true,
      "full",
      true
    )
  })
  // «Не доказ» (спека #810 §5.12): `overwrite` нинішній код не дає, тож його судження
  // стало-істинне. Конфлікт з відомим `server` і відмова `failed` дають на
  // кожній перевірці по три судження дій, які код може дати; судження
  // `overwrite` не бере ні вимогливий лічильник, ні вибачення ЗП-4.
  it("a judgement without proof is counted by no counter", async () => {
    resetCoreJournalJudgements()
    await replay(
      [
        { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
        { t: "run", pick: 0, how: "conflict", at: 0 },
        { t: "write", k: 1, lazy: false, base: 0, based: false, same: false },
        { t: "run", pick: 0, how: "forbidden", at: 0 },
      ],
      true,
      "full",
      false
    )
    // Число суджень залежить від кількості перевірок раннера, тож судимо
    // відношення: кожне суджене — вимогливе, а вибачень ЗП-4 немає.
    const { demanding, judged } = coreJournalJudgements
    expect(demanding["таблиця дій"]).toBeGreaterThan(0)
    expect(judged["таблиця дій"]).toBe(demanding["таблиця дій"])
    expect(coreJournalJudgements.fired["ЗП-4"]).toBe(0)
  })

  // Сид пошуку 7 (звужено): відповідь «рядка немає» на ключ, чий рядок уже
  // `removed`, — повторна в епізоді `removed` (Н-1). Чи стерло ядро чергу
  // знову, з публічних фактів не видно: таблиця дій над нею не судить, а рахує
  // «невідомо»; НТП судить далі вимогливо — базу викликача це не міняє.
  it("a repeated answer «no row» in a removed episode is unknown (Н-1), not an erasure", async () => {
    resetCoreJournalJudgements()
    await replay(
      [
        { t: "sub", v: 3 },
        { t: "answer", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "write", k: 2, lazy: false, base: 0, based: true, same: false },
        { t: "answer", pick: 0, how: "missing", at: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
        { t: "answer", pick: 0, how: "stale", at: 0 },
        { t: "mark", k: 2, mark: false, base: 0 },
        {
          t: "signal",
          org: false,
          k: 0,
          op: "update",
          ch: 0,
          ver: 0,
          change: false,
        },
        { t: "follow", pick: 0 },
        { t: "edit", k: 0, title: 0 },
      ],
      false,
      "full",
      false
    )
    expect(
      coreJournalJudgements.unknown["таблиця дій"]["Н-1"] ?? 0
    ).toBeGreaterThan(0)
    expect(coreJournalJudgements.demanding["НТП (а)"]).toBeGreaterThan(0)
  })

  // Тонкі лічильники закріпленого `write` тримають спрямовані прогони: зсув
  // шляху сида не має ні валити стан, ні тихо його губити.
  const write: Step = {
    t: "write",
    k: 0,
    lazy: false,
    base: 0,
    based: true,
    same: false,
  }
  const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }

  it("the server's CAS refuses an edit whose field changed while its run flew", async () => {
    resetWriteCounters()
    await replay(
      [
        write,
        { t: "edit", k: 0, title: 0 },
        { t: "run", pick: 0, how: "ok", at: 0 },
      ],
      true,
      "full",
      false
    )
    expect(writeCounters.fieldsRefusals).toBe(1)
  })

  it("a repeated answer «no row» of a removed slot erases the edit made over it", async () => {
    resetWriteCounters()
    const refresh: Step = { t: "refresh", v: 0, showNew: false }
    await replay(
      [{ t: "delete", k: 0 }, refresh, answer, write, refresh, answer, answer],
      true,
      "full",
      false
    )
    expect(writeCounters.removedErasures).toBe(1)
  })
})
