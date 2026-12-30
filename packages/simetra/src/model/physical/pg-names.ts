// Portions copied from PostgreSQL (https://github.com/postgres/postgres, branch REL_17_STABLE):
// src/backend/commands/indexcmds.c (makeObjectName),
// src/backend/catalog/pg_constraint.c (ChooseConstraintName),
// src/backend/utils/adt/ruleutils.c (quote_identifier)
// Portions Copyright (c) 1996-2024, PostgreSQL Global Development Group
// Portions Copyright (c) 1994, Regents of the University of California
// Licensed under the PostgreSQL License. Modified: translated from C to
// TypeScript; takes a set of taken names instead of querying the catalog.

import { PG_QUOTED_KEYWORDS } from "./pg-keywords"

/** NAMEDATALEN у Postgres мінус завершальний нуль. */
const MAX_IDENT_BYTES = 63

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const PLAIN_IDENT = /^[a-z_][a-z0-9_$]*$/

/** Як `quote_ident` Postgres: лапки лише коли без них ім'я змінилося б. */
export function quoteIdent(name: string): string {
  if (PLAIN_IDENT.test(name) && !PG_QUOTED_KEYWORDS.has(name)) return name
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * Обрізає до `maxBytes` байтів UTF-8, не розриваючи символ (аналог
 * `pg_mbcliplen`): Postgres міряє ліміт у байтах, а розрізаний символ дав би
 * інше ім'я, ніж те, що збереже БД.
 */
export function clipBytes(bytes: Uint8Array, maxBytes: number): Uint8Array {
  let end = Math.min(maxBytes, bytes.length)
  // Байт-продовження (10xxxxxx) на межі означає, що ми всередині символу.
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end)
}

/**
 * Ім'я об'єкта за алгоритмом `makeObjectName` Postgres: `name1[_name2]_label`,
 * а коли не влізає в 63 байти — скорочуються частини (довша першою, за
 * рівності — друга), мітка лишається цілою.
 */
export function makeObjectName(
  name1: string,
  name2: string | undefined,
  label: string
): string {
  const n1 = encoder.encode(name1)
  const n2 = name2 === undefined ? undefined : encoder.encode(name2)

  let overhead = encoder.encode(label).length + 1
  if (n2 !== undefined) overhead++
  const avail = MAX_IDENT_BYTES - overhead

  let len1 = n1.length
  let len2 = n2?.length ?? 0
  while (len1 + len2 > avail) {
    if (len1 > len2) len1--
    else len2--
  }

  let result = decoder.decode(clipBytes(n1, len1))
  if (n2 !== undefined) result += `_${decoder.decode(clipBytes(n2, len2))}`
  return `${result}_${label}`
}

/**
 * Як `ChooseConstraintName`: за колізії з уже зайнятим ім'ям до мітки
 * дописується лічильник (`key1`, `key2`, …) і ім'я будується заново, тож
 * обрізання враховує довшу мітку.
 */
export function chooseConstraintName(
  name1: string,
  name2: string | undefined,
  label: string,
  taken: ReadonlySet<string>
): string {
  let candidate = makeObjectName(name1, name2, label)
  for (let pass = 1; taken.has(candidate); pass++) {
    candidate = makeObjectName(name1, name2, `${label}${pass}`)
  }
  return candidate
}

/**
 * Prefix of a column that a table transition sets aside with its old values.
 * The compiler reserves it: an attribute with such a physical name would
 * silently take the set-aside column over.
 */
export const DEFERRED_COLUMN_PREFIX = "simetra_old_"

/**
 * Physical name of the normalized search column of a field (P2 spec §5,
 * "Поля пошуку"): derived from the field's own physical name, which is
 * assigned once, so it never changes with a rename.
 */
export function searchColumnName(column: string): string {
  return makeObjectName(column, undefined, "search")
}

/**
 * Normalization of a search value (P2 spec §5, "Поля пошуку";
 * `docs/architecture/data-read.md` «Запит читання»): both sides of the exact
 * `startsWith` check over the full value, and the base of the bounded
 * `searchPrefixNormalization`. `expression` is SQL already quoted by the
 * caller.
 */
// Одне правило для компілятора, читання й зворотного генератора: розійдись
// вирази — `startsWith` за полем пошуку і без нього дав би різні множини.
// Колляція бази явно: колонка прийнятої таблиці може мати свою (`C`).
export function searchNormalization(expression: string): string {
  return `lower(${expression} COLLATE "default")`
}

/**
 * Upper bound of a btree index tuple on the default 8 kB page
 * (`BTMaxItemSize`): Postgres rejects a longer one with SQLSTATE 54000,
 * "index row size … exceeds btree version 4 maximum 2704".
 */
const BTREE_MAX_ITEM_BYTES = 2704
/** Worst encoding of a character: UTF-8, up to 4 bytes. */
const MAX_CHAR_BYTES = 4
/**
 * Room left in the tuple for the index tuple header (8 bytes), the varlena
 * header (4 bytes) and alignment, with spare.
 */
const INDEX_TUPLE_MARGIN_BYTES = 64

/**
 * Characters of a search value kept in the normalized column (P2 spec §5,
 * "Поля пошуку"; ADR-0097): the longest prefix whose index tuple fits a
 * btree in the worst encoding.
 */
// Нормалізована колонка несе лише префікс: повне значення Text чи довгого
// String не влізло б у рядок btree, і CREATE INDEX на прийнятих даних та
// збереження довгого значення падали б з 54000. Межа — у символах після
// `lower` (він може подовжити рядок: `İ` → `i̇`), тож байтів не більше за
// межу за будь-якого вмісту.
export const SEARCH_PREFIX_CHARS = Math.floor(
  (BTREE_MAX_ITEM_BYTES - INDEX_TUPLE_MARGIN_BYTES) / MAX_CHAR_BYTES
)

/**
 * Bounded normalization (P2 spec §5, "Поля пошуку"): the generation
 * expression of the normalized column and the index side of a `startsWith`
 * read over it. The full-value check stays `searchNormalization`.
 */
export function searchPrefixNormalization(expression: string): string {
  return `left(${searchNormalization(expression)}, ${SEARCH_PREFIX_CHARS})`
}
