import { quoteIdent } from "simetra/model"
import type { ObjectRight, ObjectRights, RightsObject } from "./fingerprint"
import {
  comparePermissionItems,
  type PermissionItem,
  type PermissionToken,
} from "./steps"

type ObjectKey = Pick<RightsObject, "kind" | "ident">

const keyOf = (o: ObjectKey): string => `${o.kind} ${o.ident}`

/**
 * Токен пункту. Відношення, як і в пунктах промоції, іде без виду, тож зміна
 * доступу промоції й розширення прав тієї самої таблиці діляться одним
 * пунктом. Сигнатури в токені функції немає: `--allow` ділить за комою.
 */
function tokenOf(o: RightsObject): PermissionToken {
  const name = [o.schema, ...(o.name === null ? [] : [o.name])]
    .map(quoteIdent)
    .join(".")
  return o.kind === "relation" || o.kind === "column"
    ? `access:${name}`
    : `access:${o.kind}:${name}`
}

const summaryOf = (r: ObjectRight): string =>
  `grants ${r.privilege} on ${keyOf(r)} to ${r.grantee}${r.grantable ? " with grant option" : ""}`

/**
 * Чи право `wanted` на об'єкті `key` було: у того самого одержувача чи в
 * `PUBLIC`. `GRANT OPTION` покриває право без нього, але не навпаки.
 */
const covers = (
  rights: ReadonlyMap<string, readonly ObjectRight[]>,
  key: string,
  wanted: ObjectRight
): boolean =>
  (rights.get(key) ?? []).some(
    (r) =>
      r.privilege === wanted.privilege &&
      (r.grantee === wanted.grantee || r.grantee === "public") &&
      (r.grantable || !wanted.grantable)
  )

const byObject = (
  rights: readonly ObjectRight[]
): Map<string, ObjectRight[]> => {
  const out = new Map<string, ObjectRight[]>()
  for (const right of rights) {
    const key = keyOf(right)
    out.set(key, [...(out.get(key) ?? []), right])
  }
  return out
}

/** Права `rights`, яких `holder` не дає ні самому об'єкту, ні його таблиці. */
export function rightsNotHeld(
  rights: readonly ObjectRight[],
  holder: ObjectRights
): ObjectRight[] {
  const held = byObject(holder.rights)
  const relations = new Map(
    holder.objects.map((o) => [
      keyOf(o),
      o.relation === null
        ? undefined
        : keyOf({ kind: "relation", ident: o.relation }),
    ])
  )
  return rights.filter((r) => {
    const relation = relations.get(keyOf(r))
    return !(
      covers(held, keyOf(r), r) ||
      (relation !== undefined && covers(held, relation, r))
    )
  })
}

/**
 * Чим права й перелік об'єктів двох баз відрізняються: `missing` — є лише в
 * `expected`, `extra` — лише в `actual`. Об'єкти теж: пропущений наявний
 * об'єкт правило розширення вважало б новим.
 */
export function rightsDifference(
  expected: ObjectRights,
  actual: ObjectRights
): string[] {
  const lines = (r: ObjectRights) =>
    new Set([...r.objects.map(keyOf), ...r.rights.map(summaryOf)])
  const [was, now] = [lines(expected), lines(actual)]
  return [
    ...[...was].filter((l) => !now.has(l)).map((l) => `missing ${l}`),
    ...[...now].filter((l) => !was.has(l)).map((l) => `extra ${l}`),
  ].sort()
}

/**
 * Розширення дієвих прав від цілі до бажаного стану — пункти `access:`
 * (платформна спека §6.6). Судить різниця станів, а не кроки `GRANT`: двигун
 * видає права парою `REVOKE ALL` + `GRANT` і у звуженні, а перестворена функція
 * відкривається й без `GRANT`. Право власника не рахується: він надає його
 * собі сам. Членства в ролях не враховано: зайвий запит можливий, пропуск — ні.
 *
 * `target.objects` — що на цілі наявне: об'єкт поза ним новий, і його права
 * розширенням не є. Виняток — функція, чия сигнатура нова, але перевантаження
 * того самого імені план знімає: вона їх заміняє, тож право вважається
 * наявним, лише коли його давало кожне зняте. Об'єднання їхніх прав сховало б
 * відкриття закритого.
 */
export function widenedRights(
  target: ObjectRights,
  desired: ObjectRights
): PermissionItem[] {
  const held = byObject(target.rights)
  const existing = new Set(target.objects.map(keyOf))
  const wanted = new Map(desired.objects.map((o) => [keyOf(o), o]))
  const dropped = target.objects.filter(
    (o) => o.kind === "function" && !wanted.has(keyOf(o))
  )

  /** Ключі об'єктів цілі, кожен з яких мав давати право; порожньо — новий. */
  const predecessors = (o: RightsObject): string[] =>
    existing.has(keyOf(o))
      ? [keyOf(o)]
      : o.kind === "function"
        ? dropped
            .filter((d) => d.schema === o.schema && d.name === o.name)
            .map(keyOf)
        : []

  const items = new Map<PermissionToken, Set<string>>()
  for (const right of desired.rights) {
    if (right.grantee === "=owner") continue
    const object = wanted.get(keyOf(right))
    if (object === undefined)
      throw new Error(`right on an unlisted object ${keyOf(right)}`)
    const relation =
      object.relation === null
        ? undefined
        : keyOf({ kind: "relation", ident: object.relation })
    const had = predecessors(object).every(
      (key) =>
        covers(held, key, right) ||
        (relation !== undefined && covers(held, relation, right))
    )
    if (had) continue
    const token = tokenOf(object)
    items.set(token, (items.get(token) ?? new Set()).add(summaryOf(right)))
  }
  return [...items]
    .map(([token, summary]) => ({ token, summary: [...summary].sort() }))
    .sort(comparePermissionItems)
}
