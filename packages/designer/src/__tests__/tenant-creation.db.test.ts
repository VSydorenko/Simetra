import { beforeAll, describe, expect, it } from "vitest"
import { TENANT_OWNER_ID } from "../../../simetra/test/support"
import { dataResource } from "../io/data"
import { dataCommandTool, type DataCommandData } from "../tools/data-tools"
import { invoke } from "../tools/invoke"
import { markDevelopmentDatabase } from "./support/db"

import {
  assignmentsOf,
  createOrganization,
  DIRECT_PORT,
  fullAccessScopes,
  numberedRootCases,
  parallelCases,
  throughCases,
  user,
  heldTargets,
} from "./tenant-creation.support"

/**
 * Створення тенанта через `runtime.run`
 * (`docs/architecture/rights-administration.md` «Творець кореня») над тінню
 * рушія: транзакція `runCommand` закомічується по-справжньому, тож знімок,
 * маркер кореня й ⊆ судяться на справжньому `COMMIT`, а пулер у режимі
 * транзакцій міняє серверне з'єднання між командами — порт-фейк T3 і транзакція
 * опису simetra DB цього не дають. Дві моделі: А — самообслуговування з
 * обов'язковим реквізитом учасника й модель оператора на `Branch`; Б —
 * `Organization` створює лише `GlobalFounder`, `TenantOwner` без `fullAccess`
 * (хук членства призначає роль у межах прав творця). Кейси — прямим портом;
 * спільна підготовка — `tenant-creation.support.ts`.
 */

describe("tenant creation through runtime.run", () => {
  const target = heldTargets(true)

  describe.each([DIRECT_PORT])("through %s", (_, port) => {
    throughCases(target, port)
  })

  // MCP-кейс (`docs/architecture/designer.md` «Правила безпеки»): `create`
  // кореня з творцем пише членство й призначення, тож `data-command` вимагає
  // обох прапорців запису
  describe("through the MCP data-command tool", () => {
    beforeAll(() => markDevelopmentDatabase(target.a().url))

    const viaMcp = (creator: string, allowRightsWrite: boolean) =>
      invoke(
        dataCommandTool,
        { operations: [createOrganization({ title: "via mcp" })] },
        {
          dir: target.a().dir,
          readOnly: false,
          allowDatabaseWrite: false,
          allowDataWrite: true,
          allowRightsWrite,
          dryRun: false,
          confirmed: false,
          channel: "mcp",
          data: dataResource(
            { APP_DATA: target.a().login },
            { urlEnv: "APP_DATA", as: creator }
          ),
          dataEnv: "APP_DATA",
        }
      )

    const counts = async () =>
      (
        await target
          .a()
          .owner.query<{ orgs: number; members: number }>(
            "SELECT (SELECT count(*) FROM public.organization)::int AS orgs, (SELECT count(*) FROM public.org_member)::int AS members"
          )
      ).rows[0]!

    it("creates a tenant with creatorMember under both write flags; without --allow-rights-write nothing is written", async () => {
      const creator = await user(target.a())
      const before = await counts()
      const refused = await viaMcp(creator, false)
      expect(refused.refusal?.reason).toBe("rights-write-disabled")
      expect(await counts()).toEqual(before)

      const r = await viaMcp(creator, true)
      expect(r.ok, JSON.stringify(r)).toBe(true)
      const { changes } = (
        r.data as Extract<DataCommandData, { result: unknown }>
      ).result
      expect(changes).toHaveLength(1)
      const id = changes[0]!.id
      expect(await fullAccessScopes(target.a(), creator)).toEqual([id])
      expect(await assignmentsOf(target.a(), id)).toEqual([
        {
          id: expect.any(String),
          user: creator,
          archetype: TENANT_OWNER_ID,
          reason: "root-creator",
          actor: creator,
        },
      ])
    })
  })

  // Чутливий до часу й чужих сесій сценарій — окремо й послідовно
  describe.each([DIRECT_PORT])(
    "parallel tenant creation through %s",
    (_, port) => {
      parallelCases(target, port)
    }
  )

  // Автонумерований корінь: паралельність обмежена лічильником
  // (`docs/architecture/numbering.md` «Порядок замків»)
  describe.each([DIRECT_PORT])("numbered root through %s", (_, port) => {
    numberedRootCases(target, port)
  })
})
