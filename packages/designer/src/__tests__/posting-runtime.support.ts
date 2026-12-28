import { randomUUID } from "node:crypto"
import {
  catalogIndex,
  readQueryToWire,
  type ObjectModule,
  type Operation,
  type ReadQueryValue,
  type ServerReadQuery,
  type SessionClaims,
  type WireReadResult,
} from "simetra/model"
import {
  createDataHandler,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import {
  acceptDebt,
  uuid,
} from "../../../simetra/src/compiler/__tests__/helpers"
import {
  TASK_WRITER_ID,
  commandCoreLayer,
  grant,
  objects,
  policyDomain,
  role,
  ROLE_FILE,
  writeRoles,
  type HandlerFixture,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  REPORT_CONTROLLER_ID,
  REPORT_WRITER_ID,
  postingK3Layer,
  reportNoteBlock,
} from "../../../simetra/src/compiler/__tests__/fixtures/posting-k3"
import { profileLayer, signUp } from "../../../simetra/test/support"
import {
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
} from "./support/db"
import { heldTarget, runtime, type Env } from "./tenant-creation.support"

/**
 * Спільне для DB-кейсів рантайму проведення: фікстура проведення
 * плюс тестовий документ `Entry` з регістром залишків `LedgerBal`
 * (вимір кожного типу, що має пройти `ctx.balances` без втрат), ціль із
 * закоміченою моделлю й актори одного тенанта: `w` проводить і править
 * (без `unpost`), `c` ще й скасовує проведення та позначає, `m` лише позначає
 * (без `unpost`), `u` — як `c`, але без позначки; `p` править усі
 * звіти, а проводить і скасовує лише за своїми задачами (`pMember` — його
 * рядок учасника). Усе тестове — тут, а не у
 * спільній фікстурі проведення: її дефолти бережуть інші тести.
 */

const ref = (kind: string, name: string) => ({ kind, name })

export const ENTRY_TABLE = "entry"
export const LEDGER_TABLE = "ledger_bal"
export const ENTRY_WRITER_ID = uuid(9950)
export const REGION_READER_ID = uuid(9962)
export const REPORT_MARKER_ID = uuid(9963)
export const REPORT_OWNER_ID = uuid(9964)
/** Найбільше за 2^53: JS-число його вже округлює. */
export const BIG = 9007199254740993n

export const ENTRY: { kind: "Document"; name: "Entry" } = {
  kind: "Document",
  name: "Entry",
}
export const LEDGER = {
  kind: "AccumulationRegister",
  name: "LedgerBal",
} as const

/**
 * Регістр `LedgerBal` і документ `Entry`, що пише в нього один рух запитом
 * SQL: логічний, момент, пара, велике ціле й число з масштабом у вимірах,
 * ціле й число з масштабом у ресурсах. Пара посилається на `Region` чи `Task`.
 */
export function ledgerLayer(): Layer {
  return {
    "accumulation-registers/LedgerBal/LedgerBal.meta.json": {
      id: uuid(9951),
      kind: "AccumulationRegister",
      name: "LedgerBal",
      physicalName: LEDGER_TABLE,
      kindLabel: LEDGER_TABLE,
      scope: "org",
      registerType: "Balance",
      recorderTypes: [ref("Document", "Entry")],
      dimensions: [
        { id: uuid(9952), name: "flag", physicalName: "flag", type: "Boolean" },
        { id: uuid(9953), name: "at", physicalName: "at", type: "DateTime" },
        {
          id: uuid(9954),
          name: "place",
          physicalName: "place",
          type: "Ref",
          allowedTypes: [ref("Catalog", "Region"), ref("Document", "Task")],
        },
        { id: uuid(9955), name: "big", physicalName: "big", type: "BigInt" },
        {
          id: uuid(9956),
          name: "rate",
          physicalName: "rate",
          type: "Numeric",
          precision: 12,
          scale: 4,
        },
      ],
      resources: [
        {
          id: uuid(9957),
          name: "count",
          physicalName: "count",
          type: "Integer",
        },
        {
          id: uuid(9958),
          name: "money",
          physicalName: "money",
          type: "Numeric",
          precision: 12,
          scale: 4,
        },
      ],
    },
    "documents/Entry/Entry.meta.json": {
      id: uuid(9960),
      kind: "Document",
      name: "Entry",
      physicalName: ENTRY_TABLE,
      kindLabel: ENTRY_TABLE,
      scope: "org",
      numbering: { autonumber: false },
      attributes: [
        {
          id: uuid(9961),
          name: "place",
          physicalName: "place_id",
          type: "Ref",
          ref: ref("Catalog", "Region"),
        },
      ],
      registerMovements: [ref("AccumulationRegister", "LedgerBal")],
      posting: { movements: [] },
    },
    // Рядок ТЧ посилається на `Region`: невидиме посилання — `command.invalid`
    [ROLE_FILE("RegionReader")]: role(
      REGION_READER_ID,
      "RegionReader",
      { scopeKind: "org" },
      {
        grants: [grant(objects(["Catalog", "Region"]), ["read"], "any")],
      }
    ),
    // `markDeletion` звіту (К3-18): роль `ReportController` його не дає
    [ROLE_FILE("ReportMarker")]: role(
      REPORT_MARKER_ID,
      "ReportMarker",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            objects(["Document", "TaskReport"]),
            ["read", "markDeletion"],
            "any"
          ),
        ],
      }
    ),
    // `unpost` вимагає `post` (`rights.requires-missing`), тож ролі з першим без
    // другого немає. Права розходяться лише на рядку: свій звіт роль проводить,
    // а зміна, що віддає його іншому, лишає скасування без проведення
    [ROLE_FILE("ReportOwner")]: role(
      REPORT_OWNER_ID,
      "ReportOwner",
      { scopeKind: "org" },
      {
        grants: [
          grant(objects(["Document", "TaskReport"]), ["read", "update"], "any"),
          grant(objects(["Document", "TaskReport"]), ["post", "unpost"], "own"),
        ],
      }
    ),
    [ROLE_FILE("EntryWriter")]: role(
      ENTRY_WRITER_ID,
      "EntryWriter",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            objects(["Document", "Entry"]),
            ["read", "create", "update", "post"],
            "any"
          ),
        ],
      }
    ),
  }
}

/** Запит рухів `Entry`: значення вимірів і ресурсів — літерали й дата шапки. */
export function ledgerBlock(): HandlerFixture {
  return {
    layer: {},
    sql: {
      "documents/Entry/Entry.sql": `-- @movements LedgerBal
SELECT d.date, 'Receipt', true, d.date, 'region', d.place_id, ${BIG}::bigint, 1.5::numeric(12,4), 7, 1.2300::numeric(12,4)
FROM public.entry d
WHERE d.id = p_document_id
ORDER BY 1
-- @end
`,
    },
  }
}

/**
 * Файли моделі рантайму проведення: фікстура проведення, `Entry` і запит рухів
 * `ReportNote`; `layers` — доповнення одного файлу тестів.
 */
export async function postingRuntimeFiles(
  ...layers: Layer[]
): Promise<Map<string, string>> {
  const note = reportNoteBlock()
  const entry = ledgerBlock()
  const files = policyDomain(
    writeRoles(),
    commandCoreLayer(),
    postingK3Layer(),
    note.layer,
    ledgerLayer(),
    profileLayer(),
    ...layers
  )
  for (const handler of [note, entry])
    for (const [path, text] of Object.entries(handler.sql))
      files.set(path, text)
  return acceptDebt(files)
}

/**
 * Ціль моделі рантайму проведення: `heldTarget` з дозволеною діагностикою
 * `rights.scope-kind-unread` (вид `crew` фікстури проведення) і акторами
 * тенанта; тенант — `users.org`. `layers` — доповнення одного файлу тестів.
 */
export const heldPostingTarget = (...layers: Layer[]) =>
  heldPostingFiles(() => postingRuntimeFiles(...layers))

/** Те саме з готовими файлами: файл тестів додає до них свій SQL. */
export const heldPostingFiles = (files: () => Promise<Map<string, string>>) =>
  heldTarget(
    files,
    async (owner) => {
      const w = await seedRuntimeActor(owner, [
        REPORT_WRITER_ID,
        TASK_WRITER_ID,
        ENTRY_WRITER_ID,
        REGION_READER_ID,
      ])
      let c = ""
      await seedUnderMaintenance(owner, async () => {
        c = await signUp(owner)
        const member = randomUUID()
        await owner.query(
          "INSERT INTO public.org_member (id, org_id, user_id) VALUES ($1, $2, $3)",
          [member, w.org, c]
        )
        for (const archetype of [
          REPORT_CONTROLLER_ID,
          TASK_WRITER_ID,
          REGION_READER_ID,
          REPORT_MARKER_ID,
        ])
          await owner.query(
            "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
            [randomUUID(), w.org, member, archetype]
          )
      })
      const only = async (...archetypes: string[]) =>
        (await seedMember(owner, [w.org], archetypes)).user
      const p = await seedMember(
        owner,
        [w.org],
        [REPORT_OWNER_ID, REGION_READER_ID]
      )
      return {
        w: w.user,
        c,
        m: await only(REPORT_MARKER_ID, REGION_READER_ID),
        u: await only(REPORT_CONTROLLER_ID, REGION_READER_ID),
        p: p.user,
        pMember: p.members[0]!,
        org: w.org,
      }
    },
    ["rights.scope-kind-unread"]
  )

/** Відповідь одного запиту пакета читання дроту, фізичними колонками. */
export interface WireReadItem {
  ok: boolean
  value: WireReadResult
}

/** Запити одним пакетом читання дроту від імені `session`. */
export async function wireRead(
  env: Env,
  rt: CommandRuntime,
  session: SessionClaims,
  queries: readonly ServerReadQuery[]
): Promise<WireReadItem[]> {
  const index = catalogIndex(env.catalog.objects, env.catalog.registers)
  const items = queries.map((query) => {
    const wire = readQueryToWire(index, query)
    if (!wire.ok) throw new Error(`unmapped: ${JSON.stringify(wire)}`)
    return { type: "query", query: wire.value }
  })
  const response = await createDataHandler(rt)(
    session,
    { subject: session.sub, request: { type: "read", items } },
    { inProcess: true }
  )
  if (!response.ok) throw new Error(JSON.stringify(response.error))
  return (response.value as { items: WireReadItem[] }).items
}

/**
 * Запити через `ctx.read` у хуку запису звіту в тенант `org`: роль команд із
 * claims користувача `session`, який мусить мати право створити звіт.
 */
export async function hookRead(
  env: Env,
  session: SessionClaims,
  org: string,
  queries: readonly ServerReadQuery[]
): Promise<ReadQueryValue[]> {
  const seen: ReadQueryValue[] = []
  const modules: Record<string, ObjectModule<object>> = {
    "Document.TaskReport": {
      async onWrite({ ctx }) {
        for (const query of queries) seen.push(await ctx.read(query))
      },
    },
  }
  const hooked = await runtime(env, fromPgPool(env.direct), {
    objectModules: modules,
  })
  await hooked.run(session, {
    action: "create",
    object: { kind: "Document", name: "TaskReport" },
    id: randomUUID(),
    values: { org, date: "2026-04-01T10:00:00+00:00" },
  } as Operation)
  return seen
}
