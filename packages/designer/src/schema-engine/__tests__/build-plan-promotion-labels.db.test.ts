import { describe, expect, it } from "vitest"
import { buildRuntimeCatalog, canonicalSnapshot } from "simetra/compiler"
import { buildPlan, executePlan, rehearsalReport } from "simetra/schema"
import { COUNTERPARTY_FILE, uuid } from "../../../../simetra/test/support"
import {
  contactsMapping,
  contactsProject,
  dbs,
  EMPTY,
  engine,
  establish,
  inTarget,
  Json,
  plan,
  planned,
  promoted,
  rehearsalOf,
  stepMatching,
  useBuildPlanRoles,
  writer,
} from "./build-plan.support"

/**
 * Промоція прийнятої таблиці з `CHECK` переліку (#1568): порядок міток у базі
 * свій, платформа ставить їх за абеткою. Та сама множина міток дозволу не
 * просить, інша — просить.
 */

useBuildPlanRoles()

const ENUMERATION = "enumerations/PartyKind/PartyKind.meta.json"

interface Names {
  scalar: string
  array: string
}

/** Канонічні імена `CHECK` реквізитів `partyKind` і `partyTags`. */
const CANONICAL: Names = {
  scalar: "counterparty_party_kind_check",
  array: "counterparty_party_tags_check",
}
const ADOPTED: Names = {
  scalar: "counterparties_kind_check",
  array: "counterparties_tags_check",
}

/** Довідник з колонками `kind` і `tags`, мітки `CHECK` — у порядку `labels`. */
function labelled(
  names: Names,
  labels: readonly string[],
  tags: "platform" | "rowRule" = "platform"
) {
  const list = labels.map((l) => `'${l}'`).join(", ")
  const files = contactsProject()
  const party = JSON.parse(files.get(COUNTERPARTY_FILE)!) as Json
  ;(party.columns as Json[]).push(
    { id: uuid(7007), name: "kind", physicalName: "kind", type: "Text" },
    {
      id: uuid(7008),
      name: "tags",
      physicalName: "tags",
      type: "Text",
      array: true,
    }
  )
  party.checks = [
    { name: names.scalar, expression: `kind IN (${list})` },
    { name: names.array, expression: `tags <@ ARRAY[${list}]` },
  ]
  files.set(COUNTERPARTY_FILE, JSON.stringify(party))
  files.set(
    ENUMERATION,
    JSON.stringify({
      id: uuid(7301),
      kind: "Enumeration",
      name: "PartyKind",
      physicalName: "party_kind",
      values: [
        { id: uuid(7310), name: "Person", physicalName: "person" },
        { id: uuid(7311), name: "Company", physicalName: "company" },
      ],
    })
  )

  const mapping = contactsMapping()
  const ref = { kind: "Enumeration" as const, name: "PartyKind" }
  mapping.columns.kind = {
    to: "attribute",
    collection: "attributes",
    element: { name: "partyKind", type: "Ref", ref },
  }
  mapping.columns.tags = {
    to: "attribute",
    collection: "attributes",
    element: { name: "partyTags", type: "Ref", ref, array: true },
  }
  mapping.conversions[`Counterparty#checks/${names.scalar}`] = "platform"
  mapping.conversions[`Counterparty#checks/${names.array}`] = tags
  return promoted(files, mapping)
}

const DROPS = /DROP CONSTRAINT .*(kind|tags)_check/

describe.concurrent("buildPlan: promotion of a value-list CHECK", () => {
  it.each([
    ["canonical", CANONICAL],
    ["adopted", ADOPTED],
  ])(
    "asks no permission for the same labels under a %s name",
    async (_, names) => {
      const p = await labelled(names, ["person", "company"])
      await inTarget(EMPTY, async (url) => {
        await establish(url, p.before)
        const artifact = planned(
          await buildPlan(engine, dbs, p.after, { target: { url } }, [p.input])
        )
        // Двигун порівнює текст, тож заміна лишається
        const drops = stepMatching(artifact, DROPS)
        expect(drops.map((s) => s.class)).toEqual([
          "catalogOnly",
          "catalogOnly",
        ])
        for (const step of drops)
          expect(artifact.requiredPermissions).not.toContain(step.id)
        // Промоцію застосовують лише з чинною репетицією
        const run = {
          planHash: artifact.planHash,
          allow: artifact.requiredPermissions,
          snapshot: canonicalSnapshot(p.after),
          runtimeCatalog: buildRuntimeCatalog(p.after),
        }
        const rehearsed = await executePlan(writer, { url }, artifact, {
          ...run,
          mode: "rehearse",
          rehearsal: await rehearsalOf(p.after, artifact),
        })
        if (rehearsed.status !== "rolledBack")
          throw new Error(`rehearsal: ${JSON.stringify(rehearsed.diagnostics)}`)
        const applied = await executePlan(writer, { url }, artifact, {
          ...run,
          mode: "apply",
          report: rehearsalReport(artifact.planHash, rehearsed.evidence),
        })
        expect(applied.diagnostics).toEqual([])
        expect(applied.status).toBe("committed")
        // План після промоції порожній
        expect((await plan(url, p.after)).status).toBe("unchanged")
      })
    }
  )

  it("asks a permission when the labels differ", async () => {
    // Клас `platform` масиву з іншими мітками — відмова плану (заміни в
    // бажаному стані немає), тож тут масив несе інший клас
    const p = await labelled(
      CANONICAL,
      ["person", "company", "bank"],
      "rowRule"
    )
    await inTarget(EMPTY, async (url) => {
      await establish(url, p.before)
      const artifact = planned(
        await buildPlan(engine, dbs, p.after, { target: { url } }, [p.input])
      )
      const drops = stepMatching(artifact, DROPS)
      expect(drops.map((s) => s.class)).toEqual(["relaxation", "relaxation"])
      expect(artifact.requiredPermissions).toEqual(
        expect.arrayContaining(drops.map((s) => s.id))
      )
    })
  })
})
