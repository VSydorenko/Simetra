import { describe, expect, it } from "vitest"
import { dateInZone, qualifiedDayStartFrom } from "simetra/model"
import { withRollback } from "./connection"

/**
 * Початок дня й дата моменту в поясі проєкту. DB, бо правила поясу й переходи
 * часу розвʼязує лише сам Postgres.
 *
 * Київ 2026: вперед — 29 березня о 01:00Z (UTC+2 → +3), назад — 25 жовтня о
 * 01:00Z (+3 → +2). Очікування — літерали за цими зсувами.
 */
const ZONE = "'Europe/Kyiv'"

/** Дата та мить UTC, з якої вона починається за Києвом: переходи й сусіди. */
const DAY_STARTS = [
  ["2026-03-29", "2026-03-28T22:00:00.000Z"],
  ["2026-03-30", "2026-03-29T21:00:00.000Z"],
  ["2026-10-25", "2026-10-24T21:00:00.000Z"],
  ["2026-10-26", "2026-10-25T22:00:00.000Z"],
] as const

/** Мить і її дата за Києвом: секунда до півночі, північ, сама мить переходу. */
const DATES = [
  ["2026-03-28T21:59:59Z", "2026-03-28"],
  ["2026-03-28T22:00:00Z", "2026-03-29"],
  ["2026-03-29T01:00:00Z", "2026-03-29"],
  ["2026-03-29T20:59:59Z", "2026-03-29"],
  ["2026-03-29T21:00:00Z", "2026-03-30"],
  ["2026-10-24T20:59:59Z", "2026-10-24"],
  ["2026-10-24T21:00:00Z", "2026-10-25"],
  ["2026-10-25T01:00:00Z", "2026-10-25"],
  ["2026-10-25T21:59:59Z", "2026-10-25"],
  ["2026-10-25T22:00:00Z", "2026-10-26"],
] as const

describe("day expressions in the project time zone", () => {
  it("start of a day and date of an instant follow the zone across both DST transitions", async () => {
    await withRollback(async (client) => {
      // Пояс сесії — не пояс проєкту й не UTC: вираз не сміє на нього спертись.
      await client.query("SET LOCAL TimeZone = 'America/New_York'")

      for (const [date, start] of DAY_STARTS) {
        const { rows } = await client.query<{ start: Date }>(
          `SELECT ${qualifiedDayStartFrom(`'${date}'::date`, ZONE)} AS start`
        )
        expect(rows[0]!.start.toISOString(), date).toBe(start)
      }

      for (const [instant, date] of DATES) {
        const { rows } = await client.query<{ date: string }>(
          `SELECT (${dateInZone(`'${instant}'::timestamptz`, ZONE)})::text AS date`
        )
        expect(rows[0]!.date, instant).toBe(date)
      }
    })
  })
})
