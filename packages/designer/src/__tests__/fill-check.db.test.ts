import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_CORE_ERRORS,
  isAttributeEmpty,
  type ObjectModule,
  type Operation,
  type Problem,
} from "simetra/model"
import { fromPgPool } from "simetra/server"
import {
  catalog,
  grant,
  objects,
  role,
  ROLE_FILE,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  attribute,
  uuid,
} from "../../../simetra/src/compiler/__tests__/helpers"
import {
  EMPTINESS_CASES,
  claimsFor,
  commandAs,
  type EmptinessCase,
} from "../../../simetra/test/support"
import {
  ENTRY,
  LEDGER_TABLE,
  REGION_READER_ID,
  postingRuntimeFiles,
} from "./posting-runtime.support"
import {
  commandRefusal,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import {
  heldLogin,
  heldTarget,
  runtime,
  type Env,
} from "./tenant-creation.support"

/**
 * Крок перевірки проти бази (#1256): порожнє за правилом T0 проти умови ядра,
 * право раніше за `fillCheck`, SQL-обробник, місце рядка за версією під замком і
 * стан документа. Рівень DB: вердикт дають ядра, політики, `CHECK` і тригери.
 */

const KEEPER_ID = uuid(99401)
const POSTER_ID = uuid(99402)
const DRAFTER_ID = uuid(99403)
const PART = { kind: "Catalog", name: "Part" } as const
const RACK = { kind: "Catalog", name: "Rack" } as const
const REGION = { kind: "Catalog", name: "Region" } as const
const TAG = { kind: "Catalog", name: "Tag" } as const
const BIN = { kind: "Catalog", name: "Bin" } as const
const MEMBER = { kind: "Catalog", name: "OrgMember" } as const
const required = true
const label = { type: "String", length: 20, required }

/** Обов'язкове кожної форми, яку судить умова порожнього. */
const everyForm = () => [
  attribute("label", label),
  attribute("note", { type: "Text", required }),
  attribute("tags", { type: "Text", array: true, required }),
  attribute("subject", {
    type: "Ref",
    required,
    allowedTypes: [REGION, PART],
  }),
  attribute("count", { type: "Integer", required }),
  attribute("ready", { type: "Boolean", required }),
]
const roleOf = (id: string, name: string, ...grants: unknown[]) => ({
  [ROLE_FILE(name)]: role(id, name, { scopeKind: "org" }, { grants }),
})
const entry = objects(["Document", "Entry"])
const drafts = ["read", "create", "update", "markDeletion"]
const layer = (): Layer => ({
  "documents/Entry/Entry.meta.json": {
    attributes: [
      attribute("place", {
        id: uuid(9961),
        physicalName: "place_id",
        type: "Ref",
        ref: REGION,
      }),
      attribute("memo", { type: "Text" }),
      ...everyForm(),
    ],
    tabularSections: [
      {
        ...{ id: uuid(99404), name: "lines", physicalName: "entry_lines" },
        attributes: everyForm(),
      },
    ],
  },
  "catalogs/Part/Part.meta.json": catalog(uuid(99405), "Part", "part", {
    numbering: { autonumber: false },
    attributes: [
      attribute("label", label),
      attribute("seal", label),
      attribute("memo", { type: "Text" }),
    ],
    tabularSections: [
      {
        ...{ id: uuid(99406), name: "lines", physicalName: "part_lines" },
        attributes: [
          attribute("goods", label),
          attribute("unit", label),
          attribute("remark", { type: "Text" }),
        ],
      },
    ],
  }),
  "catalogs/Rack/Rack.meta.json": catalog(uuid(99407), "Rack", "rack", {
    numbering: { autonumber: false },
    hierarchyType: "FoldersAndItems",
    attributes: [attribute("sku", label)],
  }),
  "catalogs/Tag/Tag.meta.json": catalog(uuid(99409), "Tag", "tag", {
    numbering: { autonumber: false },
    descriptionRequired: false,
  }),
  // Обробник міняє найменування, а порожнього база не відкине.
  "catalogs/Bin/Bin.meta.json": catalog(uuid(99410), "Bin", "bin", {
    numbering: { autonumber: false },
  }),
  "event-subscriptions/BinTrim/BinTrim.meta.json": {
    id: uuid(99411),
    kind: "EventSubscription",
    name: "BinTrim",
    physicalName: "bin_trim",
    sources: [BIN],
    event: "beforeWrite",
    handler: { schema: "public", name: "bin_trim" },
  },
  // Обробник заповнює лише порожнє: видно, хто дав значення.
  "event-subscriptions/PartSeal/PartSeal.meta.json": {
    id: uuid(99408),
    kind: "EventSubscription",
    name: "PartSeal",
    physicalName: "part_seal",
    sources: [PART],
    event: "beforeWrite",
    handler: { schema: "public", name: "part_seal" },
  },
  ...roleOf(
    KEEPER_ID,
    "EntryKeeper",
    grant(entry, [...drafts, "post", "unpost"], "any"),
    grant(
      objects(
        ["Catalog", "Part"],
        ["Catalog", "Rack"],
        ["Catalog", "Tag"],
        ["Catalog", "Bin"],
        ["Catalog", "OrgMember"]
      ),
      drafts,
      "any"
    )
  ),
  ...roleOf(
    POSTER_ID,
    "EntryPoster",
    grant(entry, ["read", "update", "post"], "any")
  ),
  ...roleOf(DRAFTER_ID, "EntryDrafter", grant(entry, drafts, "any")),
})

const files = async () => {
  const all = await postingRuntimeFiles(layer())
  all.set(
    "sql/public/bin-trim.sql",
    "CREATE FUNCTION public.bin_trim() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN NEW.description := pg_catalog.btrim(NEW.description); RETURN NEW; END $$;"
  )
  return all.set(
    "sql/public/part-seal.sql",
    "CREATE FUNCTION public.part_seal() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN IF NEW.seal IS NULL THEN NEW.seal := 'sealed'; END IF; RETURN NEW; END $$;"
  )
}

const target = heldTarget(
  files,
  async (owner) => {
    const keeper = await seedRuntimeActor(owner, [KEEPER_ID, REGION_READER_ID])
    const { org } = keeper
    const others: Record<string, string> = {}
    for (const [name, ...roles] of [
      ["drafter", DRAFTER_ID],
      ["leaver", DRAFTER_ID, POSTER_ID],
      ["racer", DRAFTER_ID, POSTER_ID],
    ] as const) {
      const seeded = await seedMember(
        owner,
        [org],
        [...roles, REGION_READER_ID]
      )
      others[name] = seeded.user
      others[`${name}Member`] = seeded.members[0]!
    }
    const place = randomUUID()
    await owner.query(
      "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
      [place, org]
    )
    return { keeper: keeper.user, org, place, ...others }
  },
  ["rights.scope-kind-unread"]
)
let url = ""
const login = heldLogin(() => url, "fill_check")
let env: Env

type Values = Record<string, unknown>
type Module = ObjectModule<object>
const run = async (
  op: Operation | Operation[],
  objectModules: Record<string, Module> = {},
  user = "keeper"
) =>
  (await runtime(env, fromPgPool(env.direct), { objectModules })).run(
    sessionOf(env.users[user]!),
    op
  )
const problemsOf = async (...args: Parameters<typeof run>) => {
  const { code, problems } = await commandRefusal(run(...args))
  expect(code).toBe("command.rejected")
  return problems
}

const full = (): Values => ({
  label: "a",
  note: "a",
  tags: [],
  subject: { type: "Catalog.Region", id: env.users.place },
  count: 0,
  ready: false,
})
const line = (over: Values = {}, ref = randomUUID()) => ({
  ref,
  ...full(),
  ...over,
})
const createEntry = (id: string, values: Values = {}, lines = [line()]) =>
  ({
    ...{ action: "create", object: ENTRY, id },
    values: {
      org: env.users.org,
      place: env.users.place,
      ...full(),
      ...values,
    },
    tabularSections: { lines },
  }) as Operation
const versionOf = async (id: string, table = "entry") =>
  Number(
    (
      await env.owner.query<{ version: string }>(
        `SELECT version::text FROM public.${table} WHERE id = $1`,
        [id]
      )
    ).rows[0]!.version
  )
const act = async (action: string, id: string, over: Values = {}) =>
  ({
    ...{ action, object: ENTRY, id, expectedVersion: await versionOf(id) },
    ...over,
  }) as Operation
/** `post` далі в пакеті: версію несе ланцюг. */
const thenPost = (id: string) =>
  ({ action: "post", object: ENTRY, id }) as Operation
const draft = async (values: Values = {}, lines = [line()]) => {
  const id = randomUUID()
  await run(createEntry(id, values, lines))
  return id
}
const stateOf = async (id: string) =>
  (
    await env.owner.query<Values>(
      `SELECT d.posted, d.deletion_mark AS marked, d.memo,
              (SELECT count(*)::int FROM public.${LEDGER_TABLE} m WHERE m.recorder_id = d.id) AS movements
         FROM public.entry d WHERE d.id = $1`,
      [id]
    )
  ).rows[0]
const onPost = (path: string): Problem => ({
  code: "fill.required-on-post",
  path,
})
const lacks = (path: string): Problem => ({ code: "fill.required", path })

beforeAll(async () => {
  const held = await target.open()
  url = held.url
  env = { ...held, ...(await login.open()) }
}, 300_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

describe("empty of T0 is empty of the database", () => {
  /** Колонка форми, яку несе випадок. */
  const columnOf = ({ attribute: a }: EmptinessCase) =>
    a.pair !== undefined
      ? "subject"
      : a.array === true
        ? "tags"
        : { String: "label", Text: "note", Integer: "count", Boolean: "ready" }[
            a.type as string
          ]!
  const storedOf = (values: Values): Values => {
    const { subject, ...rest } = values
    const { type, id } = (subject ?? {}) as { type?: unknown; id?: unknown }
    return {
      ...rest,
      subject_type: type == null ? null : "region",
      subject_id: id == null ? null : env.users.place,
    }
  }
  const insert = (table: string, row: Values) =>
    env.owner.query(
      `INSERT INTO public.${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`)})`,
      Object.values(row)
    )
  // Стандартний реквізит без проведення ядро не судить: його тримає unit.
  const cases = EMPTINESS_CASES.filter(
    ({ attribute: a }) => !a.id?.includes("#") || a.requiredOnPost === true
  )

  it.each(cases)("posting: $name", async (one) => {
    expect(isAttributeEmpty(one.attribute, one.value)).toBe(one.empty)
    const given = { [columnOf(one)]: one.value }
    const { org, place, keeper } = env.users
    await env.owner.query("BEGIN")
    try {
      for (const where of ["header", "line"]) {
        const id = randomUUID()
        await insert("entry", {
          ...{ id, org_id: org, date: new Date(), place_id: place },
          ...storedOf({ ...full(), ...(where === "header" ? given : {}) }),
        })
        await insert("entry_lines", {
          ...{ id: randomUUID(), org_id: org, parent_id: id, line_number: 1 },
          ...storedOf({ ...full(), ...(where === "line" ? given : {}) }),
        })
        const answer = await commandAs(
          env.owner,
          claimsFor("user", keeper!),
          { action: "post", object: "entry", root: id },
          "SELECT public.entry_post($1::uuid, version) FROM public.entry WHERE id = $1",
          { params: [id] }
        )
        expect({
          where,
          empty:
            "message" in answer &&
            answer.message === COMMAND_CORE_ERRORS.requiredOnPost.message,
          ...("message" in answer && !one.empty ? { answer } : {}),
        }).toEqual({ where, empty: one.empty })
      }
    } finally {
      await env.owner.query("ROLLBACK")
    }
  })

  const texts = cases.filter(
    ({ attribute: { type, array } }) =>
      (type === "String" || type === "Text") && array !== true
  )
  it.each(texts)("the CHECK of a required attribute: $name", async (one) => {
    await env.owner.query("BEGIN")
    try {
      const stored = await insert("part", {
        ...{ id: randomUUID(), org_id: env.users.org, seal: "s" },
        label: one.value,
      }).then(
        () => true,
        (error: pg.DatabaseError) => {
          expect(["23502", "23514"]).toContain(error.code)
          return false
        }
      )
      expect(stored).toBe(!one.empty)
    } finally {
      await env.owner.query("ROLLBACK")
    }
  })
})

describe("the right comes before the check", () => {
  let calls = 0
  const counting = (also?: () => Promise<unknown>) => ({
    "Document.Entry": {
      async fillCheck() {
        calls++
        await also?.()
        return []
      },
    },
  })
  const noRight = {
    code: "command.forbidden",
    reason: "no-right",
    operation: "post",
    fate: "not_applied",
  }
  const takeAway = (member: string) =>
    seedUnderMaintenance(env.owner, async () => {
      const { rowCount } = await env.owner.query(
        "DELETE FROM public.org_role_assignments WHERE subject = $1 AND archetype = $2",
        [env.users[member], POSTER_ID]
      )
      expect(rowCount).toBe(1)
    })

  it("without the right to post, never given or taken away", async () => {
    const id = await draft({ label: null })
    calls = 0
    const post = await act("post", id)
    // Стан: із правом перевірка йде.
    expect(await problemsOf(post, counting(), "leaver")).toEqual([
      onPost("label"),
    ])
    expect(calls).toBe(1)
    await takeAway("leaverMember")
    for (const user of ["drafter", "leaver"])
      expect(await commandRefusal(run(post, counting(), user))).toEqual(noRight)
    expect(calls).toBe(1)
  })

  it("taken away between the lock and the kernel: the kernel refuses", async () => {
    const id = await draft()
    calls = 0
    expect(
      await commandRefusal(
        run(
          await act("post", id),
          counting(() => takeAway("racerMember")),
          "racer"
        )
      )
    ).toEqual(noRight)
    expect(calls).toBe(1)
    expect(await stateOf(id)).toMatchObject({ posted: false, movements: 0 })
  })
})

describe("what the database fills", () => {
  const createPart = (id: string, values: Values, lines?: Values[]) =>
    ({
      ...{ action: "create", object: PART, id },
      values: { description: "Part", org: env.users.org, ...values },
      ...(lines === undefined ? {} : { tabularSections: { lines } }),
    }) as Operation
  const sealOf = async (id: string) =>
    (await env.owner.query("SELECT seal FROM public.part WHERE id = $1", [id]))
      .rows

  // Замок бере або хук, або підозра; виняток обробника — той самий.
  it.each([
    ["not named", {}],
    ["null", { seal: null }],
  ])("a column of a SQL handler, %s", async (_, over) => {
    const both: Record<string, Module>[] = [
      {},
      { "Catalog.Part": { fillCheck: () => [] } },
    ]
    for (const modules of both) {
      const id = randomUUID()
      await run(createPart(id, { label: "a", ...over }), modules)
      expect(await sealOf(id)).toEqual([{ seal: "sealed" }])
      expect(await problemsOf(createPart(randomUUID(), over), modules)).toEqual(
        [lacks("label")]
      )
    }
  })

  it("a cell the row has in the database; a new row names both of its cells", async () => {
    const id = randomUUID()
    const ref = randomUUID()
    await run(createPart(id, { label: "a" }, [{ ref, goods: "g", unit: "u" }]))
    const change = async (lines: Values[]) =>
      ({
        ...{ action: "update", object: PART, id },
        expectedVersion: await versionOf(id, "part"),
        tabularSections: { lines },
      }) as Operation
    await run(await change([{ ref, remark: "x" }]))
    expect(
      await problemsOf(
        await change([{ ref, remark: "y" }, { ref: randomUUID() }])
      )
    ).toEqual([lacks("lines.1.goods"), lacks("lines.1.unit")])
    const { rows } = await env.owner.query(
      "SELECT goods, unit, remark FROM public.part_lines WHERE parent_id = $1",
      [id]
    )
    expect(rows).toEqual([{ goods: "g", unit: "u", remark: "x" }])
  })

  it("a folder has no attribute of an item", async () => {
    const [folder, item] = [randomUUID(), randomUUID()]
    const rack = (id: string, values: Values) =>
      ({
        ...{ action: "create", object: RACK, id },
        values: { description: "Rack", org: env.users.org, ...values },
      }) as Operation
    await run(rack(folder, { isFolder: true, sku: null }))
    expect(await problemsOf(rack(item, { sku: null }))).toEqual([lacks("sku")])
    await run(rack(item, { sku: "s" }))
    const erase = async (id: string) =>
      ({
        ...{ action: "update", object: RACK, id, values: { sku: null } },
        expectedVersion: await versionOf(id, "rack"),
      }) as Operation
    await run(await erase(folder))
    expect(await problemsOf(await erase(item))).toEqual([lacks("sku")])
  })
})

// За цим правилом бази немає: колонка має `DEFAULT ''`, тож і рядок без назви, і
// відмова — лише справа сервера.
describe("the description a catalog requires", () => {
  const change = async (
    object: Operation["object"],
    id: string,
    values: Values
  ) =>
    ({
      ...{ action: "update", object, id, values },
      expectedVersion: await versionOf(id, object.name.toLowerCase()),
    }) as Operation
  const make = (object: Operation["object"], values: Values) =>
    ({
      ...{ action: "create", object, id: randomUUID() },
      values: { org: env.users.org, ...values },
    }) as Operation
  /** Рядок без назви, як його лишили прямий SQL чи час до цього правила. */
  const nameless = async (description = "") => {
    const id = randomUUID()
    await env.owner.query(
      "INSERT INTO public.part (id, org_id, label, seal, description) VALUES ($1, $2, 'a', 's', $3)",
      [id, env.users.org, description]
    )
    return id
  }
  const partOf = async (id: string) =>
    (
      await env.owner.query(
        "SELECT description, memo FROM public.part WHERE id = $1",
        [id]
      )
    ).rows[0]
  const part = (module: Module) => ({ "Catalog.Part": module })
  const checkOnly = part({ fillCheck: () => [] })
  const lacking = [lacks("description")]

  it("a new row without it, null or blank, an item and a folder", async () => {
    for (const over of [{}, { description: null }, { description: " \n" }]) {
      const item = make(PART, { label: "a", ...over })
      expect(await problemsOf(item)).toEqual(lacking)
      expect(await problemsOf(item, checkOnly)).toEqual(lacking)
      expect(await problemsOf(make(RACK, { isFolder: true, ...over }))).toEqual(
        lacking
      )
    }
  })

  it("an agent gets the same answer", async () => {
    const agent = {
      ...sessionOf(env.users.keeper!),
      act: { sub: "fill-agent" },
    }
    const { code, problems } = await commandRefusal(
      (await runtime(env, fromPgPool(env.direct))).run(
        agent,
        make(PART, { label: "a" })
      )
    )
    expect({ code, problems }).toEqual({
      code: "command.rejected",
      problems: lacking,
    })
  })

  it("not required: absent is stored empty, null is no input", async () => {
    const bare = make(TAG, {})
    await run(bare)
    const { rows } = await env.owner.query(
      "SELECT description FROM public.tag WHERE id = $1",
      [(bare as { id: string }).id]
    )
    expect(rows).toEqual([{ description: "" }])
    expect(
      await commandRefusal(run(make(TAG, { description: null })))
    ).toMatchObject({ code: "command.invalid", path: "description" })
  })

  it("a SQL handler that trims it frees nobody from it", async () => {
    for (const over of [{}, { description: null }, { description: " " }])
      expect(await problemsOf(make(BIN, over))).toEqual(lacking)
    const bin = make(BIN, { description: " Bolt " }) as { id: string }
    await run(bin as Operation)
    const { rows } = await env.owner.query(
      "SELECT description FROM public.bin WHERE id = $1",
      [bin.id]
    )
    // Стан: обробник справді міняє найменування.
    expect(rows).toEqual([{ description: "Bolt" }])
    for (const description of ["", " "])
      expect(
        await problemsOf(await change(BIN, bin.id, { description }))
      ).toEqual(lacking)
  })

  it("a member is saved without it: the user names the row", async () => {
    const member = make(MEMBER, {}) as { id: string }
    await run(member as Operation)
    const { rows } = await env.owner.query(
      "SELECT description FROM public.org_member WHERE id = $1",
      [member.id]
    )
    expect(rows).toEqual([{ description: "" }])
  })

  it("a stored row without it is saved while nobody touches it", async () => {
    // Хук, що повертає й те, чого не міняв, старого запису не блокує.
    const whole = part({
      beforeWrite: ({ draft, candidate }) => {
        const { memo, label, description } = candidate.values as Values
        return { ...draft, values: { memo, label, description } }
      },
    })
    for (const stored of ["", "  "]) {
      const id = await nameless(stored)
      for (const [memo, modules] of [
        ["bare", {}],
        ["checked", checkOnly],
        ["hooked", whole],
      ] as const) {
        await run(await change(PART, id, { memo }), modules)
        expect(await partOf(id)).toEqual({ description: stored, memo })
      }
      expect(
        await problemsOf(await change(PART, id, { description: "" }), whole)
      ).toEqual(lacking)
    }
  })

  it("an update that erases it, by the input or by a hook", async () => {
    const id = await nameless("Bolt")
    for (const description of ["", null, " "]) {
      expect(await problemsOf(await change(PART, id, { description }))).toEqual(
        lacking
      )
      expect(
        await problemsOf(
          await change(PART, id, { memo: "x" }),
          part({
            beforeWrite: ({ draft }) => ({
              ...draft,
              values: { ...draft.values, description },
            }),
          })
        )
      ).toEqual(lacking)
    }
    expect(await partOf(id)).toEqual({ description: "Bolt", memo: null })
  })
})

describe("for posting", () => {
  const module = (seen: boolean[]): Record<string, Module> => ({
    "Document.Entry": {
      fillCheck({ forPosting }) {
        seen.push(forPosting)
        return []
      },
    },
  })

  it("create and post: everything at once, nothing stored; a draft is stored", async () => {
    const id = randomUUID()
    const op = createEntry(id, { label: " ", subject: null }, [
      line(),
      line({ note: null, count: null }),
    ])
    expect(await problemsOf([op, thenPost(id)])).toEqual([
      onPost("label"),
      onPost("subject"),
      onPost("lines.1.note"),
      onPost("lines.1.count"),
    ])
    expect(await stateOf(id)).toBeUndefined()
    await run(op)
    // Окремий `post` називає те саме, хоч рядків не надіслано.
    expect(await problemsOf(await act("post", id))).toEqual([
      onPost("label"),
      onPost("subject"),
      onPost("lines.1.note"),
      onPost("lines.1.count"),
    ])
    expect(await stateOf(id)).toMatchObject({ posted: false, movements: 0 })
  })

  it("update and post of a draft: once, over the stored row and the input", async () => {
    const id = await draft({ label: null, note: null })
    const seen: boolean[] = []
    expect(
      await problemsOf(
        [await act("update", id, { values: { label: "b" } }), thenPost(id)],
        module(seen)
      )
    ).toEqual([onPost("note")])
    await run(
      [
        await act("update", id, { values: { label: "b", note: "b" } }),
        thenPost(id),
      ],
      module(seen)
    )
    expect(seen).toEqual([true, true])
    expect(await stateOf(id)).toMatchObject({ posted: true, movements: 1 })
  })

  it("what a write of the batch leaves empty, a later one may give before the post", async () => {
    const id = randomUUID()
    const change = (values: Values) =>
      ({ action: "update", object: ENTRY, id, values }) as Operation
    const first = createEntry(id, { label: null, note: null })
    // Стан: без останньої зміни пакет відмовляє.
    expect(
      await problemsOf([first, change({ label: "b" }), thenPost(id)])
    ).toEqual([onPost("note")])
    await run([
      first,
      change({ label: "b" }),
      change({ note: "b" }),
      thenPost(id),
    ])
    expect(await stateOf(id)).toMatchObject({ posted: true, movements: 1 })
    // Проведений документ проводить сервер — теж після останньої зміни.
    await run([
      await act("update", id, { values: { label: null } }),
      change({ label: "c", memo: "x" }),
    ])
    expect(await stateOf(id)).toMatchObject({ posted: true, memo: "x" })
  })

  it("an update of a posted document is for posting: the refusal leaves it posted", async () => {
    const id = await draft()
    await run(await act("post", id))
    const before = await stateOf(id)
    expect(before).toMatchObject({ posted: true, movements: 1 })
    const erase = await act("update", id, {
      values: { memo: "x", label: null },
    })
    expect(await problemsOf(erase)).toEqual([onPost("label")])
    expect(await stateOf(id)).toEqual(before)
    // Після скасування це чернетка: зберегти неповне можна.
    const seen: boolean[] = []
    const inherited = { ...(erase as Values) }
    delete inherited.expectedVersion
    await run([await act("unpost", id), inherited as Operation], module(seen))
    expect(seen).toEqual([false])
    expect(await stateOf(id)).toMatchObject({ posted: false, memo: "x" })
  })

  it("a posted or a marked document: the kernel names its state, not the empty fields", async () => {
    const seen: boolean[] = []
    const posted = await draft()
    await run(await act("post", posted))
    const marked = await draft({ label: null })
    await run(await act("markDeletion", marked, { mark: true }))
    for (const [id, refusal] of [
      [posted, COMMAND_CORE_ERRORS.posted],
      [marked, COMMAND_CORE_ERRORS.deletionMarked],
    ] as const)
      expect(
        await commandRefusal(run(await act("post", id), module(seen)))
      ).toMatchObject({ code: "command.invalid", reason: refusal.reason })
    expect(seen).toEqual([])
    // Далі в пакеті — так само: про позначку людина дізнається першою.
    expect(
      await commandRefusal(
        run(
          [
            await act("update", marked, { values: { memo: "x" } }),
            thenPost(marked),
          ],
          module(seen)
        )
      )
    ).toMatchObject({ reason: COMMAND_CORE_ERRORS.deletionMarked.reason })
    expect(seen).toEqual([false])
  })
})

// Зміна за полями проходить і поверх чужої зміни рядків: версії різні, і номер
// серед збережених указав би людині на чужу клітинку.
it("the number of a row not sent stands only while the version is the same", async () => {
  const [first, second] = [randomUUID(), randomUUID()]
  const id = await draft({}, [line({}, first), line({}, second)])
  const version = await versionOf(id)
  const change = {
    ...{ action: "update", object: ENTRY, id, expectedVersion: version },
    values: { memo: "x" },
    expectedValues: { memo: null },
  } as Operation
  const about: Record<string, Module> = {
    "Document.Entry": {
      async fillCheck({ candidate }) {
        const rows = (await (
          candidate as { rows(name: string): Promise<Values[]> }
        ).rows("lines")) as Values[]
        const at = rows.findIndex(({ ref }) => ref === second)
        return [{ code: "bad-line", path: `lines.${at}.count` }]
      },
    },
  }
  expect(await problemsOf(change, about)).toEqual([
    { code: "bad-line", path: "lines.1.count" },
  ])
  await run(
    await act("update", id, {
      tabularSections: { lines: [line({}, second), line({}, first)] },
    })
  )
  expect(await versionOf(id)).not.toBe(version)
  expect(await problemsOf(change, about)).toEqual([
    { code: "bad-line", path: "lines" },
  ])
  // Стан: сама зміна за полями пройшла б.
  await run(change)
  expect(await stateOf(id)).toMatchObject({ memo: "x" })
})
