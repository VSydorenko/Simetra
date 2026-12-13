import { beforeAll, describe, expect, it, vi } from "vitest"
import { buildClientCatalog, buildRuntimeCatalog } from "simetra/compiler"
import {
  catalogIndex,
  errorFromWire,
  type DataResponse,
  type RuntimeCatalog,
} from "simetra/model"
import {
  TASK_HOURS_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "../../compiler/__tests__/fixtures/rights"
import { postingK3Layer } from "../../compiler/__tests__/fixtures/posting-k3"
import { createDataHandler } from "../data-handler"
import type { RequestOrigin } from "../origin"
import { session, setup } from "./harness"

/**
 * І-7 (Р-К5b-12): `shortage` відмови проведення доходить до клієнта через
 * обробник даних — регістр UUID, ресурс і ключі фізичними колонками, значення
 * у формі передачі; клієнтський індекс повертає логічну форму. Рівень unit
 * (розвилка Q2 у m6-architect): мапінг — робота T0 у процесі, а відмова хука
 * відкочується до запису, тож вердикту Postgres тут немає. Каталог — з
 * компілятора (шар К3), не рукописний: оракул — літерали фізичних імен.
 */

// Ресурс у колонці з іншим ім'ям: інакше логічне ім'я на дроті не відрізнити
// від фізичного (у шарі К3 `hours` лежить у `hours`).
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
// Хук будує каталог однією компіляцією домену політик із шаром К3.
const COMPILE_TIMEOUT = 60_000

let catalog: RuntimeCatalog
beforeAll(async () => {
  const { model, diagnostics } = await compileRights(
    policyDomain(
      writeRoles(),
      commandCoreLayer(),
      postingK3Layer(),
      RESOURCE_COLUMN
    )
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  catalog = buildRuntimeCatalog(model!)
}, COMPILE_TIMEOUT)

const shortage = {
  register: { kind: "AccumulationRegister" as const, name: "TaskHours" },
  resource: "hours",
  key: { org: ORG, region: REGION, grade: "1.5" },
}

async function post(): Promise<DataResponse> {
  const { runtime } = await setup(
    // Ядро проведення відповідає рядком документа: ключ, версія, скоуп.
    (text) =>
      text.endsWith("AS r")
        ? { rows: [{ r: JSON.stringify({ id: ID, version: 2, org_id: ORG }) }] }
        : undefined,
    {
      catalog,
      objectModules: {
        "Document.TaskReport": {
          posting: ({ ctx }) => ctx.reject("not-enough-hours", { shortage }),
        },
      },
    }
  )
  const report = catalog.objects.find((o) => o.id === TASK_REPORT)!
  const handler = createDataHandler(runtime, { log: vi.fn() })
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
    HTTP
  )
}

describe("shortage through the data handler (І-7)", () => {
  it("puts the register UUID and physical columns on the wire; the client index maps them back", async () => {
    const response = await post()
    if (response.ok) throw new Error(JSON.stringify(response.value))
    expect(response.error).toEqual({
      code: "command.rejected",
      reason: "not-enough-hours",
      shortage: {
        register: TASK_HOURS,
        resource: "hours_spent",
        key: { org_id: ORG, region_id: REGION, grade: "1.5" },
      },
    })
    const client = buildClientCatalog(catalog)
    expect(
      errorFromWire(
        catalogIndex(client.objects, client.registers),
        response.error
      )
    ).toEqual({
      code: "command.rejected",
      reason: "not-enough-hours",
      shortage,
    })
  })
})
