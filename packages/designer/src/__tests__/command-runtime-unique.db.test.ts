import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { fromPgPool } from "simetra/server"
import { runtimeValuesLayer } from "../../../simetra/test/support"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import {
  type Env,
  gaugeCreate,
  heldEnv,
  refusal,
  runtimeOver,
} from "./command-runtime.support"

/**
 * Дубль `unique: "ignoreCase"` на справжньому Postgres: індекс-вираз
 * `lower(колонка)` не має колонки в каталозі PG, тож мапінг мав би лишити
 * `command.internal`; каталог рантайму бере колонку з виразу, і відмова —
 * `command.constraint` з реквізитом. Скоуп `org` веде ключ індексу.
 */

const values = runtimeValuesLayer()
const GAUGE_FILE = Object.keys(values).find((f) => f.includes("/Gauge/"))!
const gauge = values[GAUGE_FILE] as { attributes: unknown[] }
const layer = {
  ...values,
  [GAUGE_FILE]: {
    ...gauge,
    attributes: [
      ...gauge.attributes,
      {
        id: uuid(7570),
        name: "tag",
        physicalName: "tag",
        type: "String",
        length: 40,
        unique: "ignoreCase",
      },
    ],
  },
}

describe("unique ignoreCase refusal", () => {
  const target = heldEnv(false, layer)
  let env: Env
  beforeAll(async () => {
    env = await target.open()
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  it("a duplicate differing only in case is command.constraint unique on the scope and the attribute", async () => {
    const rt = await runtimeOver(env, fromPgPool(env.direct))
    await rt.run(
      env.me.session,
      gaugeCreate(env, randomUUID(), { tag: "Alpha" })
    )
    const error = await refusal(
      rt.run(env.me.session, gaugeCreate(env, randomUUID(), { tag: "ALPHA" }))
    )
    expect(error).toEqual({
      code: "command.constraint",
      kind: "unique",
      object: { kind: "Catalog", name: "Gauge" },
      attributes: ["org", "tag"],
    })
  })
})
