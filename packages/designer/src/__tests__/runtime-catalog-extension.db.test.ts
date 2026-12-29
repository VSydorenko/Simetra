import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import pg from "pg"
import { afterEach, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  type MetadataRef,
  type RuntimeCatalog,
} from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  type CommandDatabase,
} from "simetra/server"
import { readMetadataDir } from "../io/metadata-dir"
import {
  GAUGE_FILE,
  acceptDebt,
  customTable,
  policyDomain,
  profileLayer,
  runtimeValuesLayer,
  uuid,
  type Layer,
} from "../../../simetra/test/support"
import { header, refusal } from "./command-runtime.support"
import { REQUEST_ROLE, SIMETRA, deploy } from "./rights-admin-commands.support"
import {
  seedRuntimeActor,
  sessionOf,
  withIdentityTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * Розширення моделі під живим хостом (`docs/architecture/server-command.md`
 * «Старт рантайму»): база, застосована справжніми `plan` + `apply` (без
 * `seedMarker`), тримає каталог рантайму, а старий хост судить його на старті.
 * Що нова колонка, нова таблиця й рядки ТЧ, записані новим хостом, переживають
 * запис старого, доводить лише Postgres — unit-суддя бачить тільки каталоги.
 */

const GAUGE: MetadataRef = { kind: "Catalog", name: "Gauge" }
// Літерал, а не константа фікстури: оракул `id` невідповідності
const GAUGE_ID = "00000000-0000-4000-8000-000000007503"

const METER = "custom-tables/Meter/Meter.meta.json"
const DIAL = "custom-tables/Dial/Dial.meta.json"

const column = (n: number, name: string, type: Record<string, unknown>) => ({
  id: uuid(n),
  name,
  physicalName: name,
  ...type,
})
const meterColumns = [
  column(6932, "id", { type: "UUID", notNull: true }),
  column(6933, "label", { type: "String", length: 20 }),
]
const meter = (extra: unknown[] = []) =>
  customTable("Meter", {
    id: uuid(6931),
    scope: "none",
    columns: [...meterColumns, ...extra],
  })
// Шар зливається поверхово: масив реквізитів передається цілим
const gaugeWith = (attribute: Record<string, unknown>): Layer => ({
  [GAUGE_FILE]: {
    attributes: [
      ...(runtimeValuesLayer()[GAUGE_FILE] as { attributes: unknown[] })
        .attributes,
      attribute,
    ],
  },
})

/** А: власний довідник `Gauge` із ТЧ `lines` і `CustomTable` `Meter`. */
const MODEL_A: Layer = { [METER]: meter() }
/** Б = А + nullable `remark`, колонка `Meter.serial` і нова таблиця `Dial`. */
const MODEL_B: Layer = {
  ...gaugeWith({
    id: uuid(6930),
    name: "remark",
    physicalName: "remark",
    type: "String",
    length: 40,
  }),
  [METER]: meter([column(6934, "serial", { type: "String", length: 20 })]),
  [DIAL]: customTable("Dial", {
    id: uuid(6935),
    scope: "none",
    columns: [column(6936, "id", { type: "UUID", notNull: true })],
  }),
}
/** В = А + обов'язковий `grade`: `create` старого хоста впав би `23502`. */
const MODEL_C: Layer = {
  ...gaugeWith({
    id: uuid(6937),
    name: "grade",
    physicalName: "grade",
    type: "String",
    length: 10,
    required: true,
  }),
  [METER]: meter(),
}

const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((d) => d()))
})

/** Корінь проєкту з `node_modules/simetra`; тека метаданих — без файлів. */
async function newProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "simetra-catalog-extension-"))
  await mkdir(join(root, "node_modules"))
  await symlink(SIMETRA, join(root, "node_modules", "simetra"), "dir")
  disposers.push(() => rm(root, { recursive: true, force: true }))
  return join(root, "metadata")
}

/** Переписує теку метаданих моделлю шару й повертає її каталог рантайму. */
async function writeModel(dir: string, layer: Layer): Promise<RuntimeCatalog> {
  const files = await acceptDebt(
    policyDomain(runtimeValuesLayer(), profileLayer(), layer)
  )
  await rm(dir, { recursive: true, force: true })
  for (const [path, content] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  const compiled = await compile(await readMetadataDir(dir))
  expect(compiled.diagnostics).toEqual([])
  return buildRuntimeCatalog(compiled.model!)
}

describe("model extension under a running host", () => {
  it("an old host keeps working after an additive apply and refuses a required attribute", async () => {
    const dir = await newProject()
    const catalogA = await writeModel(dir, MODEL_A)
    await withIdentityTarget(async (url) => {
      await deploy(dir, url)
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        const me = await seedRuntimeActor(owner)
        const session = sessionOf(me.user)
        const linesOf = async (id: string) =>
          (
            await owner.query(
              "SELECT id, line_number, note FROM public.gauge_lines WHERE parent_id = $1 ORDER BY line_number",
              [id]
            )
          ).rows

        // Поки роль входу — член ролі команд, `plan` відмовляє
        // `plan.platform-role-shape`: вхід живе лише між розгортаннями, а R1 —
        // один об'єкт рантайму над портом, що бере пул поточного входу.
        let pool: pg.Pool | undefined
        const database: CommandDatabase = {
          connect: () => fromPgPool(pool!).connect(),
        }
        const withLogin = (body: () => Promise<void>) =>
          withRuntimeLogin(
            url,
            [PLATFORM_ROLES.command, REQUEST_ROLE],
            async (login) => {
              pool = new pg.Pool({ connectionString: login })
              try {
                await body()
              } finally {
                await pool.end()
                pool = undefined
              }
            }
          )

        // 1. Хост R1 з каталогом А стартує над застосованою А
        const first = randomUUID()
        const firstLine = randomUUID()
        let r1!: Awaited<ReturnType<typeof createCommandRuntime>>
        let firstVersion = 0
        await withLogin(async () => {
          r1 = await createCommandRuntime({ database, catalog: catalogA })
          const created = await r1.run(session, {
            action: "create",
            object: GAUGE,
            id: first,
            values: { description: "Gauge", org: me.org },
            tabularSections: { lines: [{ ref: firstLine, note: "a" }] },
          })
          firstVersion = created.operations[0]!.row!.version as number
        })

        // 2. Б — справжні `plan` + `apply` над тією самою базою
        const catalogB = await writeModel(dir, MODEL_B)
        // Б — розширення: план не просить жодного дозволу.
        await deploy(dir, url, (plan) => {
          expect(plan.requiredPermissions).toEqual([])
        })

        const third = randomUUID()
        const thirdLine = randomUUID()
        await withLogin(async () => {
          // R1 після Б: create, update зі зміною ТЧ і read
          const second = randomUUID()
          const created = await r1.run(session, {
            action: "create",
            object: GAUGE,
            id: second,
            values: { description: "Gauge", org: me.org },
          })
          expect(created.operations).toHaveLength(1)
          const added = randomUUID()
          const updated = await r1.run(session, {
            action: "update",
            object: GAUGE,
            id: first,
            expectedVersion: firstVersion,
            values: { reading: 3 },
            tabularSections: {
              lines: [
                { ref: firstLine, note: "a2" },
                { ref: added, note: "b" },
              ],
            },
          })
          const row = updated.operations[0]!.row!
          expect(row).toMatchObject({ reading: 3 })
          expect(await r1.read(session, { object: GAUGE, id: first })).toEqual({
            rows: [header(row)],
          })
          expect(await linesOf(first)).toEqual([
            { id: firstLine, line_number: 1, note: "a2" },
            { id: added, line_number: 2, note: "b" },
          ])

          // Новий хост із каталогом А теж стартує над Б
          const fresh = await createCommandRuntime({
            database,
            catalog: catalogA,
          })
          expect(
            (await fresh.read(session, { object: GAUGE, id: second })).rows
          ).toHaveLength(1)

          // І-9: нова колонка й рядок ТЧ хоста Б переживають update R1
          const hostB = await createCommandRuntime({
            database,
            catalog: catalogB,
          })
          const written = await hostB.run(session, {
            action: "create",
            object: GAUGE,
            id: third,
            values: { description: "Gauge", org: me.org, remark: "kept" },
            tabularSections: { lines: [{ ref: thirdLine, note: "from b" }] },
          })
          await r1.run(session, {
            action: "update",
            object: GAUGE,
            id: third,
            expectedVersion: written.operations[0]!.row!.version as number,
            values: { reading: 5 },
          })
        })
        expect(
          (
            await owner.query(
              "SELECT remark, reading FROM public.gauge WHERE id = $1",
              [third]
            )
          ).rows
        ).toEqual([{ remark: "kept", reading: 5 }])
        expect(await linesOf(third)).toEqual([
          { id: thirdLine, line_number: 1, note: "from b" },
        ])

        // 3. В — новий обов'язковий реквізит. Рядки прибрано: без
        // `defaultValue` NULL у новій обов'язковій колонці план відмовив би
        await owner.query("DELETE FROM public.gauge_lines")
        await owner.query("DELETE FROM public.gauge")
        const catalogC = await writeModel(dir, MODEL_C)
        await deploy(dir, url)
        await withLogin(async () => {
          expect(
            await refusal(createCommandRuntime({ database, catalog: catalogA }))
          ).toEqual({
            code: "command.model-mismatch",
            reason: "incompatible",
            section: "objects",
            id: GAUGE_ID,
            hashes: {
              catalog: catalogA.snapshotHash,
              applied: catalogC.snapshotHash,
            },
          })
        })
      } finally {
        await owner.end()
      }
    })
  }, 300_000)
})
