import {
  authorColumns,
  keyColumn,
  serviceDateColumns,
  versionColumn,
} from "simetra/model"
import type { PlatformTriggerFamily } from "./platform-triggers"
import type { UnitGenerator } from "./sql/units"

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
 * trigger families (mechanics, author, hierarchy, language state, body
 * format, document moment), so its fate comes from the family record `PLATFORM_FAMILY_FATE`. A closed record:
 * a new generator without a fate does not compile. The values are
 * declarative: tests check them against an independent literal of the corpus,
 * and no production code reads them yet (a unit classifier comes with #170).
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
  adoptedReference: "kindBound",
  // Черга сигналів не залежить від моделі: частина установки
  signalOutbox: "platform",
  storage: "kindBound",
  signal: "kindBound",
  rightsClientSnapshot: "kindBound",
  rightsSignal: "kindBound",
  invitations: "kindBound",
  numbering: "kindBound",
  totals: "kindBound",
  posting: "kindBound",
  virtualTables: "kindBound",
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
  folderLines: { fate: "kindBound" },
  languageState: { fate: "kindBound" },
  bodyFormat: { fate: "kindBound" },
  documentMoment: { fate: "kindBound" },
  effects: { fate: "kindBound" },
  rightsGuards: { fate: "kindBound" },
  rightsSignals: { fate: "kindBound" },
  storage: { fate: "kindBound" },
  invitations: { fate: "kindBound" },
  numbering: { fate: "kindBound", layer: { form: "triggerArguments" } },
  totals: { fate: "kindBound" },
  posted: { fate: "kindBound" },
  agentGuard: { fate: "kindBound" },
}
