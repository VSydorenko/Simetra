import { describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  VARIANTS,
  VARIANTS_FILE,
  VARIANTS_TABLE,
  personalVariants,
} from "../../../simetra/src/compiler/__tests__/fixtures/personal-variants"
import {
  EVERYONE_ID,
  ROLE_FILE,
  TASK_FILE,
  grant,
  refAttribute,
  role,
  singleTenantRights,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { attribute, uuid } from "../../../simetra/test/support"
import { planOn, withModelTarget } from "./support/db"

/**
 * Довідник ролі `personalVariants` після apply не дає дрейфу (#1405): умову
 * політики `act`, `CHECK` тіла й тригер рушій порівнює у формі, яку друкує
 * каталог Postgres. Причина рівня DB: цю форму знає лише жива ціль.
 */

async function model(...attributes: unknown[]): Promise<CompiledModel> {
  const project = { kind: "Catalog", name: "Project" }
  const result = await compile(
    singleTenantRights({
      [VARIANTS_FILE]: personalVariants(),
      [ROLE_FILE("Everyone")]: role(EVERYONE_ID, "Everyone", "everyUser", {
        grants: [
          grant(
            [VARIANTS],
            ["read", "create", "update", "markDeletion"],
            "own"
          ),
        ],
      }),
      [TASK_FILE]: {
        attributes: [
          refAttribute(6012, "project", "project_id", project),
          ...attributes,
        ],
      },
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

describe("personal variants on apply", () => {
  it("a later plan does not touch the applied object", async () => {
    const applied = await model()
    await withModelTarget(applied, async (url) => {
      expect((await planOn(url, applied)).status).toBe("unchanged")
      // Та сама модель — ярлик хешу, без порівняння. Рушій порівнює каталоги
      // лише для іншої моделі, тож змінено інший об'єкт.
      const outcome = await planOn(
        url,
        await model(
          attribute("note", { id: uuid(9990), type: "String", length: 20 })
        )
      )
      if (outcome.status !== "planned") throw new Error(outcome.status)
      const steps = outcome.artifact.steps.map((step) => JSON.stringify(step))
      expect(steps.some((step) => step.includes('"note"'))).toBe(true)
      expect(steps.filter((step) => step.includes(VARIANTS_TABLE))).toEqual([])
    })
  }, 300_000)
})
