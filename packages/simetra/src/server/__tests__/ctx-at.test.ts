import {
  CommandFailure,
  type BeforeWriteContext,
  type ObjectModule,
  type RuntimeCatalog,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import type { Answer } from "./fake-database"
import { catalog } from "./fixtures"
import { HARNESS_NOW, commandClaims, create, session, setup } from "./harness"

/**
 * `ctx.at`: момент, на який хук читає ціни й регістри, за датою документа.
 */
describe("ctx.at", () => {
  /**
   * Що дав `ctx.at` у `beforeWrite` за годинником бази `now`. Типовий пояс —
   * Київ: доба 2026-03-29 має 23 години, 2026-10-25 — 25.
   */
  async function inBeforeWrite(
    act: (ctx: BeforeWriteContext) => unknown,
    now: string | null = HARNESS_NOW,
    timezone = "Europe/Kyiv"
  ) {
    let given: unknown
    const clock: Answer = now === null ? {} : { rows: [{ now }] }
    const { runtime, log } = await setup(
      (text) => (text === commandClaims().text ? clock : undefined),
      {
        catalog: { ...catalog, timezone } satisfies RuntimeCatalog,
        objectModules: {
          "Catalog.Client": {
            beforeWrite: ({ ctx, draft }) => {
              given = act(ctx)
              return draft
            },
          } satisfies ObjectModule<object>,
        },
      }
    )
    const result = await runtime.run(session, create).then(
      () => "done",
      (error: unknown) => error
    )
    return { given, result, log }
  }

  it.each<[string, string | null | undefined, string, string?]>([
    ["nothing", undefined, HARNESS_NOW],
    ["null", null, HARNESS_NOW],
    ["today", "2026-06-15", HARNESS_NOW],
    [
      "today of the project zone, already the next day there",
      "2026-06-16",
      "2026-06-15T21:30:00.000000Z",
      "2026-06-15T21:30:00.000000Z",
    ],
    [
      "the day of UTC that is yesterday in the project zone",
      "2026-06-15",
      "2026-06-15T20:59:59.999999Z",
      "2026-06-15T21:30:00.000000Z",
    ],
    ["a past day", "2026-06-14", "2026-06-14T20:59:59.999999Z"],
    ["a future day", "2026-06-16", "2026-06-16T20:59:59.999999Z"],
    ["a day of 23 hours", "2026-03-29", "2026-03-29T20:59:59.999999Z"],
    ["a day of 25 hours", "2026-10-25", "2026-10-25T21:59:59.999999Z"],
    [
      "a full moment stays as it is",
      "2026-01-02T03:04:05+02:00",
      "2026-01-02T03:04:05+02:00",
    ],
  ])("%s", async (_, value, expected, now) => {
    const { given, result } = await inBeforeWrite((ctx) => ctx.at(value), now)
    expect(result).toBe("done")
    expect(given).toBe(expected)
  })

  it.each<[string, unknown, RegExp, string?]>([
    ["a text that is no date", "tomorrow", /^ctx-at-value: /],
    ["an empty text", "", /^ctx-at-value: /],
    ["a date the calendar does not have", "2026-02-30", /^ctx-at-value: /],
    ["a moment without an offset", "2026-01-02T03:04:05", /^ctx-at-value: /],
    ["a value of another type", new Date(0), /^ctx-at-value: /],
    [
      "a day that ends in year 10000",
      "9999-12-31",
      /^ctx-at-range: /,
      "America/New_York",
    ],
  ])(
    "%s is refused with the reason in the journal, also when the hook catches it",
    async (_, value, reason, timezone) => {
      const { result, log } = await inBeforeWrite(
        (ctx) => {
          try {
            return ctx.at(value as string)
          } catch {
            return "caught"
          }
        },
        undefined,
        timezone
      )
      expect(result).toBeInstanceOf(CommandFailure)
      expect((result as CommandFailure).error.code).toBe("command.internal")
      const causes = log.mock.calls
        .flatMap(([records]) => records)
        .filter((r) => r.event.name === "runtime.hook-error")
        .map((r) => r.cause?.message)
      expect(causes).toEqual([expect.stringMatching(reason)])
    }
  )

  it("a repeated attempt gets its own clock, one value within the attempt", async () => {
    const clocks = [
      "2026-06-15T10:00:00.000000Z",
      "2026-06-15T10:00:07.000000Z",
    ]
    let attempt = 0
    const given: string[] = []
    const { runtime } = await setup(
      (text) => {
        if (text === commandClaims().text)
          return { rows: [{ now: clocks[attempt++] }] }
        return text.includes("client_save") && attempt === 1
          ? { error: { code: "40001", message: "serialization" } }
          : undefined
      },
      {
        objectModules: {
          "Catalog.Client": {
            beforeWrite: ({ ctx, draft }) => {
              given.push(ctx.at(), ctx.at(null))
              return draft
            },
          },
        },
      }
    )
    await runtime.run(session, create)
    expect(given).toEqual([clocks[0], clocks[0], clocks[1], clocks[1]])
  })

  it("a kept ctx gives nothing after its hook", async () => {
    let kept: BeforeWriteContext | undefined
    await inBeforeWrite((ctx) => (kept = ctx))
    expect(() => kept!.at()).toThrow(CommandFailure)
  })

  it("a setup statement that answered no clock is command.internal, not the clock of the process", async () => {
    const { given, result } = await inBeforeWrite((ctx) => ctx.at(), null)
    expect(given).toBeUndefined()
    expect(result).toMatchObject({ error: { code: "command.internal" } })
  })
})
