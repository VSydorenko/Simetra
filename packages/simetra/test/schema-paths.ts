import type { z } from "zod"
import { localizedStringSchema } from "simetra/model"

/** Сегмент шляху для ключа запису (`z.record`): ключі задає автор файлу. */
export const ANY_KEY = "*"

/**
 * Усі шляхи полів схеми з її Zod-форми: ключі об'єктів на кожній глибині,
 * масиви прозорі (шлях елемента — шлях масиву), ключ запису — `*`, гілки
 * об'єднання — усі. Локалізований рядок — лист: споживач бере текст однієї
 * мови з запасною, тож прочитане поле й є споживанням; розпізнається за
 * тотожністю схеми, а не за іменем ключа.
 */
export function schemaPaths(
  schema: z.core.$ZodType,
  prefix: string,
  ancestors: ReadonlyMap<z.core.$ZodType, string> = new Map(),
  recursions: Map<string, string> = new Map()
): string[] {
  if (schema === localizedStringSchema) return []
  // Рекурсивна схема (геттер у формі, `z.lazy`) повертається до себе: охорона
  // за предками обходить кожну гілку скінченно, глибші шляхи читає той самий
  // шлях без повторного входу.
  const ancestor = ancestors.get(schema)
  if (ancestor !== undefined) {
    // Місце повернення запам'ятовується: за ним приманка знаходить шляхи
    // полів глибшого вузла (`foldRecursion`).
    if (ancestor !== prefix) recursions.set(prefix, ancestor)
    return []
  }
  const seen = new Map(ancestors).set(schema, prefix)
  const walk = (child: z.core.$ZodType, at = prefix) =>
    schemaPaths(child, at, seen, recursions)
  const def = schema._zod.def as unknown as {
    type: string
    shape?: Record<string, z.core.$ZodType>
    innerType?: z.core.$ZodType
    element?: z.core.$ZodType
    valueType?: z.core.$ZodType
    options?: z.core.$ZodType[]
    in?: z.core.$ZodType
    out?: z.core.$ZodType
    getter?: () => z.core.$ZodType
  }
  switch (def.type) {
    case "object":
      return Object.entries(def.shape ?? {}).flatMap(([key, child]) => {
        const path = `${prefix}.${key}`
        return [path, ...walk(child, path)]
      })
    case "optional":
    case "default":
    case "nullable":
    case "readonly":
    case "prefault":
      return walk(def.innerType!)
    case "array":
      return walk(def.element!)
    case "record": {
      const path = `${prefix}.${ANY_KEY}`
      return [path, ...walk(def.valueType!, path)]
    }
    case "union":
      return def.options!.flatMap((option) => walk(option))
    // `z.preprocess` — труба з перетворенням на вході: поля несе вихід.
    case "pipe":
      return [...walk(def.in!), ...walk(def.out!)]
    case "lazy":
      return walk(def.getter!())
    default:
      return []
  }
}
