import { describe, expect, it } from "vitest"
import {
  dateInZone,
  firstInstantOf,
  lastInstantOf,
  momentToZonedTime,
  periodDates,
  periodStart,
  qualifiedDayStartFrom,
  type RegisterStep,
  zonedDayEnd,
  zonedDayStart,
} from "simetra/model"
import { recordMoment } from "../../src/compiler/record-period"
import { registerPeriodicitySchema } from "../../src/model/schemas/information-register"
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

/**
 * Моменти коло місцевої півночі поясів зі зсувом не на цілу годину (Катманду
 * +5:45, Lord Howe +10:30 взимку): округлений зсув перенесе день. Переходи
 * Lord Howe (пів години) — також коло півночі того дня.
 */
const NEAR_MIDNIGHT = [
  ["Asia/Kathmandu", "2026-06-01T18:05:00Z"],
  ["Asia/Kathmandu", "2026-06-01T18:14:59.999999Z"],
  ["Asia/Kathmandu", "2026-06-01T18:15:00Z"],
  ["Asia/Kathmandu", "2026-06-01T18:20:00Z"],
  ["Australia/Lord_Howe", "2026-06-01T13:20:00Z"],
  ["Australia/Lord_Howe", "2026-06-01T13:40:00Z"],
  ["Australia/Lord_Howe", "2026-04-04T13:10:00Z"],
  ["Australia/Lord_Howe", "2026-04-05T13:20:00Z"],
  ["Australia/Lord_Howe", "2026-10-03T13:40:00Z"],
  ["Australia/Lord_Howe", "2026-10-04T13:10:00Z"],
] as const

/**
 * Миті, довкола яких період запису міг би розійтися з базою: переходи часу в
 * обидва боки (минулі роки, крім Києва: майбутні залежать від tzdata), початок
 * року й кварталу, краї років 1 і 9999.
 */
const PERIOD_CENTERS = [
  ["Europe/Kyiv", "2026-03-29T01:00:00Z"],
  ["Europe/Kyiv", "2026-10-25T01:00:00Z"],
  // Північ двічі — і в день, що починає місяць; півночі немає.
  ["America/Havana", "2020-11-01T05:00:00Z"],
  ["America/Havana", "2025-03-09T05:00:00Z"],
  // Опівночі назад на 23:00; півночі немає.
  ["America/Santiago", "2024-04-07T03:00:00Z"],
  ["America/Santiago", "2024-09-08T04:00:00Z"],
  ...["Europe/Kyiv", "America/Havana", "America/Santiago", "UTC"].flatMap(
    (zone) =>
      [
        "2025-01-01T00:00:00Z",
        "2025-04-01T00:00:00Z",
        "2025-07-01T00:00:00Z",
        "2025-10-01T00:00:00Z",
        "0001-01-02T00:00:00Z",
        "0001-07-01T00:00:00Z",
        "9999-07-01T00:00:00Z",
        "9999-12-31T00:00:00Z",
      ].map((center) => [zone, center] as const)
  ),
] as const

/** Кожні пів години на дві доби в обидва боки, з часткою секунди. */
const momentsAround = (center: string) =>
  Array.from({ length: 193 }, (_, index) =>
    new Date(Date.parse(center) + (index - 96) * 1_800_000 + 7_250)
      .toISOString()
      .replace("Z", "999Z")
  ).filter((moment) => /^(?!0000)\d{4}-/.test(moment))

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

  // Той самий день бачать обидва: клієнт за функцією T0, база за виразом.
  it("the day of a moment in T0 is the day the database takes", async () => {
    await withRollback(async (client) => {
      await client.query("SET LOCAL TimeZone = 'America/New_York'")
      const moments = [
        ...DATES.map(([instant]) => ["Europe/Kyiv", instant] as const),
        ...NEAR_MIDNIGHT,
      ]
      for (const [zone, instant] of moments) {
        const { rows } = await client.query<{ date: string }>(
          `SELECT (${dateInZone(`'${instant}'::timestamptz`, `'${zone}'`)})::text AS date`
        )
        expect(
          momentToZonedTime(instant, zone).local.slice(0, 10),
          `${zone} ${instant}`
        ).toBe(rows[0]!.date)
        expect(
          periodDates({ named: "today" }, zone, instant),
          `today: ${zone} ${instant}`
        ).toEqual({ from: rows[0]!.date, to: rows[0]!.date })
      }
    })
  })

  // Межу дня списку рахує клієнт, межу звіту — база: дні без півночі й з двома.
  it("the first instant of a day in T0 is the one the database takes", async () => {
    await withRollback(async (client) => {
      await client.query("SET LOCAL TimeZone = 'America/New_York'")
      const days = [
        ...DAY_STARTS.map(([date, start]) => ["Europe/Kyiv", date, start]),
        // Минулі роки: майбутні переходи в базі й у Node залежать від їхніх tzdata.
        // Північ двічі: 01:00 назад на 00:00.
        ["America/Havana", "2020-11-01", "2020-11-01T04:00:00.000Z"],
        // Півночі немає: 00:00 вперед на 01:00.
        ["America/Havana", "2025-03-09", "2025-03-09T05:00:00.000Z"],
      ] as const
      for (const [zone, date, start] of days) {
        const { rows } = await client.query<{ start: Date }>(
          `SELECT ${firstInstantOf(`'${date}'::date`, `'${zone}'`)} AS start`
        )
        expect(rows[0]!.start.toISOString(), `${zone} ${date}`).toBe(start)
        expect(zonedDayStart(date!, zone!), `${zone} ${date}`).toBe(
          start!.replace(".000Z", "Z")
        )
      }
    })
  })

  // Кінець дня рахує клієнт («Чинні на дату»), межу звіту — база.
  it("the last instant of a day in T0 is the one the database takes", async () => {
    await withRollback(async (client) => {
      await client.query("SET LOCAL TimeZone = 'America/New_York'")
      const days = [
        // Доба 23 і 25 годин.
        ["Europe/Kyiv", "2026-03-29", "2026-03-29T20:59:59.999999Z"],
        ["Europe/Kyiv", "2026-10-25", "2026-10-25T21:59:59.999999Z"],
        // Наступна північ настає двічі; наступної півночі немає.
        ["America/Havana", "2020-10-31", "2020-11-01T03:59:59.999999Z"],
        ["America/Havana", "2025-03-08", "2025-03-09T04:59:59.999999Z"],
        ["America/Santiago", "2024-09-07", "2024-09-08T03:59:59.999999Z"],
      ] as const
      for (const [zone, date, end] of days) {
        const { rows } = await client.query<{ end: string }>(
          `SELECT to_char(${lastInstantOf(`'${date}'::date`, `'${zone}'`)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS end`
        )
        expect(rows[0]!.end, `${zone} ${date}`).toBe(end)
        expect(zonedDayEnd(date, zone), `${zone} ${date}`).toBe(end)
      }
    })
  })

  // Ключ запису клієнт рахує сам: інша мить — «запису немає» після запису.
  it("the start of a record period in T0 is the one the database stores", async () => {
    // `Recorder` моменту не обрізає: такі записи пише документ, а не форма.
    const periodicities = registerPeriodicitySchema.options.filter(
      (one) => one !== "NonPeriodic" && one !== "Recorder"
    )
    expect(periodicities).toHaveLength(5)
    await withRollback(async (client) => {
      await client.query("SET LOCAL TimeZone = 'America/New_York'")
      const wrong: string[] = []
      const outside = new Set<string>()
      for (const [zone, center] of PERIOD_CENTERS) {
        for (const periodicity of periodicities) {
          const moments = momentsAround(center)
          const start = recordMoment(
            { data: { periodicity } },
            "moment::timestamptz",
            zone
          )
          // Поза роками 1–9999 значення бази — не момент для клієнта.
          const { rows } = await client.query<{
            moment: string
            start: string | null
          }>(
            `SELECT moment, CASE WHEN utc >= '0001-01-01' AND utc < '10000-01-01'
                THEN to_char(utc, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS start
              FROM unnest($1::text[]) text_moment(moment),
                LATERAL (SELECT ${start} AT TIME ZONE 'UTC' AS utc) stored`,
            [moments]
          )
          expect(rows).toHaveLength(moments.length)
          for (const row of rows) {
            const step = periodicity.toLowerCase() as RegisterStep
            const own = periodStart(row.moment, step, zone)
            const stored = row.start?.replace(".000000Z", "Z")
            if (stored === undefined) outside.add(zone)
            if (own !== stored)
              wrong.push(`${zone} ${step} ${row.moment}: ${own} ≠ ${stored}`)
          }
        }
      }
      expect(wrong).toEqual([])
      // На схід від UTC рік 1 починається ще до першого моменту.
      expect(outside).toContain("Europe/Kyiv")
      expect(outside).not.toContain("UTC")
    })
  })

  // Чому компілятор приймає лише ім'я регіону чи `UTC`: `EET` для Postgres —
  // скорочення зі сталим +2, для `Intl` — пояс із літнім часом.
  it("a legacy zone name gives the database and T0 different days", async () => {
    await withRollback(async (client) => {
      const instant = "2026-06-30T21:30:00Z"
      const { rows } = await client.query<{ date: string }>(
        `SELECT (${dateInZone(`'${instant}'::timestamptz`, "'EET'")})::text AS date`
      )
      expect(rows[0]!.date).toBe("2026-06-30")
      expect(momentToZonedTime(instant, "EET").local.slice(0, 10)).toBe(
        "2026-07-01"
      )
    })
  })
})
