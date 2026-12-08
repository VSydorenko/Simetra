import { mkdir, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { isObjectTable } from "simetra/model"
import { testDatabaseUrl } from "../../../simetra/test/support"
import { createApplyDatabase } from "../schema-engine"
import {
  ENV,
  call,
  errors,
  freshProject,
  introspected,
  options,
  useDatabaseToolsCleanup,
} from "./database-tools.support"
import {
  rightsStorageFolder,
  usersOnlyFolder,
} from "./support/adoption-fixtures"
import { withModelTarget } from "./support/db"

/**
 * Напарник кейса `diff` з окремим сервером тіні
 * (`database-tools.supabase.db.test.ts`): профіль `postgres` будує тінь із
 * шаблону бази цілі, тож `--shadow-url-env` відмовляється, а ціль лишається
 * недоторканою.
 */

useDatabaseToolsCleanup()

describe("sessions", () => {
  it("a shadow on another server is refused with the postgres profile", async () => {
    await introspected(async (dir, env) => {
      const r = await call(
        "diff",
        {},
        options(dir, { ...env, SHADOW_URL: testDatabaseUrl() }, "SHADOW_URL")
      )
      expect(errors(r)).toEqual([])
      expect(r.data).toBeUndefined()
      expect(r.refusal?.message).toContain(
        "A separate shadow server is not supported with the postgres profile"
      )
    })
  })
})

/**
 * Межа `introspect` читає стан застосування цілі (спека П2 §9, И-ДП-3).
 * DB-рівень: ознака бази Simetra — рядок marker, який пише лише справжнє
 * застосування, і читає його інструмент своїм підключенням.
 */
describe("introspect reads the apply state of the target", () => {
  /** Види, які прийом генерує сам; решта — види marker. */
  const GENERATED = new Set(["CustomTable", "PgEnum"])

  /** Неописане без теки — усі таблиці й об'єкти видів моделі джерела. */
  function managedOf(model: CompiledModel) {
    const kinds = new Map(
      model.objects.filter((o) => !GENERATED.has(o.kind)).map((o) => [o.id, o])
    )
    const listed = (list: string[]) =>
      list.length === 0 ? "none" : list.sort().join(", ")
    return {
      tables: listed(
        model.physical.tables
          .filter(isObjectTable)
          .filter((t) => kinds.has(t.origin.objectId))
          .map((t) => `${t.schema}.${t.name}`)
      ),
      objects: listed([...kinds.values()].map((o) => `${o.kind} ${o.name}`)),
    }
  }

  const deployed = async (files: Map<string, string>) => {
    const compiled = await compile(files)
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual(
      []
    )
    return compiled.model!
  }

  /** Вхід прийому з нуля: схеми застосунку моделі, без `simetra`. */
  const scratchInput = (model: CompiledModel) => ({
    schemas: [...new Set(model.physical.tables.map((t) => t.schema))]
      .filter((s) => s !== "simetra")
      .sort(),
    project: {
      name: model.project.name,
      attributeCase: model.project.naming.attributeCase,
      database: { provider: model.project.database.provider },
    },
  })

  const absent = (dir: string) =>
    stat(dir).then(
      () => false,
      () => true
    )

  const projection = (r: Awaited<ReturnType<typeof call>>) =>
    errors(r).map((d) => ({ code: d.code, params: d.params }))

  /** Запис у стан цілі — підготовка кейсу, як `apply-state.db.test.ts`. */
  const write = (url: string, sql: string): Promise<void> =>
    createApplyDatabase({ readOnly: false }).transaction(
      { url },
      "commit",
      async (tx) => {
        await tx.query(sql)
      }
    )

  it("a rights database without its folder is refused as Simetra-managed, and with the full folder is adopted", async () => {
    const files = rightsStorageFolder()
    const model = await deployed(files)
    await withModelTarget(model, async (url) => {
      const env = { [ENV]: url }
      const dir = await freshProject()
      const scratch = await call(
        "introspect",
        scratchInput(model),
        options(dir, env)
      )
      expect(projection(scratch)).toEqual([
        { code: "introspect.simetra-managed", params: managedOf(model) },
      ])
      expect(scratch.written).toBe(false)
      expect(scratch.changes).toEqual([])
      expect(await absent(dir)).toBe(true)

      // Та сама база з повною текою: усе описане, помилки бази Simetra немає
      for (const [path, text] of files) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), text)
      }
      const kept = await call("introspect", {}, options(dir, env))
      // Відмова без діагностик теж дала б порожні помилки: прийом мусить дійти до кінця
      expect(kept.refusal).toBeUndefined()
      expect(kept.data).toBeDefined()
      expect(projection(kept)).toEqual([])
    })
  })

  it("a Users-only database without its folder is refused as Simetra-managed, and a corrupt or malformed state is refused loudly", async () => {
    const model = await deployed(usersOnlyFolder())
    await withModelTarget(model, async (url) => {
      const env = { [ENV]: url }
      const input = scratchInput(model)
      const dir = await freshProject()
      // Інакше перший план знищив би тригери механіки на app.users, тригери
      // на таблиці ідентичності провайдера й шар «Користувачі» (проба #661)
      const scratch = await call("introspect", input, options(dir, env))
      expect(projection(scratch)).toEqual([
        {
          code: "introspect.simetra-managed",
          params: {
            // Таблиця ідентичностей шару «Користувачі» — теж таблиця виду
            tables: "app.users, simetra.identities",
            objects: "Catalog Users",
          },
        },
      ])
      expect(scratch.written).toBe(false)
      expect(await absent(dir)).toBe(true)

      // Знімок іншої форми — гучна відмова вузького читача, нічого не записано
      await write(url, "UPDATE simetra.marker SET snapshot = '{}'::jsonb")
      await expect(
        call("introspect", input, options(dir, env))
      ).rejects.toThrow("marker snapshot does not have the canonical form")
      expect(await absent(dir)).toBe(true)

      // Пошкоджений стан — помилка стану, без витягу й тіні
      await write(url, "UPDATE simetra.marker SET format = 99")
      const corrupt = await call("introspect", input, options(dir, env))
      expect(projection(corrupt)).toEqual([
        { code: "apply.state-format", params: { found: 99 } },
      ])
      expect(corrupt.written).toBe(false)
      expect(await absent(dir)).toBe(true)
    })
  })

  it("a foreign database without a marker is adopted as before", async () => {
    // `introspected` вимагає прийому без помилок і з записом
    await introspected(async () => {})
  })
})
