import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  type CompiledModel,
} from "simetra/compiler"
import {
  buildPlan,
  deferredColumns,
  executePlan,
  lossItems,
  parsePlan,
  readApplyState,
  rehearsalReport,
  serializePlan,
  type ApplyDatabase,
  type ExecuteOutcome,
  type GroupDescription,
  type GroupTableDescription,
  type PlanArtifact,
  type PlanOutcome,
  type RehearsalReport,
  type SchemaEngine,
} from "simetra/schema"
import { expect } from "vitest"
import { uuid } from "../../../../simetra/test/support"
import {
  codes,
  dbs,
  engine,
  plan,
  planned,
  rehearsalOf,
  writer,
  type Json,
} from "./build-plan.support"

/**
 * Перехід групи (спека промоції §5, §7.2) справжнім планом: опис групи йде
 * внутрішнім входом `buildPlan`, решта шляху — та сама, що в інструментів.
 */

export const col = (
  n: number,
  name: string,
  physicalName: string,
  rest: Json
) => ({ id: uuid(n), name, physicalName, ...rest })
export const idCol = (n: number) =>
  col(n, "id", "id", { type: "UUID", notNull: true })
export const ct = (name: string) => `custom-tables/${name}/${name}.meta.json`
export const cat = (name: string) => `catalogs/${name}/${name}.meta.json`
/** Ключ рядка. */
export const u = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

/** Таблиця опису: `values` — нова фізична колонка → вираз. */
export const moved = (
  name: string,
  values: Record<string, string>,
  rest: Omit<GroupTableDescription, "table" | "values"> = {},
  schema = "app"
): GroupTableDescription => ({
  table: { schema, name },
  values: Object.entries(values).map(([column, expression]) => ({
    column,
    expression,
  })),
  ...rest,
})

export const planGroup = (
  url: string,
  after: CompiledModel,
  tables: GroupTableDescription[],
  reader: ApplyDatabase = dbs.reader,
  scratch: ApplyDatabase = dbs.scratch,
  using: SchemaEngine = engine
): Promise<PlanOutcome> =>
  buildPlan(
    using,
    { ...dbs, reader, scratch },
    after,
    { target: { url } },
    [],
    {
      tables,
    } satisfies GroupDescription
  )

const base = (artifact: PlanArtifact, model: CompiledModel) => ({
  planHash: artifact.planHash,
  snapshot: canonicalSnapshot(model),
  runtimeCatalog: buildRuntimeCatalog(model),
})

export const applyGroup = (
  url: string,
  artifact: PlanArtifact,
  model: CompiledModel,
  o: {
    report?: RehearsalReport
    allow?: readonly string[]
    db?: ApplyDatabase
  } = {}
) =>
  executePlan(o.db ?? writer, { url }, artifact, {
    ...base(artifact, model),
    mode: "apply",
    allow: o.allow ?? [],
    ...(o.report === undefined ? {} : { report: o.report }),
  })

/** Репетиція зі справжнім доказом двигуна. */
export async function rehearseGroup(
  url: string,
  artifact: PlanArtifact,
  model: CompiledModel,
  db: ApplyDatabase = writer,
  clock?: () => number
): Promise<ExecuteOutcome> {
  const state = await dbs.reader.transaction({ url }, "rollback", (tx) =>
    readApplyState(tx)
  )
  if (state.status === "corrupt") throw new Error("corrupt state")
  return executePlan(db, { url }, artifact, {
    ...base(artifact, model),
    mode: "rehearse",
    allow: artifact.requiredPermissions,
    ...(clock === undefined ? {} : { clock }),
    rehearsal: await rehearsalOf(
      model,
      artifact,
      deferredColumns(state, model, artifact.group ?? undefined)
    ),
  })
}

/** Звіт успішної репетиції, як його пише інструмент. */
export function reportOf(
  artifact: PlanArtifact,
  outcome: ExecuteOutcome
): RehearsalReport {
  expect(outcome.diagnostics).toEqual([])
  if (outcome.status !== "rolledBack")
    throw new Error(`not rolled back: ${outcome.status}`)
  return rehearsalReport(artifact.planHash, outcome.evidence)
}

/** План у тій формі, в якій його читає `apply`, — з файлу. */
export function fromFile(outcome: PlanOutcome): PlanArtifact {
  const parsed = parsePlan(serializePlan(planned(outcome)))
  if (!parsed.ok) throw new Error(parsed.message)
  return parsed.artifact
}

/**
 * Те, що людина погоджує в плані групи: перехід, правила, що зникають, і
 * кроки. З кроку — лише походження й SQL: решта полів несе факти бази, а вони
 * на копії й на цілі різні.
 */
export function agreed({ group, groupRules, steps }: PlanArtifact) {
  return {
    group,
    lost: groupRules?.lost,
    steps: steps.map(({ origin, sql }) => ({ origin, sql })),
  }
}

/** Перелік дозволів плану; крок — його SQL, бо номер кроку нічого не каже. */
export const permissionsOf = (artifact: PlanArtifact): string[] =>
  artifact.requiredPermissions.map(
    (id) => artifact.steps.find((s) => s.id === id)?.sql ?? id
  )

/**
 * Увесь шлях: план із файлу, репетиція, застосування, повторний план без опису.
 * `allow` — дослівний перелік дозволів, крок — його SQL: узятий з артефакту,
 * перелік не показав би зайвого; `loss` — так само дослівно пункти, які просить
 * звіт репетиції. Замок поза слідом плану видно лише на доказі й репетиції.
 */
export async function pass(
  url: string,
  after: CompiledModel,
  tables: GroupTableDescription[],
  o: {
    allow?: string[]
    loss?: string[]
    codes?: string[]
    db?: ApplyDatabase
  } = {}
): Promise<PlanArtifact> {
  const outcome = await planGroup(url, after, tables)
  const artifact = fromFile(outcome)
  expect(permissionsOf(artifact)).toEqual(o.allow ?? [])
  // Сира фікстура має те, чого модель каталогу не несе: це попередження про неї
  expect(codes(outcome).filter((c) => c !== "engine.unrepresentable")).toEqual(
    o.codes ?? ["plan.schema-only-proof"]
  )
  const report = reportOf(artifact, await rehearseGroup(url, artifact, after))
  const loss = lossItems(report.losses).map((i) => i.token)
  expect(loss).toEqual(o.loss ?? [])
  const applied = await applyGroup(url, artifact, after, {
    report,
    allow: [...artifact.requiredPermissions, ...loss],
    ...(o.db === undefined ? {} : { db: o.db }),
  })
  expect(applied.diagnostics).toEqual([])
  expect(applied.status).toBe("committed")
  expect(await plan(url, after)).toMatchObject({ status: "unchanged" })
  return artifact
}
