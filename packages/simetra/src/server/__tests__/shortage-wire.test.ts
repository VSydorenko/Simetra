import { beforeAll, describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  type CompiledModel,
} from "simetra/compiler"
import {
  catalogIndex,
  errorFromWire,
  type DataResponse,
  type RuntimeCatalog,
  type Shortage,
} from "simetra/model"
import {
  TASK_HOURS_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  refAttribute,
  writeRoles,
} from "../../compiler/__tests__/fixtures/rights"
import { postingK3Layer } from "../../compiler/__tests__/fixtures/posting-k3"
import { uuid } from "../../compiler/__tests__/helpers"
import { createDataHandler } from "../data-handler"
import { handlerRecorder } from "./handler-recorder"
import type { RequestOrigin } from "../origin"
import { session, setup } from "./harness"

/**
 * `shortage` відмови проведення доходить до клієнта через
 * обробник даних — регістр UUID, ресурс і ключі фізичними колонками, значення
 * у формі передачі; клієнтський індекс повертає логічну форму. Рівень unit:
 * мапінг — робота T0 у процесі, а відмова хука
 * відкочується до запису, тож вердикту Postgres тут немає. Каталог — з
 * компілятора (шар проведення), не рукописний: оракул — літерали фізичних імен.
 */

// Ресурс у колонці з іншим ім'ям: інакше логічне ім'я на дроті не відрізнити
// від фізичного (у шарі проведення `hours` лежить у `hours`).
const RESOURCE_COLUMN = {
  [TASK_HOURS_FILE]: {
    resources: [
      {
        id: "00000000-0000-4000-8000-000000006532",
        name: "hours",
        physicalName: "hours_spent",
        type: "Numeric",
        precision: 10,
        scale: 2,
      },
    ],
  },
}

const TASK_REPORT = "00000000-0000-4000-8000-000000006540"
const TASK_HOURS = "00000000-0000-4000-8000-000000006530"
const ID = "11111111-1111-4111-8111-111111111111"
const ORG = "22222222-2222-4222-8222-222222222222"
const REGION = "33333333-3333-4333-8333-333333333333"
const HTTP: RequestOrigin = {
  secFetchSite: "same-origin",
  expectedOrigin: "https://app.example",
}
// Хук будує каталог однією компіляцією домену політик із шаром проведення.
const COMPILE_TIMEOUT = 60_000

let model: CompiledModel
let catalog: RuntimeCatalog
beforeAll(async () => {
  const { model: compiled, diagnostics } = await compileRights(
    policyDomain(
      writeRoles(),
      commandCoreLayer(),
      postingK3Layer(),
      RESOURCE_COLUMN
    )
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = compiled!
  catalog = buildRuntimeCatalog(model)
}, COMPILE_TIMEOUT)

const shortage = {
  register: { kind: "AccumulationRegister" as const, name: "TaskHours" },
  resource: "hours",
  key: { org: ORG, region: REGION, grade: "1.5" },
}

const CONTEXT = { requestId: "shortage-request-1" }

async function post(
  built: RuntimeCatalog,
  shortage: Shortage
): Promise<DataResponse> {
  const sections = built.objects.find(
    (o) => o.id === TASK_REPORT
  )!.tabularSections
  const { runtime } = await setup(
    // Замок і ядро проведення відповідають рядком документа: ключ, версія,
    // скоуп; рядків ТЧ, які судить перевірка, немає.
    (text) => {
      const row = JSON.stringify({ id: ID, version: 2, org_id: ORG })
      if (text.includes("::text AS tabular"))
        return {
          rows: [
            {
              row,
              tabular: JSON.stringify(
                Object.fromEntries(
                  sections.map(({ table }) => [table.name, []])
                )
              ),
            },
          ],
        }
      return text.endsWith("AS r") ? { rows: [{ r: row }] } : undefined
    },
    {
      catalog: built,
      objectModules: {
        "Document.TaskReport": {
          posting: ({ ctx }) => ctx.reject("not-enough-hours", { shortage }),
        },
      },
    }
  )
  const report = built.objects.find((o) => o.id === TASK_REPORT)!
  const handler = createDataHandler(runtime, {
    diagnostics: handlerRecorder().diagnostics,
  })
  return handler(
    session,
    {
      subject: session.sub,
      request: {
        type: "run",
        operation: {
          action: "post",
          object: TASK_REPORT,
          id: ID,
          expectedVersion: 1,
        },
        kernels: { [TASK_REPORT]: report.kernelHash },
      },
    },
    HTTP,
    CONTEXT
  )
}

describe("shortage through the data handler", () => {
  it("puts the register UUID and physical columns on the wire; the client index maps them back", async () => {
    const response = await post(catalog, shortage)
    if (response.ok) throw new Error(JSON.stringify(response.value))
    expect(response.requestId).toBe(CONTEXT.requestId)
    expect(response.error).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "not-enough-hours",
      operation: "post",
      object: TASK_REPORT,
      problems: [{ code: "not-enough-hours" }],
      shortage: {
        register: TASK_HOURS,
        resource: "hours_spent",
        key: { org_id: ORG, region_id: REGION, grade: "1.5" },
      },
    })
    const client = buildClientCatalog(catalog, model)
    expect(
      errorFromWire(
        catalogIndex(client.objects, client.registers),
        response.error
      )
    ).toEqual({
      code: "command.rejected",
      reason: "not-enough-hours",
      operation: "post",
      object: { kind: "Document", name: "TaskReport" },
      problems: [{ code: "not-enough-hours" }],
      fate: "not_applied",
      shortage,
    })
  })
})

// Поліморфний вимір у ключі нестачі: одне логічне значення `{ type, id }`, на
// дроті — дві фізичні колонки пари. Ключ, що назвав би пару двічі, відмовив
// би повному логічному ключу ще в `ctx.reject`.
describe("shortage of a register with a pair dimension", () => {
  const PAIR_DIMENSION = {
    [TASK_HOURS_FILE]: {
      ...RESOURCE_COLUMN[TASK_HOURS_FILE],
      dimensions: [
        refAttribute(6531, "region", "region_id", {
          kind: "Catalog",
          name: "Region",
        }),
        {
          id: uuid(9815),
          name: "grade",
          physicalName: "grade",
          type: "Numeric",
          precision: 12,
          scale: 2,
        },
        {
          id: uuid(6533),
          name: "place",
          physicalName: "place",
          type: "Ref",
          allowedTypes: [
            { kind: "Catalog", name: "Region" },
            { kind: "Document", name: "Task" },
          ],
        },
      ],
    },
  }
  const PLACE = "44444444-4444-4444-8444-444444444444"
  const pairShortage = {
    ...shortage,
    key: { ...shortage.key, place: { type: "Document.Task", id: PLACE } },
  }

  let pairModel: CompiledModel
  let pairCatalog: RuntimeCatalog
  beforeAll(async () => {
    const { model: compiled, diagnostics } = await compileRights(
      policyDomain(
        writeRoles(),
        commandCoreLayer(),
        postingK3Layer(),
        PAIR_DIMENSION
      )
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    pairModel = compiled!
    pairCatalog = buildRuntimeCatalog(pairModel)
  }, COMPILE_TIMEOUT)

  it("accepts the full logical key, puts both pair columns on the wire, and the client index maps them back", async () => {
    const response = await post(pairCatalog, pairShortage)
    if (response.ok) throw new Error(JSON.stringify(response.value))
    expect(response.error).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "not-enough-hours",
      operation: "post",
      object: TASK_REPORT,
      problems: [{ code: "not-enough-hours" }],
      shortage: {
        register: TASK_HOURS,
        resource: "hours_spent",
        key: {
          org_id: ORG,
          region_id: REGION,
          grade: "1.5",
          place_type: "task",
          place_id: PLACE,
        },
      },
    })
    const client = buildClientCatalog(pairCatalog, pairModel)
    expect(
      errorFromWire(
        catalogIndex(client.objects, client.registers),
        response.error
      )
    ).toEqual({
      code: "command.rejected",
      reason: "not-enough-hours",
      operation: "post",
      object: { kind: "Document", name: "TaskReport" },
      problems: [{ code: "not-enough-hours" }],
      fate: "not_applied",
      shortage: pairShortage,
    })
  })
})
