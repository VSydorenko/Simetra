import type { FillCause } from "simetra/model"
import { describe, expect, it, vi } from "vitest"
import { payment } from "./Payment.module.ts"

const ISSUE = { kind: "Document", name: "GoodsIssue" } as const
const NEW: FillCause = { type: "new" }

function fill(
  row: object | undefined,
  source?: { object: typeof ISSUE; id: string }
) {
  const read = vi.fn(() =>
    Promise.resolve({ rows: row === undefined ? [] : [row] })
  )
  const answer = payment.filling!({
    ...{ ctx: { read }, cause: NEW, draft: {}, source },
  } as unknown as Parameters<NonNullable<typeof payment.filling>>[0])
  return { answer: Promise.resolve(answer), read }
}

describe("a payment filled from a goods issue", () => {
  const source = { object: ISSUE, id: "i1" }

  it("takes the client, the contract and the whole amount, never the date", async () => {
    const { answer, read } = fill(
      {
        date: "2026-01-01",
        client: "c",
        contract: "k",
        amount: "50.00",
        comment: "x",
      },
      source
    )
    expect(await answer).toStrictEqual({
      values: { client: "c", contract: "k", amount: "50.00" },
    })
    expect(read).toHaveBeenCalledWith({ object: ISSUE, id: "i1" })
  })

  it("an issue without a client leaves the fields empty", async () => {
    const { answer } = fill({ client: null, amount: "50.00" }, source)
    expect(await answer).toStrictEqual({
      values: { client: null, contract: null, amount: "50.00" },
    })
  })

  it("without a source stays empty", async () => {
    const { answer, read } = fill(undefined)
    expect(await answer).toStrictEqual({})
    expect(read).not.toHaveBeenCalled()
  })
})
