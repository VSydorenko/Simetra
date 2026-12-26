import {
  canonicalize,
  canonicalSnapshot,
  compile,
  sha256Hex,
  type CompiledModel,
} from "simetra/compiler"
import { isObjectOrigin } from "simetra/model"
import {
  attribute,
  catalog,
  metaFiles,
  project,
  uuid,
} from "../../../simetra/test/support"
import { query } from "./support/db"

export type Hierarchy = "None" | "ItemsOnly" | "FoldersAndItems"

const ITEM_ID = uuid(9801)

/** Реквізит `Item` зі сталим id: дві версії моделі — той самий елемент. */
export const own = (
  n: number,
  name: string,
  extra: Record<string, unknown>
): Record<string, unknown> =>
  attribute(name, { id: uuid(9810 + n), type: "Integer", ...extra })

/** Довідник `Item` з табличною частиною `lines`. */
export async function itemModel(
  attributes: Record<string, unknown>[],
  hierarchyType: Hierarchy = "FoldersAndItems"
): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({
      "project.meta.json": project({ defaultSchema: "app" }),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        id: ITEM_ID,
        numbering: { autonumber: false },
        hierarchyType,
        attributes,
        tabularSections: [
          {
            id: uuid(9802),
            name: "lines",
            physicalName: "item_lines",
            attributes: [attribute("qty", { id: uuid(9803), type: "Integer" })],
          },
        ],
      }),
    })
  )
  const errors = result.diagnostics.filter((d) => d.severity === "error")
  if (result.model === undefined || errors.length > 0)
    throw new Error(errors.map((d) => `${d.code} ${d.message}`).join("; "))
  return result.model
}

/**
 * Та сама модель, як її складала попередня версія платформи: обов'язковий
 * реквізит — `NOT NULL` (рядок — ще й `CHECK` непорожнього), а групу не тримає
 * ніщо. Похідна від тієї самої моделі, а не друга компіляція, тож id рівні.
 */
export async function beforeFolders(
  model: CompiledModel
): Promise<CompiledModel> {
  const tables = model.physical.tables.map((table) => {
    const contract = model.folders.find(
      (f) =>
        f.table.schema === table.schema &&
        f.table.name === table.name &&
        isObjectOrigin(table.origin)
    )
    if (contract === undefined) return table
    const held = new Set(
      contract.attributes.flatMap((a) => [a.check, a.requiredCheck])
    )
    const required = contract.attributes.filter(
      (a) => a.requiredCheck !== undefined
    )
    const columns = new Set(required.flatMap((a) => a.columns))
    return {
      ...table,
      columns: table.columns.map((c) =>
        columns.has(c.name) ? { ...c, notNull: true } : c
      ),
      checks: [
        ...table.checks.filter((c) => !held.has(c.name)),
        ...required
          .filter((a) =>
            table.checks
              .find((c) => c.name === a.requiredCheck)!
              .expression.includes("!~")
          )
          .map((a) => ({
            name: `${table.name}_${a.columns[0]}_nonempty`,
            expression: `${a.columns[0]} !~ '^\\s*$'`,
          })),
      ].sort((a, b) => (a.name < b.name ? -1 : 1)),
    }
  })
  const old: CompiledModel = {
    ...model,
    physical: { ...model.physical, tables },
    folders: [],
  }
  return {
    ...old,
    hash: await sha256Hex(canonicalize(canonicalSnapshot(old))),
  }
}

/** Рядок `app.item`; `values` — SQL значень власних колонок. */
export async function addRow(
  url: string,
  id: string,
  isFolder: boolean,
  values: Record<string, string> = {},
  parent?: string
): Promise<string> {
  const names = Object.keys(values)
  await query(
    url,
    `insert into app.item (${["id", "is_folder", "parent_id", ...names].join(", ")})
     values (${[
       `'${id}'`,
       String(isFolder),
       parent === undefined ? "null" : `'${parent}'`,
       ...Object.values(values),
     ].join(", ")})`
  )
  return id
}
