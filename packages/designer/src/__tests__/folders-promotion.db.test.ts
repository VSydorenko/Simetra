import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promoteInput } from "simetra/compiler"
import { describe, expect, it } from "vitest"
import { attribute, uuid } from "../../../simetra/test/support"
import { inTarget, query, withCopy } from "./support/db"
import {
  EMPTY,
  apply,
  call,
  errors,
  member,
  options,
  planned,
  projectWith,
  scope,
  templateOf,
  usePromotionCleanup,
} from "./promotion-commit.support"

/**
 * Прийнята таблиця з власною ознакою групи й батьком стає довідником з
 * групами. База потрібна, бо предмет — живі рядки під старими іменами й доказ
 * збереження поряд з очищенням нової колонки в груп.
 */

usePromotionCleanup()

const [GROUP, ITEM, CHILD] = [uuid(9601), uuid(9602), uuid(9603)]
const FILE = "catalogs/Member/Member.meta.json"

const adopted = () => {
  const table = member()
  const column = (
    n: number,
    name: string,
    physicalName: string,
    type: string
  ) => ({ id: uuid(n), name, physicalName, type })
  return {
    ...table,
    columns: [
      ...table.columns,
      { ...column(9611, "isGroup", "is_group", "Boolean"), notNull: true },
      column(9612, "parentRef", "parent_ref", "UUID"),
    ],
  }
}

const mapping = promoteInput.parse({
  target: { name: "Member" },
  into: {
    kind: "Catalog",
    name: "Member",
    data: { numbering: false, hierarchyType: "FoldersAndItems" },
  },
  columns: {
    id: { to: "standard", name: "ref" },
    name: { to: "standard", name: "description" },
    isGroup: { to: "standard", name: "isFolder" },
    parentRef: { to: "standard", name: "parent" },
    inactive: { to: "retire" },
  },
  fill: [
    {
      target: { to: "standard", name: "deletionMark" },
      expression: "coalesce(inactive, false)",
    },
  ],
})

describe("a promotion into a catalog with folders", () => {
  it("refuses an item as a parent under the old names, then gives the default of a new attribute to the items only", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await projectWith({ member: adopted() })
      const first = await apply(dir, url, await planned(dir, url))
      expect(errors(first), JSON.stringify(first.diagnostics)).toEqual([])
      await query(
        url,
        `insert into app.members (id, name, is_group, parent_ref) values
           ('${GROUP}', 'group', true, null),
           ('${ITEM}', 'item', false, '${GROUP}'),
           ('${CHILD}', 'child', false, '${ITEM}')`
      )
      const r = await call("promote", mapping, options(dir, url))
      expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      const file = JSON.parse(await readFile(join(dir, FILE), "utf8")) as {
        attributes?: unknown[]
      }
      file.attributes = [
        ...(file.attributes ?? []),
        attribute("rate", {
          id: uuid(9621),
          type: "Integer",
          required: true,
          defaultValue: 5,
        }),
      ]
      await writeFile(join(dir, FILE), JSON.stringify(file))

      const refused = await call("plan", {}, options(dir, url))
      expect(refused.written).toBe(false)
      expect(
        refused.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => ({ code: d.code, ...d.params }))
      ).toEqual([
        {
          code: "plan.folder-item-parent",
          table: "app.members",
          column: "parent_ref",
          rows: 1,
          keys: CHILD,
          folder: "is_group",
          show: expect.stringContaining("NOT o.is_group") as unknown,
        },
      ])

      await query(
        url,
        `update app.members set parent_ref = '${GROUP}' where id = '${CHILD}'`
      )
      const data = await planned(dir, url)
      await withCopy(templateOf(url), async (copy) => {
        const rehearsed = await apply(dir, copy, data, { rehearse: true })
        expect(
          errors(rehearsed),
          JSON.stringify(rehearsed.diagnostics)
        ).toEqual([])
      })
      const applied = await apply(dir, url, data)
      expect(errors(applied), JSON.stringify(applied.diagnostics)).toEqual([])
      expect(
        await query(
          url,
          "select id, is_folder, parent_id, rate from app.member order by id"
        )
      ).toEqual([
        { id: GROUP, is_folder: true, parent_id: null, rate: null },
        { id: ITEM, is_folder: false, parent_id: GROUP, rate: 5 },
        { id: CHILD, is_folder: false, parent_id: GROUP, rate: 5 },
      ])
    })
  })

  // Ознаки групи в прийнятій таблиці немає: її дає крок даних, тож порахувати
  // групи на плані нічим, а default нового реквізиту їм однаково не належить.
  it("computes isFolder and gives the default of a new attribute to the items only", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const table = member()
      const dir = await projectWith({
        member: {
          ...table,
          columns: [
            ...table.columns,
            {
              id: uuid(9631),
              name: "sort",
              physicalName: "sort",
              type: "Text",
            },
          ],
        },
      })
      const first = await apply(dir, url, await planned(dir, url))
      expect(errors(first), JSON.stringify(first.diagnostics)).toEqual([])
      await query(
        url,
        `insert into app.members (id, name, sort) values
           ('${GROUP}', 'group', 'g'), ('${ITEM}', 'item', 'i')`
      )
      const {
        isGroup: _group,
        parentRef: _parent,
        ...columns
      } = mapping.columns
      const r = await call(
        "promote",
        promoteInput.parse({
          ...mapping,
          columns: { ...columns, sort: { to: "retire" } },
          fill: [
            ...mapping.fill,
            {
              target: { to: "standard", name: "isFolder" },
              expression: "coalesce(sort = 'g', false)",
            },
          ],
        }),
        options(dir, url)
      )
      expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      const file = JSON.parse(await readFile(join(dir, FILE), "utf8")) as {
        attributes?: unknown[]
      }
      file.attributes = [
        ...(file.attributes ?? []),
        attribute("rate", {
          id: uuid(9621),
          type: "Integer",
          required: true,
          defaultValue: 5,
        }),
      ]
      await writeFile(join(dir, FILE), JSON.stringify(file))
      const data = await planned(dir, url)
      await withCopy(templateOf(url), async (copy) => {
        const rehearsed = await apply(dir, copy, data, { rehearse: true })
        expect(
          errors(rehearsed),
          JSON.stringify(rehearsed.diagnostics)
        ).toEqual([])
      })
      const applied = await apply(dir, url, data)
      expect(errors(applied), JSON.stringify(applied.diagnostics)).toEqual([])
      expect(
        await query(
          url,
          "select id, is_folder, rate from app.member order by id"
        )
      ).toEqual([
        { id: GROUP, is_folder: true, rate: null },
        { id: ITEM, is_folder: false, rate: 5 },
      ])
    })
  })
})
