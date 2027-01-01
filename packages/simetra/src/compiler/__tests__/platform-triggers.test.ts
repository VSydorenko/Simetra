import { beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_SCHEMA } from "simetra/model"
import { compile, type CompiledModel } from "simetra/compiler"
import { AUTHOR_FUNCTION, authorUpdateTriggerName } from "../author-units"
import { KEY_FUNCTION } from "../key-units"
import { AGENT_GUARD_FUNCTION } from "../subscription-units"
import {
  NUMBER_ASSIGN_FUNCTION,
  NUMBER_REGISTRY_FUNCTION,
} from "../numbering-units"
import {
  MECHANICS_FUNCTION,
  mechanicsUpdateTriggerName,
} from "../mechanics-units"
import {
  SHARED_TRIGGER_FUNCTIONS,
  platformTriggers,
  type PlatformTriggerFamily,
} from "../platform-triggers"
import {
  INVITATIONS,
  adminRoles,
  adoptedReaderHandler,
  authorCarrier,
  catalog,
  commandCoreLayer,
  compileRights,
  containerChain,
  languagesLayer,
  policyDomain,
  singleTenantRights,
  withRoles,
  withSql,
  writeRoles,
} from "./fixtures/rights"
import { registersK4 } from "./fixtures/registers-k4"
import { expectClean, uuid } from "./helpers"

const FAMILIES: readonly PlatformTriggerFamily[] = [
  "mechanics",
  "author",
  "key",
  "carriers",
  "hierarchy",
  "folderLines",
  "languageState",
  "documentMoment",
  "numbering",
  "effects",
  "rightsGuards",
  "rightsSignals",
  "invitations",
  "totals",
  "storage",
  "posted",
  "agentGuard",
]

// Тригери застосунку (генератор `subscription`) реєстр платформи не описує
// свідомо: вони належать застосунку. Тригери шару платформи (`platformLayer`)
// на `better_auth.user` сюди не потрапляють: її немає в `physical.tables`.
const APPLICATION_GENERATORS: ReadonlySet<string> = new Set(["subscription"])

let models: CompiledModel[]
beforeAll(async () => {
  models = []
  const reader = adoptedReaderHandler()
  for (const files of [
    // Носії, ефекти, запобіжники; `Ticket` з авторством та ієрархією;
    // «Мови» зі станом мови; тригери існування запрошень на довіднику членства
    policyDomain(
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      languagesLayer(),
      INVITATIONS
    ),
    // Оновлення механіки й авторства з умовою змісту — таблиця з копіями
    singleTenantRights(authorCarrier()),
    // Ланцюжок прив'язок: тригери переприв'язування на видах з нащадками
    withRoles(containerChain()),
    // Обробник, що читає прийняту таблицю: запобіжник агента
    withSql(policyDomain(reader.layer), reader),
    // Довідник зі сховищем: тригери прикріплення, незмінності й обліку
    singleTenantRights({
      "catalogs/Scan/Scan.meta.json": catalog(uuid(7201), "Scan", "scan", {
        scope: "none",
        storage: { maxBytes: 2048, mediaTypes: ["image/png"] },
      }),
    }),
  ]) {
    const result = await compileRights(files)
    expectClean(result)
    models.push(result.model!)
  }
  // Тригери підсумків регістрів накопичення (`docs/architecture/registers.md`
  // «Тригер підсумків»)
  const registers = await compile(registersK4())
  expectClean(registers, { allow: ["rights.scope-kind-unread"] })
  models.push(registers.model!)
})

/** Функція тригера з дерева `CreateTrigStmt` одиниці. */
function triggerFunction(tree: unknown, schema: string) {
  const node = (tree as { CreateTrigStmt: { funcname: unknown[] } })
    .CreateTrigStmt
  const names = node.funcname.map(
    (n) => (n as { String: { sval: string } }).String.sval
  )
  return {
    schema: names.length > 1 ? names.at(-2)! : schema,
    name: names.at(-1)!,
  }
}

describe("platformTriggers", () => {
  it("names every platform trigger of compiled models", () => {
    const families = new Set<PlatformTriggerFamily>()
    for (const model of models) {
      // Таблиці схеми `simetra` (черга прав `rights_tx_pending` з її тригером)
      // поза межею звірки reverse і промоції, тож реєстр таблиць виду їх не
      // описує свідомо
      const tables = model.physical.tables.filter(
        (t) => t.schema !== PLATFORM_SCHEMA
      )
      let checked = 0
      for (const table of tables) {
        const registry = platformTriggers(table)
        const units = model.sqlUnits.filter(
          // Інвертований фільтр: кожен згенерований тригер таблиці, окрім
          // застосункових, мусить мати запис реєстру — новий генератор без
          // запису не прослизне повз тест.
          (u) =>
            u.class === "trigger" &&
            u.file === undefined &&
            !APPLICATION_GENERATORS.has(u.generator ?? "") &&
            u.identity.startsWith(`trigger:${table.schema}.${table.name}.`)
        )
        for (const unit of units) {
          const entry = registry.find((e) => e.trigger === unit.name)
          expect(entry, unit.identity).toBeDefined()
          expect(
            {
              function: entry!.function,
              generator: entry!.generator,
            },
            unit.identity
          ).toEqual({
            function: triggerFunction(unit.tree, unit.schema),
            generator: unit.generator,
          })
          families.add(entry!.family)
          checked++
        }
      }
      expect(checked).toBeGreaterThan(0)
    }
    expect([...families].sort()).toEqual([...FAMILIES].sort())
  })

  it("marks only update triggers of mechanics and author as content-bound", () => {
    const table = { schema: "public", name: "note" }
    expect(
      platformTriggers(table)
        .filter((e) => e.contentUpdate)
        .map((e) => e.trigger)
        .sort()
    ).toEqual(
      [
        mechanicsUpdateTriggerName(table.name),
        authorUpdateTriggerName(table.name),
      ].sort()
    )
  })

  // Платформна спека §6.6: зняття решти запобіжників просить дозвіл, бо те, що
  // вони стережуть, переживає тригер. Перелік — літерали: нова родина без
  // доказу лишається поза ним
  it("marks as harmless to drop only triggers that leave nothing unguarded", () => {
    expect(
      platformTriggers({ schema: "public", name: "note" })
        .filter((e) => e.dropIsHarmless)
        .map((e) => e.trigger)
        .sort()
    ).toEqual([
      "note_simetra_author_update",
      "note_simetra_carriers",
      "note_simetra_carriers_bnd",
      "note_simetra_carriers_out",
      "note_simetra_carriers_out_insert",
      "note_simetra_effects_update",
      "note_simetra_rights_snapshot",
      "note_simetra_totals_delete",
      "note_simetra_totals_insert",
      "note_simetra_totals_update",
      "note_simetra_touch_update",
    ])
  })

  it("lists the shared functions", () => {
    expect(SHARED_TRIGGER_FUNCTIONS).toEqual([
      MECHANICS_FUNCTION,
      AUTHOR_FUNCTION,
      KEY_FUNCTION,
      NUMBER_ASSIGN_FUNCTION,
      NUMBER_REGISTRY_FUNCTION,
      AGENT_GUARD_FUNCTION,
    ])
  })
})
