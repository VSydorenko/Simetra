import type { ReferenceRole } from "simetra/model"
import type { SourceObject } from "./compile"
import type { ResolvedReference } from "./stages/identity"

// Ім'я в файлі об'єкта вже розв'язала стадія 2: правила, контракти й каталог
// беруть id цілі з індексу посилань, а не шукають ім'я вдруге.

/** Id цілі посилання з файлу об'єкта за вказівником і роллю. */
export function objectTarget(
  object: { file: string },
  pointer: string,
  role: ReferenceRole,
  references: readonly ResolvedReference[]
): string | undefined {
  return references.find(
    (r) =>
      r.from.file === object.file &&
      r.from.pointer === pointer &&
      r.role === role
  )?.to.id
}

/** Id цілі посилання об'єкта за місцем у його файлі й роллю. */
export type Address = (pointer: string, role: ReferenceRole) => string

const addressKey = (file: string, pointer: string, role: ReferenceRole) =>
  `${role} ${pointer} ${file}`

/**
 * Те саме, що `objectTarget`, індексом — для обходу, який питає кожне
 * посилання моделі.
 */
export function addressesOf(
  references: readonly ResolvedReference[]
): (object: Pick<SourceObject, "file" | "name">) => Address {
  const ids = new Map(
    references.map(({ from, role, to }) => [
      addressKey(from.file, from.pointer, role),
      to.id,
    ])
  )
  return (object) => (pointer, role) => {
    const id = ids.get(addressKey(object.file, pointer, role))
    // Невідоме ім'я вже звітувала стадія 2: тут це дефект компілятора, а
    // пропуск мовчки лишив би форму без елемента.
    if (id === undefined) {
      throw new Error(
        `internal: no ${role} reference at ${object.name}${pointer}`
      )
    }
    return id
  }
}
