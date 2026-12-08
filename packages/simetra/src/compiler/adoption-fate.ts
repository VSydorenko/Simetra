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
 * Доля згенерованого об'єкта під час прийому чужої бази Simetra (спека П2 §9).
 * `platform` — незалежне від моделі й не прив'язане до таблиці виду: установка
 * провайдера, спільні функції тригерів. `kindBound` — усе, що компілятор
 * виводить з виду, навіть коли воно проходить правила SQL застосунку. Третьої
 * долі немає: вона була б розвилкою архітекторці з доказом з проби.
 */
export type AdoptionFate = "platform" | "kindBound"

/**
 * Запис на кожен генератор. `mechanics` змішує одиниці кількох родин
 * (механіка, авторство, ієрархія, стан мови), тож його долю дає запис родини
 * `PLATFORM_FAMILY_FATE`. Один запис і без другого переліку: новий генератор
 * без долі не компілюється (И-ДП-5).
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
 * Еталон шару для шляху 2 (повторний прийом над текою): або фізичні колонки,
 * які тригер родини вимагає від таблиці, або форма «за аргументами тригера» —
 * нумерація несе факти контракту в аргументах і впізнається за формою.
 */
export type AdoptionLayer =
  { form: "columns"; columns: readonly string[] } | { form: "triggerArguments" }

export interface FamilyFate {
  fate: AdoptionFate
  layer?: AdoptionLayer
}

const columns = (names: readonly string[]): AdoptionLayer => ({
  form: "columns",
  columns: names,
})

/**
 * Запис на кожну родину реєстру `platformTriggers`. Колонки шару беруться з
 * реєстру стандартних реквізитів T0 (їх `attributeCase` не змінює), як і
 * раніше в зворотній генерації.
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

/** Що потрібно, щоб визначити долю: установка провайдера й таблиці моделі. */
export interface AdoptionFateContext {
  /**
   * Ідентичності одиниць установки (`platformInstall(provider).units`):
   * вона асинхронна й кешована, тож викликач передає її сам.
   */
  installIdentities: ReadonlySet<string>
  /** Таблиці моделі: реєстр родин називає тригери й функції за таблицею. */
  tables: readonly QualifiedName[]
}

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
 * Функція долі одиниці. Спершу «установка»: ідентичність в установці
 * провайдера, спільна функція тригера (з грантами) чи послідовність версій
 * рядка — `platform`. Інакше запис: родина реєстру для тригера й функцій, що
 * він кличе, генератор — для решти. Генератор `mechanics` без родини — помилка
 * компілятора, не мовчазна доля.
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
