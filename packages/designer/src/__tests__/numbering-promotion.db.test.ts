import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promoteInput } from "simetra/compiler"
import { describe, expect, it } from "vitest"
import {
  attribute,
  catalog,
  numerator,
  uuid,
} from "../../../simetra/test/support"
import type { ApplyData } from "../tools/apply-tools"
import { insertUnnumbered } from "./numbering.support"
import { inTarget, query, withCopy } from "./support/db"
import {
  EMPTY,
  MEMBER_ID,
  apply,
  call,
  errors,
  member,
  options,
  planned,
  projectWith,
  promoted,
  scope,
  templateOf,
  usePromotionCleanup,
} from "./promotion-commit.support"

/**
 * Кроки нумерації в плані з промоцією (`docs/architecture/numbering.md` «План
 * застосування»): прийнята таблиця з рядками з ручними кодами стає довідником з
 * нумерацією. Реєстр і лічильник мусять бути наповнені тим самим планом, а
 * заповнення `NULL` перед засівом номерів не дає.
 */

usePromotionCleanup()

const withCode = () => {
  const table = member()
  return {
    ...table,
    columns: [
      ...table.columns,
      {
        id: "00000000-0000-4000-8000-000000009505",
        name: "code",
        physicalName: "code",
        type: "Text",
      },
    ],
  }
}

/** Рядки з ручними кодами (найбільше число — 7) і один без коду. */
const SEED = `
  insert into app.members (id, name, inactive, code) values
    (gen_random_uuid(), 'a', false, '000000003'),
    (gen_random_uuid(), 'b', false, '000000007'),
    (gen_random_uuid(), 'c', false, '000000005'),
    (gen_random_uuid(), 'd', false, null);`

const mapping = (inactive: unknown, fill: boolean) =>
  promoteInput.parse({
    target: { name: "Member" },
    // Типовий неявний нумератор довідника: рядок 9, `unique`, `autonumber`
    into: { kind: "Catalog", name: "Member", data: {} },
    columns: {
      id: { to: "standard", name: "ref" },
      name: { to: "standard", name: "description" },
      code: { to: "standard", name: "code" },
      inactive,
    },
    ...(fill
      ? {
          fill: [
            {
              target: { to: "standard", name: "deletionMark" },
              expression: "coalesce(inactive, false)",
            },
          ],
        }
      : {}),
  })

describe("numbering steps in a promotion plan", () => {
  it("fills the registry and seeds the counter of the promoted table; a duplicate is refused and the autonumber follows the maximum", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const { dir, data } = await promoted(url, {
        member: withCode(),
        seed: SEED,
        mapping: mapping({ to: "retire" }, true),
      })
      expect(data.promotion).not.toBeNull()
      expect(data.steps.map((s) => s.origin)).toContain("numbering")

      await withCopy(templateOf(url), async (copy) => {
        const r = await apply(dir, copy, data, { rehearse: true })
        expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      })
      const r = await apply(dir, url, data)
      expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      expect((r.data as ApplyData).status).toBe("committed")

      // (a) реєстр: три непорожні коди; (b) лічильник — найбільше число
      expect(
        await query(
          url,
          "select number from simetra.numbers where object = $1 order by number",
          [MEMBER_ID]
        )
      ).toEqual([
        { number: "000000003" },
        { number: "000000005" },
        { number: "000000007" },
      ])
      expect(
        await query(
          url,
          "select prefix, last_value::text as last from simetra.number_counters where numerator = $1",
          [MEMBER_ID]
        )
      ).toEqual([{ prefix: "", last: "7" }])
      // (c) дубль відхиляє реєстр, автонумерація йде після максимуму
      await expect(
        query(
          url,
          "insert into app.member (id, code) values (gen_random_uuid(), '000000005')"
        )
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "member_number_unique",
      })
      expect(
        (
          await query<{ code: string }>(
            url,
            "insert into app.member (id) values (gen_random_uuid()) returning code"
          )
        )[0]!.code
      ).toBe("000000008")
    })
  })

  // Крок заповнення двигуна на незмінній таблиці спільного нумератора, який
  // промоція поповнює новим членом: лічильник ще не засіяно, але заповнення
  // номера не дає (спека промоції §7.2)
  it("a promotion plan that fills an unchanged member of the numerator the promoted table joins leaves its empty number empty", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const codes = uuid(9701)
      const files = {
        "numerators/Codes/Codes.meta.json": numerator("Codes", {
          id: codes,
          numberType: "String",
          numberLength: 9,
          numberPeriodicity: "None",
        }),
      }
      const peer = (extra: Record<string, unknown> = {}) =>
        JSON.stringify(
          catalog("Peer", {
            id: uuid(9702),
            numerator: { kind: "Numerator", name: "Codes" },
            attributes: [
              attribute("note", {
                id: uuid(9703),
                type: "String",
                length: 20,
                ...extra,
              }),
            ],
          })
        )
      const dir = await projectWith({
        member: withCode(),
        files: {
          ...Object.fromEntries(
            Object.entries(files).map(([k, v]) => [k, JSON.stringify(v)])
          ),
          "catalogs/Peer/Peer.meta.json": peer(),
        },
      })
      const first = await planned(dir, url)
      const committed = await apply(dir, url, first)
      expect(errors(committed), JSON.stringify(committed.diagnostics)).toEqual(
        []
      )
      await query(url, SEED)
      await query(
        url,
        "insert into app.peer (id, description) values (gen_random_uuid(), 'p')"
      )
      await insertUnnumbered(url, "app.peer", randomUUID())
      const m = await call(
        "promote",
        promoteInput.parse({
          ...mapping({ to: "retire" }, true),
          into: {
            kind: "Catalog",
            name: "Member",
            data: { numerator: { kind: "Numerator", name: "Codes" } },
          },
        }),
        options(dir, url)
      )
      expect(errors(m), JSON.stringify(m.diagnostics)).toEqual([])
      // Нова вимога до наявної колонки `Peer.note` з рядками `NULL`
      await writeFile(
        join(dir, "catalogs/Peer/Peer.meta.json"),
        peer({ required: true, defaultValue: "n/a" })
      )
      const data = await planned(dir, url)
      expect(data.promotion).not.toBeNull()
      expect(data.steps.map((s) => s.origin)).toEqual(
        expect.arrayContaining(["backfill", "numbering"])
      )
      await withCopy(templateOf(url), async (copy) => {
        const rehearsed = await apply(dir, copy, data, { rehearse: true })
        expect(
          errors(rehearsed),
          JSON.stringify(rehearsed.diagnostics)
        ).toEqual([])
      })
      const r = await apply(dir, url, data)
      expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      expect((r.data as ApplyData).status).toBe("committed")
      expect(
        await query(
          url,
          "select description, code, note from app.peer order by description"
        )
      ).toEqual([
        { description: "p", code: "000000001", note: "n/a" },
        { description: "unnumbered", code: null, note: "n/a" },
      ])
      expect(
        await query(url, "select code from app.member order by code")
      ).toEqual([
        { code: "000000003" },
        { code: "000000005" },
        { code: "000000007" },
        { code: null },
      ])
      expect(
        await query(
          url,
          "insert into app.peer (id, note) values (gen_random_uuid(), 'x') returning code"
        )
      ).toEqual([{ code: "000000008" }])
    })
  })
})
