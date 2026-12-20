import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { fromPgPool } from "simetra/server"
import { runtimeValuesLayer } from "../../../simetra/test/support"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { mapDatabaseError, refOf } from "../../../simetra/src/server/errors"
import { normalizeError } from "../../../simetra/src/server/port"
import {
  type Env,
  gaugeCreate,
  heldEnv,
  refusal,
  runtimeOver,
} from "./command-runtime.support"

/**
 * Дубль `unique: "ignoreCase"` на справжньому Postgres: індекс-вираз
 * `lower(колонка)` не має колонки в каталозі PG, тож мапінг лишав
 * `command.internal`; каталог рантайму бере колонку з виразу, і відмова —
 * `command.constraint` з реквізитом. Скопований `Gauge` (ключ індексу веде
 * носій скоупу `org`) і нескопований `Label` (ключ — лише вираз).
 */

const values = runtimeValuesLayer()
const GAUGE_FILE = Object.keys(values).find((f) => f.includes("/Gauge/"))!
const LABEL_FILE = "catalogs/Label/Label.meta.json"
const gauge = values[GAUGE_FILE] as { attributes: unknown[] }
const tag = (id: number) => ({
  id: uuid(id),
  name: "tag",
  physicalName: "tag",
  type: "String",
  length: 40,
  unique: "ignoreCase",
})
const layer = {
  ...values,
  [GAUGE_FILE]: { ...gauge, attributes: [...gauge.attributes, tag(7570)] },
  // Довідник без скоупу: єдиний ключ індексу — `lower(tag)`
  [LABEL_FILE]: {
    id: uuid(7572),
    kind: "Catalog",
    name: "Label",
    physicalName: "label",
    kindLabel: "label",
    scope: "none",
    attributes: [tag(7573)],
  },
}

describe("unique ignoreCase refusal", () => {
  const target = heldEnv(false, layer)
  let env: Env
  beforeAll(async () => {
    env = await target.open()
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  it("scoped: a duplicate differing only in case is command.constraint unique on the scope and the attribute", async () => {
    const rt = await runtimeOver(env, fromPgPool(env.direct))
    await rt.run(
      env.me.session,
      gaugeCreate(env, randomUUID(), { tag: "Alpha" })
    )
    const error = await refusal(
      rt.run(env.me.session, gaugeCreate(env, randomUUID(), { tag: "ALPHA" }))
    )
    expect(error).toEqual({
      fate: "not_applied",
      code: "command.constraint",
      kind: "unique",
      object: { kind: "Catalog", name: "Gauge" },
      attributes: ["org", "tag"],
    })
  })

  it("unscoped: the expression key alone maps to command.constraint unique on the attribute", async () => {
    const label = env.catalog.objects.find((o) => o.name === "Label")!
    const insert = (value: string) =>
      env.owner.query(`INSERT INTO public.label (id, tag) VALUES ($1, $2)`, [
        randomUUID(),
        value,
      ])
    await insert("Alpha")
    const thrown = await insert("ALPHA").then(
      () => undefined,
      (error: unknown) => error
    )
    expect(thrown).toBeDefined()
    expect(
      mapDatabaseError(normalizeError(thrown), env.catalog, {
        kind: "write",
        object: label,
        operation: "create",
      })
    ).toEqual({
      code: "command.constraint",
      kind: "unique",
      object: refOf(label),
      attributes: ["tag"],
    })
  })
})
