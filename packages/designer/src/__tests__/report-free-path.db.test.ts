import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  reportDrillSettings,
  reportFields,
  reportKeyParts,
  type Filter,
  type ReportNode,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import {
  createAgentToolCatalog,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import {
  ROLE_FILE,
  catalog,
  grant,
  objects,
  refAttribute,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  OWN_GOODS_ROLE_ID,
  READER_ROLE_ID,
  REGION_READER_ROLE_ID,
  REPORT_ID,
  USER_ROLE_ID,
  dayOf,
  expectedSheet,
  generator,
  heldFlowTarget,
  seedMovements,
  type Dates,
  type Group,
  type Movement,
  type Step,
} from "./report-time.support"
import { seedMember, seedUnderMaintenance, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Поле звіту вільним шляхом через посилання (спека звітів §5.3, §5.4). DB, бо
 * кожен рядок на шляху відкриває RLS читача, а імена колонок ріже Postgres.
 * Еталон — пряма сума рухів, де поле заміщено значенням, до якого веде шлях:
 * йти далі чи ні, каже `runtime.read` того самого читача.
 */

const MAKER_READER_ROLE_ID = uuid(53_001)
const MAKER = { kind: "Catalog", name: "Maker" } as const
const GOOD = { kind: "Catalog", name: "Good" } as const
const GOOD_FILE = "catalogs/Good/Good.meta.json"

/** Виробник: читає його лише роль, тож без неї довідник закрито цілком. */
const withMakers = (flow: Layer): Layer => {
  const good = flow[GOOD_FILE]!
  return {
    ...flow,
    [GOOD_FILE]: {
      ...good,
      // Третій читач має свій перелік видимих товарів.
      ownership: [...(good.ownership as string[]), "guard"],
      attributes: [
        ...(good.attributes as unknown[]),
        refAttribute(53_013, "guard", "guard_id", {
          kind: "Catalog",
          name: "Users",
        }),
        refAttribute(53_010, "maker", "maker_id", MAKER),
        {
          ...{ id: uuid(53_014), name: "subject", physicalName: "subject" },
          ...{ type: "Ref", allowedTypes: [GOOD, MAKER] },
        },
      ],
    },
    "catalogs/Maker/Maker.meta.json": catalog(uuid(53_011), "Maker", "maker", {
      scope: "none",
      attributes: [refAttribute(53_012, "flagship", "flagship_id", GOOD)],
    }),
    [ROLE_FILE("FlowMakerReader")]: role(
      MAKER_READER_ROLE_ID,
      "FlowMakerReader",
      { scopeKind: "org" },
      { grants: [grant(objects(["Catalog", "Maker"]), ["read"], "any")] }
    ),
  }
}

const target = heldFlowTarget(withMakers)
let url = ""
const login = heldLogin(() => url, "report_free_path")
let env: Env
let rt: CommandRuntime

const EMPTY = "∅"
const HIDDEN = "немає доступу"
const PERIOD: Dates = { from: "2025-01-10", to: "2025-06-20" }
const BALANCES = ["opening", "receipt", "expense", "closing"] as const
const TURNOVERS = ["receipt", "expense"] as const

interface Good {
  id: string
  parent: string | null
  maker: string | null
  /** Реквізит з двома видами цілі. */
  subject: string | null
  grade: number | null
}
interface Maker {
  id: string
  flagship: string | null
}
let goods: Good[]
let makers: Maker[]
let movements: Movement[]
let regions: [string, string]
let org = ""

const READERS = ["full", "narrow", "pinned"] as const
type Reader = (typeof READERS)[number]
let sessions: Record<Reader | "unpinned", SessionClaims>
/** `id` рядків, які читач дістає через `runtime.read`. */
let visible: Record<Reader | "unpinned", ReadonlySet<string>>

const report = () => env.catalog.reports!.find((r) => r.id === REPORT_ID)!
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id
const attributeId = (object: string, name: string) =>
  env.catalog.objects
    .find((o) => o.kind === "Catalog" && o.name === object)!
    .attributes.find((a) => a.name === name)!.id!
const dimension = (name: string) =>
  env.catalog
    .registers!.find((r) => r.id === report().sources[0]!.register)!
    .fields.find((f) => f.name === name)!.id!

/** Шлях від товару: крок — ім'я реквізиту; `flagship` — реквізит виробника. */
type StepName = "parent" | "maker" | "flagship" | "grade" | "subject"
type Way = readonly StepName[]
const refOf = (way: Way) =>
  [
    dimension("good"),
    ...way.map((name) =>
      attributeId(name === "flagship" ? "Maker" : "Good", name)
    ),
  ].join("/")

const WAYS = {
  two: ["parent"],
  three: ["parent", "grade"],
  four: ["parent", "parent", "grade"],
  six: ["parent", "parent", "parent", "parent", "grade"],
  /** Ті самі перші 63 байти, що й у `six`. */
  five: ["parent", "parent", "parent", "grade"],
  maker: ["maker", "flagship", "grade"],
  flagship: ["maker", "flagship"],
  /** Пара останнім кроком: колонка виду цілі теж має коротке ім'я. */
  pairFour: ["parent", "parent", "subject"],
  pairFive: ["parent", "parent", "parent", "subject"],
} as const satisfies Record<string, Way>
type WayName = keyof typeof WAYS

/** Крок, на якому шлях спинився; `value` — реквізит останнього рядка. */
type Walked = { value: string } | { hidden: number } | { empty: number }
function walk(
  from: string | null,
  way: Way,
  seen: ReadonlySet<string>
): Walked {
  let id = from
  for (const [step, name] of way.entries()) {
    if (id === null) return { empty: step }
    if (!seen.has(id)) return { hidden: step + 1 }
    const row: Partial<Good & Maker> = [...goods, ...makers].find(
      (one) => one.id === id
    )!
    const value = row[name]!
    if (step === way.length - 1)
      return value === null ? { empty: step + 1 } : { value: String(value) }
    id = value as string | null
  }
  throw new Error("a path of no steps")
}
const shownAs = (walked: Walked) =>
  "value" in walked ? walked.value : "hidden" in walked ? HIDDEN : EMPTY

const seenBy = (reader: Reader) =>
  reader === "narrow"
    ? movements.filter((m) => m.region === regions[0])
    : movements
const valueOf = (reader: Reader, way: WayName, m: Movement) =>
  shownAs(walk(m.good, WAYS[way], visible[reader]))

const STEPS = ["day", "month", "quarter", "year"]
/** Група еталона й поле звіту за коротким іменем. */
const nodeOf = (name: string): ReportNode =>
  STEPS.includes(name)
    ? { field: `${REPORT_ID}#period`, step: name as Step }
    : name in WAYS
      ? { field: refOf(WAYS[name as WayName]) }
      : { field: report().fields.find((f) => f.name === name)!.id }
const branchOf = ([first, ...rest]: readonly string[]): ReportNode[] =>
  first === undefined
    ? []
    : [
        {
          ...nodeOf(first),
          ...(rest.length === 0 ? {} : { rows: branchOf(rest) }),
        },
      ]

interface Query {
  rows: readonly string[]
  cols?: readonly string[]
  measures?: readonly string[]
  where?: Filter
}
const partOf = ({ rows, cols }: Query) => ({
  rows: branchOf(rows),
  ...(cols === undefined ? {} : { cols: branchOf(cols) }),
})
const settingsOf = (query: Query): ReportSettings => ({
  variant: report().variants[0]!.id,
  period: PERIOD,
  parts: [partOf(query)],
  measures: (query.measures ?? BALANCES).map(measure),
  ...(query.where === undefined ? {} : { filters: [{ where: query.where }] }),
})
const run = (session: SessionClaims, settings: ReportSettings) =>
  rt.report(session, { report: REPORT_ID, settings })

type Part = ReportResult["parts"][number]
const textOf = (key: Part["rows"][number]["key"]) =>
  key.map((value) =>
    value.type === "empty"
      ? EMPTY
      : value.type === "noAccess"
        ? HIDDEN
        : value.type === "value"
          ? String(value.value)
          : value.id
  )
function cellsOf({ columns, rows }: Part): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { key, cells } of rows)
    for (const [i, cell] of cells.entries()) {
      const { path, measure: id } = columns[i]!
      const { name } = report().measures.find((m) => m.id === id)!
      const at = `${textOf(key).join("|")} / ${textOf(path).join("|")} ${name}`
      if (Object.hasOwn(out, at)) throw new Error(`a cell repeats: ${at}`)
      out[at] = "value" in cell ? cell.value : `?${cell.missing}`
    }
  return out
}

/**
 * Клітинки з рухів. Полів еталона для шляхів два: перший шлях стоїть на місці
 * товару, другий — на місці регіону.
 */
function expected(
  reader: Reader,
  { rows, cols = [], measures = BALANCES }: Query,
  passes: (m: Movement) => boolean = () => true
): Record<string, string> {
  const ways = [...rows, ...cols].filter((name) => name in WAYS) as WayName[]
  const placed: Group["field"][] = ["good", "region"]
  const groupOf = (name: string): Group =>
    STEPS.includes(name)
      ? { field: "period", step: name as Step }
      : name in WAYS
        ? { field: placed[ways.indexOf(name as WayName)]! }
        : { field: name as Group["field"] }
  const own = seenBy(reader)
    .filter(passes)
    .map((m) => ({
      ...m,
      ...Object.fromEntries(
        ways.map((way, i) => {
          const value = valueOf(reader, way, m)
          return [placed[i]!, value === EMPTY ? null : value]
        })
      ),
    }))
  const sheet = expectedSheet(
    own,
    rows.map(groupOf),
    cols.map(groupOf),
    PERIOD,
    measures.some((name) => ["opening", "closing"].includes(name))
  )
  return Object.fromEntries(
    sheet.rows.flatMap((row) =>
      sheet.cols.flatMap((col) => {
        const cells = sheet.cell(row, col)
        return measures.map((name) => [
          `${row.join("|")} / ${col.join("|")} ${name}`,
          cells[name as keyof typeof cells],
        ])
      })
    )
  )
}

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  rt = await runtime(env, fromPgPool(env.direct))
  const { owner } = env

  org = await newOrganization(owner)
  const other = await newOrganization(owner)
  regions = [
    await insertRow(owner, "region", { org_id: org }),
    await insertRow(owner, "region", { org_id: org }),
  ]
  const full = await seedMember(
    owner,
    [org],
    [USER_ROLE_ID, READER_ROLE_ID, OWN_GOODS_ROLE_ID, MAKER_READER_ROLE_ID]
  )
  // Права на виробників немає: довідник для нього закрито цілком.
  const narrow = await seedMember(
    owner,
    [org],
    [USER_ROLE_ID, REGION_READER_ROLE_ID, OWN_GOODS_ROLE_ID]
  )
  await owner.query(
    "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
    [org, narrow.members[0], regions[0]]
  )
  // Право на виробників — лише від ролі в другому тенанті.
  const both = await seedMember(
    owner,
    [org],
    [USER_ROLE_ID, READER_ROLE_ID, OWN_GOODS_ROLE_ID]
  )
  await seedUnderMaintenance(owner, async () => {
    const id = await insertRow(owner, "org_member", {
      org_id: other,
      user_id: both.user,
    })
    await insertRow(owner, "org_role_assignments", {
      org_id: other,
      subject: id,
      archetype: MAKER_READER_ROLE_ID,
    })
  })
  const session = sessionOf(both.user)
  sessions = {
    full: sessionOf(full.user),
    narrow: sessionOf(narrow.user),
    unpinned: session,
    pinned: {
      ...session,
      act: { sub: "path-agent" },
      pin: org,
    } as SessionClaims,
  }

  const below = generator(1716)
  const pick = <T>(of: readonly T[]) => of[below(of.length)]!
  // Свій генератор: стани засіву, які звіряє перший випадок, від пари й
  // документів не залежать.
  const belowOther = generator(1739)
  const pickOther = <T>(of: readonly T[]) => of[belowOther(of.length)]!
  makers = []
  for (let i = 0; i < 4; i++)
    makers.push({
      flagship: null,
      id: await insertRow(owner, "maker", {}),
    })
  goods = []
  for (let i = 0; i < 40; i++) {
    // Перші шість — ланцюг, який бачать усі: найдовший шлях до чогось веде.
    const isChain = i < 6
    const good = {
      parent:
        i === 0 || (!isChain && below(7) === 0)
          ? null
          : (isChain ? goods[i - 1]! : pick(goods.slice(i - 4))).id,
      maker: below(5) === 0 ? null : pick(makers).id,
      subject:
        i === 0 || belowOther(5) === 0
          ? null
          : pickOther([...goods.slice(0, 3), ...makers]).id,
      grade: isChain ? 1 + (i % 3) : below(5) === 0 ? null : 1 + below(3),
    }
    const isSeen = () => isChain || below(6) > 0
    goods.push({
      ...good,
      id: await insertRow(owner, "good", {
        parent_id: good.parent,
        maker_id: good.maker,
        grade: good.grade,
        subject_id: good.subject,
        subject_type:
          good.subject === null
            ? null
            : makers.some(({ id }) => id === good.subject)
              ? "maker"
              : "good",
        ...(isSeen() ? { keeper_id: full.user } : {}),
        ...(isSeen() ? { guard_id: both.user } : {}),
        ...(isSeen() ? { helper_id: narrow.user } : {}),
      }),
    })
  }
  for (const [i, maker] of makers.entries()) {
    maker.flagship = i === 0 ? null : goods[i * 7]!.id
    await owner.query(
      "UPDATE public.maker SET flagship_id = $1 WHERE id = $2",
      [maker.flagship, maker.id]
    )
  }

  const days = ["2024-12-05", "2025-02-03", "2025-02-20", "2025-03-11"]
  // Документ має рухи в різні дні: його місце залежить від того, які з них
  // лишив відбір.
  const documents = Array.from({ length: 60 }, () => randomUUID())
  movements = Array.from({ length: 240 }, () => ({
    org,
    kind: "Intake" as const,
    document: pickOther(documents),
    at: `${pick([...days, "2025-04-02", "2025-06-01"])}T1${below(9)}:00:00.000Z`,
    type: below(5) < 3 ? ("Receipt" as const) : ("Expense" as const),
    region: pick(regions),
    good: below(12) === 0 ? null : pick(goods).id,
    batch: pick([1, 2, null]),
    cents: 1 + below(9_000),
    units: 1 + below(20),
    active: true,
  }))
  await seedMovements(owner, movements)

  const seenIn = async (claims: SessionClaims) => {
    const ids = new Set<string>()
    for (const object of [GOOD, MAKER]) {
      const { keyName } = env.catalog.objects.find(
        ({ kind, name }) => kind === object.kind && name === object.name
      )!
      const { rows } = await rt.read(claims, { object, limit: 200 })
      for (const row of rows) ids.add(String(row[keyName]))
    }
    return ids
  }
  visible = {
    full: await seenIn(sessions.full),
    narrow: await seenIn(sessions.narrow),
    unpinned: await seenIn(sessions.unpinned),
    pinned: await seenIn(sessions.pinned),
  }
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

it("the seed has the states the cases are about", () => {
  for (const reader of READERS) {
    const walked = seenBy(reader).map((m) =>
      walk(m.good, WAYS.six, visible[reader])
    )
    // Сховане на кроці 1, 2, 3 і порожнє на кожному кроці шляху.
    for (const step of [1, 2, 3])
      expect(
        walked.some((one) => "hidden" in one && one.hidden === step),
        `${reader}, hidden at ${step}`
      ).toBe(true)
    for (const step of [0, 1, 2, 3])
      expect(
        walked.some((one) => "empty" in one && one.empty === step),
        `${reader}, empty at ${step}`
      ).toBe(true)
    expect(walked.some((one) => "value" in one)).toBe(true)
  }
  const sees = (reader: Reader | "unpinned") =>
    makers.filter(({ id }) => visible[reader].has(id)).length
  expect([sees("full"), sees("narrow")]).toEqual([makers.length, 0])
  // Закріплення забирає право, яке дає роль іншого тенанта.
  expect([sees("unpinned"), sees("pinned")]).toEqual([makers.length, 0])
  const names = [refOf(WAYS.six), refOf(WAYS.five)]
  expect(names[0]!.slice(0, 63)).toBe(names[1]!.slice(0, 63))
})

describe("groups by a path", () => {
  // Мутації: внутрішнє з'єднання на кроці 2; ознака лише останнього кроку;
  // порожнє й сховане — одна група; ім'я колонки — шлях.
  it.each<[string, Query]>([
    ["two names × month", { rows: ["two"], cols: ["month"] }],
    ["three names, month", { rows: ["three", "month"] }],
    ["month × six names", { rows: ["month"], cols: ["six"] }],
    ["six names, turnovers", { rows: ["six"], measures: TURNOVERS }],
    [
      "six names, batch × quarter",
      { rows: ["six", "batch"], cols: ["quarter"] },
    ],
    ["common first steps", { rows: ["two", "four"] }],
    [
      "equal in their first 63 bytes",
      { rows: ["six", "month"], cols: ["five"] },
    ],
    ["equal first bytes, one branch", { rows: ["five", "six"] }],
    [
      "pairs of five and four names",
      { rows: ["pairFive"], cols: ["pairFour"], measures: ["closing"] },
    ],
    [
      "through an object closed altogether",
      { rows: ["maker"], cols: ["month"] },
    ],
    ["a reference behind a closed object", { rows: ["flagship", "month"] }],
  ])("%s: the sums of the movements, for every reader", async (_, query) => {
    for (const reader of READERS) {
      const { parts } = await run(sessions[reader], settingsOf(query))
      expect(cellsOf(parts[0]!), reader).toEqual(expected(reader, query))
    }
  })

  it("a closed object is one group without access, not a refusal", async () => {
    for (const reader of ["narrow", "pinned"] as const) {
      const { parts } = await run(
        sessions[reader],
        settingsOf({ rows: ["maker"] })
      )
      const keys = new Set(parts[0]!.rows.flatMap(({ key }) => textOf(key)))
      expect(keys, reader).toEqual(new Set([EMPTY, HIDDEN]))
    }
    const whole = await run(sessions.full, settingsOf({ rows: ["maker"] }))
    expect(
      whole.parts[0]!.rows.filter(({ key }) => key[0]?.type === "value").length
    ).toBeGreaterThan(0)
  })

  it("the second part has its own path, in rows and in columns", async () => {
    const [first, second]: Query[] = [
      { rows: ["three"], measures: ["closing"] },
      { rows: ["five"], cols: ["two"], measures: ["closing"] },
    ]
    const { parts } = await run(sessions.full, {
      ...settingsOf(first!),
      parts: [partOf(first!), partOf(second!)],
    })
    expect(cellsOf(parts[0]!)).toEqual(expected("full", first!))
    expect(cellsOf(parts[1]!)).toEqual(expected("full", second!))
  })

  it("orders by the value, the empty and the hidden stand apart", async () => {
    const values = [
      ...new Set(seenBy("full").map((m) => valueOf("full", "four", m))),
    ]
      .filter((value) => value !== EMPTY && value !== HIDDEN)
      .sort()
    expect(values.length).toBeGreaterThan(1)
    for (const direction of ["asc", "desc"] as const) {
      const { parts } = await run(sessions.full, {
        ...settingsOf({ rows: ["four"] }),
        order: [{ by: refOf(WAYS.four), direction }],
      })
      const keys = parts[0]!.rows.slice(1).map(({ key }) => textOf(key)[0])
      expect(keys).toEqual(
        direction === "asc"
          ? [...values, EMPTY, HIDDEN]
          : [EMPTY, ...[...values].reverse(), HIDDEN]
      )
    }
  })
})

describe("filters by a path", () => {
  type Truth = boolean | null
  /** Судження листа: сховане не каже нічого, порожнє — лише про `isNull`. */
  const judged =
    (reader: Reader, way: WayName, test: (value: string) => boolean) =>
    (m: Movement): Truth => {
      const value = valueOf(reader, way, m)
      return value === HIDDEN || value === EMPTY ? null : test(value)
    }
  const isEmpty =
    (reader: Reader, way: WayName) =>
    (m: Movement): Truth => {
      const value = valueOf(reader, way, m)
      return value === HIDDEN ? null : value === EMPTY
    }
  const not = (truth: Truth) => (truth === null ? null : !truth)
  const leaf = (way: WayName, op: string, value?: unknown) =>
    ({
      attribute: refOf(WAYS[way]),
      op,
      ...(value === undefined ? {} : { value }),
    }) as Filter
  const batch = () => ({
    attribute: report().fields.find((f) => f.name === "batch")!.id,
    op: "eq" as const,
    value: 2,
  })

  // Мутації: лист без ознаки чи з ознакою іншого кроку.
  it.each<
    [
      string,
      (way: WayName) => Filter,
      (r: Reader, w: WayName) => (m: Movement) => Truth,
    ]
  >([
    ["eq", (w) => leaf(w, "eq", 1), (r, w) => judged(r, w, (v) => v === "1")],
    ["ne", (w) => leaf(w, "ne", 1), (r, w) => judged(r, w, (v) => v !== "1")],
    [
      "in",
      (w) => leaf(w, "in", [1, 3]),
      (r, w) => judged(r, w, (v) => v !== "2"),
    ],
    ["isNull", (w) => leaf(w, "isNull"), isEmpty],
    [
      "not isNull",
      (w) => ({ not: leaf(w, "isNull") }),
      (r, w) => (m) => not(isEmpty(r, w)(m)),
    ],
    [
      "not eq",
      (w) => ({ not: leaf(w, "eq", 1) }),
      (r, w) => (m) => not(judged(r, w, (v) => v === "1")(m)),
    ],
    [
      "or by another field",
      (w) => ({ or: [leaf(w, "eq", 1), batch()] }),
      (r, w) => (m) =>
        judged(r, w, (v) => v === "1")(m) === true || m.batch === 2,
    ],
  ])("%s, at every depth, for every reader", async (_, where, truth) => {
    for (const way of ["three", "six", "maker"] as const)
      for (const reader of READERS) {
        // Група — інший шлях: лист бере ознаку свого поля, а не групи.
        const query: Query = { rows: ["two"], cols: ["month"] }
        const { parts } = await run(
          sessions[reader],
          settingsOf({ ...query, where: where(way) })
        )
        expect(cellsOf(parts[0]!), `${way}, ${reader}`).toEqual(
          expected(reader, query, (m) => truth(reader, way)(m) === true)
        )
      }
  })

  // Мутація: момент документа — після відбору за шляхом.
  it("with a balance held to a document: its moment does not depend on the path", async () => {
    const all = seenBy("full")
    const isInside = ({ at }: Movement) =>
      dayOf(at) >= PERIOD.from! && dayOf(at) <= PERIOD.to!
    const passed = all.filter((m) => valueOf("full", "four", m) === "1")
    const placeOf = (of: Movement[], document: string) =>
      of
        .filter((m) => m.document === document && isInside(m))
        .map(({ at }) => `${at} ${document}`)
        .sort()[0]
    const net = (of: Movement[], type?: Movement["type"]) =>
      of.reduce(
        (sum, m) =>
          type === undefined
            ? sum + (m.type === "Expense" ? -m.cents : m.cents)
            : sum + (m.type === type ? m.cents : 0),
        0
      )
    const money = (cents: number) => (cents / 100).toFixed(2)
    /** Прямі суми, коли документ стоїть за місцем `place`. */
    const sums = (held: string, place: string) => {
      const own = passed.filter((m) => m.document === held && isInside(m))
      const earlier = passed.filter((m) =>
        isInside(m)
          ? m.document !== held && placeOf(passed, m.document)! < place
          : dayOf(m.at) < PERIOD.from!
      )
      const groups = [
        undefined,
        ...new Set(
          [...own, ...earlier].map((m) => valueOf("full", "three", m))
        ),
      ]
      return Object.fromEntries(
        groups.flatMap((value) => {
          const in_ = (of: Movement[]) =>
            of.filter(
              (m) =>
                value === undefined || valueOf("full", "three", m) === value
            )
          const [opening, turnover] = [net(in_(earlier)), net(in_(own))]
          const cells = {
            opening: money(opening),
            receipt: money(net(in_(own), "Receipt")),
            expense: money(net(in_(own), "Expense")),
            closing: money(opening + turnover),
          }
          return Object.entries(cells).map(([name, cell]) => [
            `${value ?? ""} /  ${name}`,
            cell,
          ])
        })
      )
    }
    // Документ, чий перший рух відбір прибирає, і хтось стоїть між ними.
    const held = [
      ...new Set(passed.filter(isInside).map((m) => m.document)),
    ].find(
      (document) =>
        JSON.stringify(sums(document, placeOf(all, document)!)) !==
        JSON.stringify(sums(document, placeOf(passed, document)!))
    )
    expect(held).toBeDefined()
    const { parts } = await run(
      sessions.full,
      settingsOf({
        rows: ["three"],
        where: {
          and: [
            leaf("four", "eq", 1),
            {
              attribute: `${REPORT_ID}#recorder`,
              op: "eq",
              value: { type: "Document.Intake", id: held! },
            },
          ],
        },
      })
    )
    const wanted = sums(held!, placeOf(all, held!)!)
    expect(Object.keys(wanted).length).toBeGreaterThan(2 * BALANCES.length)
    expect(cellsOf(parts[0]!)).toEqual(wanted)
  })

  it("isNull gives exactly the empty group", async () => {
    for (const way of ["three", "six"] as const) {
      const list = async (where?: Filter) =>
        (
          await run(
            sessions.full,
            settingsOf({
              rows: [way],
              ...(where === undefined ? {} : { where }),
            })
          )
        ).parts[0]!.rows
      const all = await list()
      const [total, own, ...rest] = await list(leaf(way, "isNull"))
      expect(rest).toEqual([])
      expect(own).toEqual(all.find(({ key }) => key[0]?.type === "empty"))
      expect(total!.cells).toEqual(own!.cells)
    }
  })
})

// Мутація: канонічної форми на вході немає — зліпок називає шлях.
it("a declared field and the same path are one field", async () => {
  const field = report().fields.find(({ name }) => name === "family")!.id
  const [byPath, byField] = await Promise.all(
    [refOf(WAYS.two), field].map((one) =>
      run(sessions.full, {
        ...settingsOf({ rows: [] }),
        parts: [
          {
            rows: [{ field: one }],
            filters: [{ where: { not: isNull(one) } }],
          },
        ],
      } as ReportSettings)
    )
  )
  expect(byPath!.applied.settings).toEqual(byField!.applied.settings)
  expect(byPath!.parts).toEqual(byField!.parts)
  expect(byPath!.parts[0]!.rows.length).toBeGreaterThan(2)
})
const isNull = (attribute: string): Filter => ({ attribute, op: "isNull" })

it("an agent for the person gets the same numbers", async () => {
  const tools = createAgentToolCatalog({ runtime: rt })
  for (const reader of ["full", "narrow"] as const) {
    const settings = settingsOf({
      rows: ["six"],
      cols: ["maker"],
      where: { not: isNull(refOf(WAYS.two)) },
    })
    const human = await run(sessions[reader], settings)
    expect(human.parts[0]!.rows.length).toBeGreaterThan(1)
    expect(
      await tools.call(
        { ...sessions[reader], act: { sub: "path-agent" } },
        "report",
        { report: { kind: "Report", name: report().name }, settings }
      )
    ).toMatchObject({ state: "done", data: { parts: human.parts } })
  }
})

it("the total of a drill down of every cell is the cell", async () => {
  const columns = reportFields(
    report(),
    env.catalog.registers!.find((r) => r.id === report().sources[0]!.register)!,
    env.catalog.objects
  )
  let [opened, refused] = [0, 0]
  for (const reader of ["full", "narrow"] as const) {
    const result = await run(
      sessions[reader],
      settingsOf({ rows: ["three", "month"], cols: ["maker"] })
    )
    const { rows, cols } = result.applied.settings.parts[0]!
    const part = result.parts[0]!
    for (const row of part.rows)
      for (let at = 0; at < part.columns.length; at += BALANCES.length) {
        const cells = row.cells.slice(at, at + BALANCES.length)
        if (!cells.every((cell) => "value" in cell)) continue
        const column = part.columns[at]!
        const drill = reportDrillSettings({
          applied: result.applied,
          timezone: env.catalog.timezone,
          columns,
          key: [
            ...reportKeyParts(rows, row.node, row.key),
            ...reportKeyParts(cols, column.node, column.path),
          ],
          part: 0,
          group: { field: refOf(WAYS.six) },
          measures: report().measures,
        })
        const text = [...textOf(row.key), ...textOf(column.path)]
        if (text.includes(HIDDEN)) {
          expect(drill).toHaveProperty("refused")
          refused++
          continue
        }
        if ("refused" in drill) throw new Error(drill.refused.message)
        const [total] = (await run(sessions[reader], drill.settings)).parts[0]!
          .rows
        expect(total!.cells, text.join("|")).toEqual(cells)
        opened++
      }
  }
  expect(opened).toBeGreaterThan(30)
  expect(refused).toBeGreaterThan(5)
}, 120_000)
