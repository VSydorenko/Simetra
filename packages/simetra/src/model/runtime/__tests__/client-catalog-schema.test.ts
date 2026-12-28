import { describe, expect, it } from "vitest"
import type { z } from "zod"
import { clientCatalogSchema } from "../client-catalog"

/**
 * Клієнтський каталог (docs/architecture/client-data.md «Клієнтський каталог»)
 * іде кожному браузеру, тож зайвий ключ мусить бути
 * помилкою на кожному рівні. Обхід читає визначення Zod, а не приклади: новий
 * нестрогий об'єкт, запис чи `z.unknown()` червонить тест і без фікстури.
 * Перелік дозволених типів закритий: незнайомий тип — порушення.
 */

type Def = {
  type: string
  shape?: Record<string, z.core.$ZodType>
  catchall?: z.core.$ZodType
  innerType?: z.core.$ZodType
  element?: z.core.$ZodType
  valueType?: z.core.$ZodType
  options?: z.core.$ZodType[]
  getter?: () => z.core.$ZodType
  out?: z.core.$ZodType
}

/** Листи, що не несуть вкладених ключів. */
const LEAVES = ["string", "number", "boolean", "null", "literal", "enum"]

interface Walk {
  /** Шлях кожного ключа об'єктів: опора, що обхід справді дійшов. */
  keys: Set<string>
  /** Відкриті записи (`z.record`). */
  records: Set<string>
  /** Нестрогий об'єкт чи тип поза переліком. */
  open: Set<string>
}

function walk(
  schema: z.core.$ZodType,
  path = "",
  ancestors: ReadonlySet<z.core.$ZodType> = new Set(),
  out: Walk = { keys: new Set(), records: new Set(), open: new Set() }
): Walk {
  // За предками, а не за відвіданими: та сама схема під іншим ключем — інший
  // шлях, а рекурсія все одно скінченна.
  if (ancestors.has(schema)) return out
  const seen = new Set(ancestors).add(schema)
  const def = schema._zod.def as unknown as Def
  const down = (child: z.core.$ZodType, at = path) => walk(child, at, seen, out)
  switch (def.type) {
    case "object":
      if (def.catchall?._zod.def.type !== "never") out.open.add(path)
      for (const [key, child] of Object.entries(def.shape!)) {
        const at = path === "" ? key : `${path}.${key}`
        out.keys.add(at)
        down(child, at)
      }
      break
    // Обгортки без власних ключів: судиться те, що всередині.
    case "optional":
    case "nullable":
      down(def.innerType!)
      break
    case "array":
      down(def.element!, `${path}[]`)
      break
    case "union":
      def.options!.forEach((option) => down(option))
      break
    case "lazy":
      down(def.getter!())
      break
    // Перевірка до розбору (`z.preprocess`): приймає ключі те, що за нею.
    case "pipe":
      down(def.out!)
      break
    case "record":
      out.records.add(path)
      // Відкритим є лише перелік ключів: значення запису так само закрите.
      down(def.valueType!, `${path}.*`)
      break
    default:
      if (!LEAVES.includes(def.type)) out.open.add(`${path}: ${def.type}`)
  }
  return out
}

const ELEMENTS = "interface.objects[].form.elements[]"
const CONTRIBUTED = "interface.objects[].contributions[].element"

describe("clientCatalogSchema is closed", () => {
  const found = walk(clientCatalogSchema)

  it("has a strict object at every level", () => {
    expect([...found.open]).toEqual([])
  })

  it("has two open records: editor and params", () => {
    expect([...found.records].sort()).toEqual([
      `${CONTRIBUTED}.editor`,
      `${CONTRIBUTED}.params`,
      `${ELEMENTS}.editor`,
      `${ELEMENTS}.params`,
    ])
  })

  it("reaches every branch of the section", () => {
    const expected = [
      ...["and", "or", "not", "attribute"].map(
        (key) => `${ELEMENTS}.visibleWhen.${key}`
      ),
      `${ELEMENTS}.children[].title`,
      `${ELEMENTS}.section`,
      `${ELEMENTS}.key`,
      `${ELEMENTS}.text.uk`,
      `${CONTRIBUTED}.component`,
      ...["operation", "action", "handler"].map(
        (key) => `interface.objects[].commands[].${key}`
      ),
      "interface.objects[].list.variants[].filter.and",
      "interface.components[].parameters[].defaultValue",
      "interface.subsystems[].items[].page",
      "interface.subsystems[].items[].subsystem",
      "objects[].attributes[].column",
    ]
    expect(expected.filter((path) => !found.keys.has(path))).toEqual([])
  })

  it("has no fact that only the host judges by", () => {
    const names = [...found.keys].map((path) => path.split(".").at(-1))
    expect(names).toContain("requiredOnPost")
    expect(names).not.toContain("filledByHandler")
    expect(names).not.toContain("filledByDefault")
    expect(names).not.toContain("blankIsEmpty")
    expect(names).not.toContain("lockActions")
  })
})
