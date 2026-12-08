import {
  authorColumns,
  keyColumn,
  serviceDateColumns,
  versionColumn,
} from "simetra/model"
import { NUMBER_RESEED_FUNCTION } from "./numbering-units"
import { ROW_VERSION_SEQUENCE } from "./mechanics-units"
import {
  SHARED_TRIGGER_FUNCTIONS,
  platformTriggers,
  type PlatformTriggerFamily,
} from "./platform-triggers"
import type { QualifiedName } from "./contracts"
import {
  identityKey,
  keyIdentity,
  qualifiedName,
  splitIdentity,
  unitIdentity,
} from "./sql/identity"
import { grantObjects, type SqlUnit, type UnitGenerator } from "./sql/units"

/**
 * Fate of a generated object when a Simetra database is adopted (P2 spec §9).
 * `platform` is independent of the model and bound to no kind table: the
 * provider install and the shared trigger functions. `kindBound` is anything
 * the compiler derives from a kind, even when it passes the application SQL
 * rules. There is no third fate.
 */
export type AdoptionFate = "platform" | "kindBound"

/**
 * The fate of every unit generator. `mechanics` mixes units of several
 * trigger families (mechanics, author, hierarchy, language state), so its
 * fate comes from the family record `PLATFORM_FAMILY_FATE`. A closed record:
 * a new generator without a fate does not compile.
 */
export const GENERATOR_FATE: Readonly<
  Record<UnitGenerator, AdoptionFate | "byTriggerFamily">
> = {
  movementQuery: "kindBound",
  membership: "kindBound",
  platformLayer: "kindBound",
  access: "kindBound",
  // Гранти на функції застосунку в базі без видів приймаються дослівно, але
  // це спостереження проби, не доля: рішення гейта — `kindBound`
  functionExecute: "kindBound",
  mechanics: "byTriggerFamily",
  key: "kindBound",
  subscription: "kindBound",
  rights: "kindBound",
  rightsGuards: "kindBound",
  rightsRequire: "kindBound",
  rightsExplain: "kindBound",
  carriers: "kindBound",
  command: "kindBound",
  effects: "kindBound",
  catalogCommand: "kindBound",
  schemaUsage: "kindBound",
  // Черга сигналів не залежить від моделі: частина установки
  signalOutbox: "platform",
  storage: "kindBound",
  signal: "kindBound",
  rightsClientSnapshot: "kindBound",
  rightsSignal: "kindBound",
  invitations: "kindBound",
  numbering: "kindBound",
  totals: "kindBound",
}

/**
 * The layer reference of a trigger family for reverse generation: either the
 * physical columns the family's trigger requires of a table, or the
 * "by trigger arguments" form — numbering carries its contract facts in the
 * trigger arguments and is recognised by form.
 */
export type AdoptionLayer =
  { form: "columns"; columns: readonly string[] } | { form: "triggerArguments" }

/** The fate of a trigger family and, when it has one, its layer reference. */
export interface FamilyFate {
  fate: AdoptionFate
  layer?: AdoptionLayer
}

const columns = (names: readonly string[]): AdoptionLayer => ({
  form: "columns",
  columns: names,
})

/**
 * The fate of every family of the `platformTriggers` registry. Layer columns
 * come from the T0 registry of standard attributes (`attributeCase` does not
 * change them).
 */
export const PLATFORM_FAMILY_FATE: Readonly<
  Record<PlatformTriggerFamily, FamilyFate>
> = {
  mechanics: {
    fate: "kindBound",
    layer: columns(
      [
        ...serviceDateColumns().filter((c) => c.logicalName === "updatedAt"),
        versionColumn(),
      ].map((c) => c.physicalName)
    ),
  },
  author: {
    fate: "kindBound",
    layer: columns(authorColumns().map((c) => c.physicalName)),
  },
  key: {
    fate: "kindBound",
    layer: columns([keyColumn(false).physicalName]),
  },
  carriers: { fate: "kindBound" },
  hierarchy: { fate: "kindBound" },
  languageState: { fate: "kindBound" },
  effects: { fate: "kindBound" },
  rightsGuards: { fate: "kindBound" },
  rightsSignals: { fate: "kindBound" },
  storage: { fate: "kindBound" },
  invitations: { fate: "kindBound" },
  numbering: { fate: "kindBound", layer: { form: "triggerArguments" } },
  totals: { fate: "kindBound" },
}

/** What resolving a fate needs: the provider install and the model tables. */
export interface AdoptionFateContext {
  /**
   * Identities of the install units (`platformInstall(provider).units`); the
   * install is async and cached, so the caller passes it.
   */
  installIdentities: ReadonlySet<string>
  /** Model tables: the family registry names triggers and functions per table. */
  tables: readonly QualifiedName[]
}

/** A unit whose fate is resolved: its class, identity and generator. */
export type FateUnit = Pick<SqlUnit, "class" | "identity"> & {
  generator: UnitGenerator
}

/** Платформні об'єкти, спільні для всіх таблиць, поза установкою провайдера. */
const SHARED_OBJECTS: readonly { cls: string; name: QualifiedName }[] = [
  ...[...SHARED_TRIGGER_FUNCTIONS, NUMBER_RESEED_FUNCTION].map((name) => ({
    cls: "function",
    name,
  })),
  { cls: "sequence", name: ROW_VERSION_SEQUENCE },
]

/** Ім'я об'єкта без підпису: `public."f"(uuid)` → `public."f"`. */
function withoutSignature(key: string): string {
  let quoted = false
  for (let i = 0; i < key.length; i++) {
    if (key[i] === '"') quoted = !quoted
    else if (key[i] === "(" && !quoted) return key.slice(0, i)
  }
  return key
}

/**
 * Об'єкти, на які діє одиниця: сама одиниця (функція, послідовність) чи цілі
 * гранту (`class:name`). Тригер повертає свою ідентичність.
 */
function objectsOf(unit: FateUnit): string[] {
  if (unit.class === "grant") {
    const [, , cls, objects] = splitIdentity(unit.identity, ":")
    return grantObjects(objects ?? "").map(
      (o) => `${cls}:${withoutSignature(o)}`
    )
  }
  if (unit.class === "function" || unit.class === "sequence")
    return [`${unit.class}:${withoutSignature(identityKey(unit.identity))}`]
  return []
}

/**
 * Builds the fate function of a unit. Install first: an identity of the
 * provider install, a shared trigger function (with its grants) or the row
 * version sequence is `platform`. Otherwise the record decides: the registry
 * family for a trigger and the functions it calls, the generator for the
 * rest. A `mechanics` unit without a family throws: a compiler defect, not a
 * silent fate.
 */
export function adoptionFateResolver(
  context: AdoptionFateContext
): (unit: FateUnit) => AdoptionFate {
  const shared = new Set(
    SHARED_OBJECTS.map(
      ({ cls, name }) => `${cls}:${qualifiedName(name.schema, name.name)}`
    )
  )
  const families = new Map<string, PlatformTriggerFamily>()
  for (const table of context.tables)
    for (const entry of platformTriggers(table)) {
      families.set(
        unitIdentity("trigger", table.schema, table.name, entry.trigger),
        entry.family
      )
      families.set(
        keyIdentity(
          "function",
          qualifiedName(entry.function.schema, entry.function.name)
        ),
        entry.family
      )
    }
  return (unit) => {
    if (context.installIdentities.has(unit.identity)) return "platform"
    const objects = objectsOf(unit)
    if (objects.length > 0 && objects.every((o) => shared.has(o)))
      return "platform"
    const record = GENERATOR_FATE[unit.generator]
    if (record !== "byTriggerFamily") return record
    const family =
      families.get(unit.identity) ?? families.get(objects[0] ?? unit.identity)
    if (family === undefined)
      throw new Error(
        `internal: ${unit.identity} of generator ${unit.generator} has no trigger family in platformTriggers`
      )
    return PLATFORM_FAMILY_FATE[family].fate
  }
}
