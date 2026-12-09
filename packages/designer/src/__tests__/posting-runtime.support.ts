import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import pg from "pg"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  acceptDebt,
  expectClean,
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
  heldResource,
  seedMarker,
  seedRuntimeActor,
  seedUnderMaintenance,
  withModelTarget,
} from "./support/db"
import type { Env } from "./tenant-creation.support"

/**
 * Спільне для DB-кейсів рантайму проведення (К3, частина В): фікстура К3
 * частин А і Б плюс тестовий документ `Entry` з регістром залишків `LedgerBal`
 * (вимір кожного типу, що має пройти `ctx.balances` без втрат), ціль із
 * закоміченою моделлю й два актори одного тенанта: `w` проводить і править
 * (без `unpost`), `c` ще й скасовує проведення. Усе тестове — тут, а не у
 * спільній фікстурі К3: її дефолти бережуть тести частин А і Б.
 */

const ref = (kind: string, name: string) => ({ kind, name })

export const ENTRY_TABLE = "entry"
export const LEDGER_TABLE = "ledger_bal"
export const ENTRY_WRITER_ID = uuid(9950)
export const REGION_READER_ID = uuid(9962)
export const REPORT_MARKER_ID = uuid(9963)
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

/** Файли моделі рантайму проведення: К3, `Entry` і запит рухів `ReportNote`. */
export async function postingRuntimeFiles(): Promise<Map<string, string>> {
  const note = reportNoteBlock()
  const entry = ledgerBlock()
  const files = policyDomain(
    writeRoles(),
    commandCoreLayer(),
    postingK3Layer(),
    note.layer,
    ledgerLayer(),
    profileLayer()
  )
  for (const handler of [note, entry])
    for (const [path, text] of Object.entries(handler.sql))
      files.set(path, text)
  return acceptDebt(files)
}

export interface PostingTarget extends Omit<
  Env,
  "login" | "direct" | "pooled"
> {
  org: string
}

/**
 * Ціль моделі рантайму проведення (як `heldTarget`, але діагностика
 * `rights.scope-kind-unread` вид `crew` фікстури К3 дозволена) із двома
 * акторами тенанта.
 */
export const heldPostingTarget = () =>
  heldResource<PostingTarget>(async (use) => {
    const metadata = await postingRuntimeFiles()
    const result = await compile(metadata)
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const model = result.model!
    const dir = join(await mkdtemp(join(tmpdir(), "simetra-posting-")), "md")
    for (const [path, content] of metadata) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), content)
    }
    try {
      await withModelTarget(model, async (url) => {
        const owner = new pg.Client({ connectionString: url })
        await owner.connect()
        try {
          await seedMarker(owner, model.hash)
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
          await use({
            dir,
            url,
            model,
            catalog: buildRuntimeCatalog(model),
            owner,
            users: { w: w.user, c, org: w.org },
            org: w.org,
          })
        } finally {
          await owner.end()
        }
      })
    } finally {
      await rm(dirname(dir), { recursive: true, force: true })
    }
  })
