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
  mapping as plain,
  planned,
  promoted,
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
      const { id, name, inactive } = mapping.columns
      const r = await call(
        "promote",
        promoteInput.parse({
          ...mapping,
          columns: { id, name, inactive, sort: { to: "retire" } },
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

  // Колонка прийнятої таблиці — `NOT NULL`: очистити групу SQL там не можна, а
  // крок даних пише раніше за кроки двигуна. Вихід із відмови йде до кінця.
  it("refuses a value of a folder in a NOT NULL column, and the data step it names works", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const table = adopted()
      const coded = {
        ...table,
        columns: [
          ...table.columns,
          {
            id: uuid(9641),
            name: "code",
            physicalName: "code",
            type: "Text",
            notNull: true,
          },
        ],
      }
      const withFill = async (fill: unknown[]) => {
        const dir = await projectWith({ member: coded })
        const planning = async () => {
          const r = await call(
            "promote",
            promoteInput.parse({
              ...mapping,
              columns: {
                ...mapping.columns,
                code: { to: "attribute", element: { name: "code" } },
              },
              fill: [...mapping.fill, ...fill],
            }),
            options(dir, url)
          )
          expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
        }
        return { dir, planning }
      }
      const before = await withFill([])
      const first = await apply(before.dir, url, await planned(before.dir, url))
      expect(errors(first), JSON.stringify(first.diagnostics)).toEqual([])
      await query(
        url,
        `insert into app.members (id, name, is_group, code) values
           ('${GROUP}', 'group', true, 'g'), ('${ITEM}', 'item', false, 'i')`
      )
      await before.planning()
      const refused = await call("plan", {}, options(before.dir, url))
      const [refusal, ...rest] = refused.diagnostics.filter(
        (d) => d.severity === "error"
      )
      expect(rest).toEqual([])
      expect(refusal).toMatchObject({
        code: "plan.folder-values",
        params: {
          detail: "promotionNotNull",
          expression: "CASE WHEN is_group THEN NULL ELSE code END",
        },
      })

      const after = await withFill([
        {
          target: { to: "attribute", name: "code" },
          expression: String(refusal!.params!.expression),
        },
      ])
      await after.planning()
      const data = await planned(after.dir, url)
      await withCopy(templateOf(url), async (copy) => {
        const rehearsed = await apply(after.dir, copy, data, { rehearse: true })
        expect(
          errors(rehearsed),
          JSON.stringify(rehearsed.diagnostics)
        ).toEqual([])
      })
      const applied = await apply(after.dir, url, data)
      expect(errors(applied), JSON.stringify(applied.diagnostics)).toEqual([])
      expect(
        await query(
          url,
          "select id, is_folder, code from app.member order by id"
        )
      ).toEqual([
        { id: GROUP, is_folder: true, code: null },
        { id: ITEM, is_folder: false, code: "i" },
      ])
    })
  })
})

describe("a data step writes NULL to an adopted NOT NULL column", () => {
  // Правило загальне: колонку звільняє намір, бо крок даних пише раніше за
  // двигун. Дозвіл на послаблення від цього не зникає.
  it("writes it when the attribute is optional, and asks for the permission", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const table = member()
      const { dir, data } = await promoted(url, {
        member: {
          ...table,
          columns: [
            ...table.columns,
            {
              id: uuid(9651),
              name: "code",
              physicalName: "code",
              type: "Text",
              notNull: true,
            },
          ],
        },
        seed: `insert into app.members (id, name, code) values
                 ('${GROUP}', 'none', '-'), ('${ITEM}', 'some', 'i')`,
        mapping: promoteInput.parse({
          ...plain(),
          columns: {
            ...plain().columns,
            code: {
              to: "attribute",
              element: { name: "code", required: false },
            },
          },
          fill: [
            ...plain().fill,
            {
              target: { to: "attribute", name: "code" },
              expression: "nullif(code, '-')",
            },
          ],
        }),
      })
      // Поруч є й послаблення прийнятої політики: судиться лише ця колонка
      const relaxing = data.steps.filter((s) =>
        /"?code"? DROP NOT NULL/.test(s.sql)
      )
      expect(
        relaxing.map((s) => [s.origin, s.class]),
        JSON.stringify(
          data.steps
            .filter((s) => s.class === "relaxation")
            .map((s) => [s.id, s.sql])
        )
      ).toEqual([["intent", "relaxation"]])
      expect(data.requiredPermissions).toContain(relaxing[0]!.id)
      await withCopy(templateOf(url), async (copy) => {
        const rehearsed = await apply(dir, copy, data, { rehearse: true })
        expect(
          errors(rehearsed),
          JSON.stringify(rehearsed.diagnostics)
        ).toEqual([])
      })
      const refused = await apply(dir, url, {
        ...data,
        requiredPermissions: data.requiredPermissions.filter(
          (id) => id !== relaxing[0]!.id
        ),
      })
      expect(errors(refused)).toEqual(["apply.permission-required"])
      const applied = await apply(dir, url, data)
      expect(errors(applied), JSON.stringify(applied.diagnostics)).toEqual([])
      expect(
        await query(url, "select id, code from app.member order by id")
      ).toEqual([
        { id: GROUP, code: null },
        { id: ITEM, code: "i" },
      ])
    })
  })
})
