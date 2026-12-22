import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import pg from "pg"
import { afterEach, describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { readMetadataDir } from "../io/metadata-dir"
import {
  GAUGE_FILE,
  acceptDebt,
  policyDomain,
  profileLayer,
  runtimeValuesLayer,
  uuid,
  type Layer,
} from "../../../simetra/test/support"
import type { ApplyData, PlanData } from "../tools/apply-tools"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import { SIMETRA, errors, options } from "./rights-admin-commands.support"
import { withIdentityTarget } from "./support/db"

/**
 * Звіт сумісності хостів у `plan` (ADR-0159): каталог «до» — marker справжньої
 * бази після `apply`, а не фікстура, тож звіт доводить лише Postgres. Кожен
 * план — над тією самою застосованою А; жоден звіт плану не відмовляє.
 */

// Літерали, а не константи фікстури: оракули `id` невідповідності
const GAUGE_ID = "00000000-0000-4000-8000-000000007503"
const PROBE_ID = "00000000-0000-4000-8000-000000006945"

const PROBE = "catalogs/Probe/Probe.meta.json"
const probe = {
  id: uuid(6945),
  kind: "Catalog",
  name: "Probe",
  physicalName: "probe",
  kindLabel: "probe",
  scope: "org",
}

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

/** А: домен значень рантайму з додатковим довідником `Probe`. */
const MODEL_A: Layer = { [PROBE]: probe }
/** Б = А + nullable `remark`: старий хост працює далі. */
const MODEL_B: Layer = {
  ...MODEL_A,
  ...gaugeWith({
    id: uuid(6946),
    name: "remark",
    physicalName: "remark",
    type: "String",
    length: 40,
  }),
}
/** В = А + обов'язковий `grade`: `create` старого хоста впав би `23502`. */
const MODEL_C: Layer = {
  ...MODEL_A,
  ...gaugeWith({
    id: uuid(6947),
    name: "grade",
    physicalName: "grade",
    type: "String",
    length: 10,
    required: true,
  }),
}
/**
 * Г = А без `Probe`. Напрямок (І-5): хост А знає `Probe`, застосований Г —
 * ні, тож `incompatible`; навпаки (хост Г під застосованим А) було б
 * `compatible`.
 */
const MODEL_D: Layer = {}

const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((d) => d()))
})

/** Корінь проєкту з `node_modules/simetra`; тека метаданих — без файлів. */
async function newProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "simetra-plan-hosts-"))
  await mkdir(join(root, "node_modules"))
  await symlink(SIMETRA, join(root, "node_modules", "simetra"), "dir")
  disposers.push(() => rm(root, { recursive: true, force: true }))
  return join(root, "metadata")
}

/** Переписує теку метаданих моделлю шару. */
async function writeModel(dir: string, layer: Layer): Promise<void> {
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
}

/** `plan`, що будує план без помилок: звіт хостів план не зупиняє. */
async function plan(dir: string, url: string): Promise<PlanData> {
  const r = await invoke(toolByName("plan")!, {}, options(dir, url))
  expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
  expect(r.data).toHaveProperty("planHash")
  return r.data as PlanData
}

describe("host compatibility report of plan", () => {
  it("judges the marker catalog before against the model catalog after", async () => {
    const dir = await newProject()
    await writeModel(dir, MODEL_A)
    await withIdentityTarget(async (url) => {
      // І-4: перше застосування — каталогу «до» немає
      const first = await plan(dir, url)
      expect(first.hostCompatibility).toEqual({
        status: "not-judged",
        reason: "fresh",
      })
      const applied = await invoke(
        toolByName("apply")!,
        {
          plan: first.file,
          planHash: first.planHash,
          allow: first.requiredPermissions,
        },
        options(dir, url)
      )
      expect(errors(applied), JSON.stringify(applied.diagnostics)).toEqual([])
      expect((applied.data as ApplyData).hostCompatibility).toEqual({
        status: "not-judged",
        reason: "fresh",
      })

      // Розширення: новий nullable реквізит
      await writeModel(dir, MODEL_B)
      expect((await plan(dir, url)).hostCompatibility).toEqual({
        status: "compatible",
      })

      // Новий обов'язковий реквізит
      await writeModel(dir, MODEL_C)
      expect((await plan(dir, url)).hostCompatibility).toEqual({
        status: "incompatible",
        section: "objects",
        id: GAUGE_ID,
      })

      // І-5: модель прибирає об'єкт, який знає хост «до»
      await writeModel(dir, MODEL_D)
      expect((await plan(dir, url)).hostCompatibility).toEqual({
        status: "incompatible",
        section: "objects",
        id: PROBE_ID,
      })

      // І-4: marker бази до правила — без каталогу; та сама модель дає план
      // без кроків, що допише каталог (`docs/architecture/metadata-pipeline.md`
      // «Каталог рантайму»)
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        await owner.query("UPDATE simetra.marker SET runtime_catalog = NULL")
      } finally {
        await owner.end()
      }
      await writeModel(dir, MODEL_A)
      const rewrite = await plan(dir, url)
      expect(rewrite.steps).toEqual([])
      expect(rewrite.hostCompatibility).toEqual({
        status: "not-judged",
        reason: "catalog-not-recorded",
      })
    })
  }, 300_000)
})
