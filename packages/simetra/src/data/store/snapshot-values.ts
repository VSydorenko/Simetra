import {
  frozenValues,
  plainCopy,
  type CatalogEntryAttribute,
  type FrozenValues,
} from "simetra/model"
import { DataError, what, type What } from "../errors"
import { isUnknownValue, type Values } from "./types"

/*
 * Значення рядка у SSR-знімку, туди й назад: спільне для рядка об'єкта, рядка
 * ТЧ (`ssr.ts`) і рядка результату (`result-view.ts`).
 */

// Поля з невідомим каталогу значенням: JSON губить власний `undefined`.
export const unknownFields = (values: Values): string[] =>
  Object.keys(values).filter((name) => isUnknownValue(values, name))

// Знімок — зовнішній вхід: `part` називає частину форми, а не рядки знімка
// (імена, ключі) — вони не потрапляють у `what`.
export const bad = (part: What): never => {
  throw new DataError(
    "data.snapshot-invalid",
    what`hydrate: the snapshot is invalid at ${part}`
  )
}

export const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x)

/**
 * The values of a snapshot row as the store keeps them. The snapshot belongs
 * to the application, so the store freezes a copy; `undefined` — no full copy,
 * or `unknown` is not a list of `attributes` without a value. Its fields get
 * back the own `undefined` the serialization dropped.
 */
export function ownValues(
  attributes: readonly CatalogEntryAttribute[],
  values: Record<string, unknown>,
  unknown: unknown = []
): FrozenValues | undefined {
  const copy = plainCopy(values)?.value as Record<string, unknown> | undefined
  if (copy === undefined || !Array.isArray(unknown)) return undefined
  for (const name of unknown as unknown[]) {
    const attribute = attributes.find((a) => a.name === name)
    // Перелік не сміє стерти прислане: ключ, версію чи значення. Лише власне
    // поле: реквізит може зватись `constructor`.
    if (
      attribute === undefined ||
      (Object.hasOwn(copy, attribute.name) &&
        copy[attribute.name] !== undefined)
    )
      return undefined
  }
  return frozenValues({
    ...copy,
    ...Object.fromEntries(
      (unknown as string[]).map((name) => [name, undefined])
    ),
  })
}
