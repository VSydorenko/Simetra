import {
  LIMIT_REASONS,
  encodeAttributes,
  isWritableRegister,
  recordKeyOf,
  type CommandError,
  type MetadataRef,
  type Operation,
  type RegisterWriteMode,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type WritableRegister,
} from "simetra/model"
import type { RecordSetInput } from "./errors"

/**
 * Вхід операції `write` регістра до бази (спека запису регістра §5.3): пошук
 * цілі, перевірки за каталогом і фізичні колонки для ядра. Подія, `id` чи
 * версія тут не з'являються: запис регістра їх не має.
 */

export type WriteOperation = Extract<Operation, { action: "write" }>

/**
 * A `write` after `prepareInput`: the arguments of the kernel and the places a
 * refusal may name. Without `id` and versions, so it stays out of the row keys
 * and the version chain of the batch.
 */
export interface PreparedWrite {
  action: "write"
  object: MetadataRef
  mode: RegisterWriteMode
  /** Аргументи ядра текстом `jsonb`; `expected` `null` — звірки не просили. */
  args: { filter: string; records: string; expected: string | null }
  input: RecordSetInput
}

/** Регістр каталогу з операцією `write`; об'єктів тут не шукають. */
export const writableRegisterOf = (
  catalog: RuntimeCatalog,
  ref: MetadataRef
): WritableRegister | undefined =>
  catalog.registers?.find(
    (r): r is WritableRegister =>
      r.kind === ref.kind && r.name === ref.name && isWritableRegister(r)
  )

type Columns = Record<string, unknown>
type Refused = { error: CommandError }

const refuse = (
  path: string,
  pathKind: "structural" | "record",
  reason?: string
): Refused => ({
  error: {
    code: "command.invalid",
    path,
    pathKind,
    ...(reason === undefined ? {} : { reason }),
  },
})

/**
 * Checks a `write` by the catalog and builds the arguments of its kernel; the
 * first refusal is `command.invalid` with the place in the input.
 */
export function prepareWrite(
  register: WritableRegister,
  op: WriteOperation,
  maxRecords: number
): PreparedWrite | Refused {
  for (const place of ["records", "expected"] as const) {
    if ((op[place]?.length ?? 0) > maxRecords)
      return refuse(place, "structural", LIMIT_REASONS.tabularTooLarge)
  }
  // Лише `replace` без записів має зміст: видалення набору.
  if (op.mode !== "replace" && op.records.length === 0)
    return refuse("records", "structural")

  const { columns } = register.records
  const { attributes: key, carrier, required } = recordKeyOf(register)
  const isEmpty = (row: Columns, a: RuntimeAttribute) =>
    row[a.column] === undefined || row[a.column] === null

  const filter = encodeAttributes(columns, op.filter, {
    allowed: (a) => key.includes(a),
    path: "filter",
    pathKind: "record",
    prefix: "filter.",
    maxBytes: true,
  })
  if ("error" in filter) return filter
  const named = Object.keys(op.filter)
  const emptyInFilter = key.find(
    (a) =>
      // Носія скоупу вимагаємо й неназваного: без нього набір охопив би всі
      // тенанти користувача.
      (a === carrier || named.includes(a.name)) &&
      required.includes(a) &&
      isEmpty(filter.columns, a)
  )
  if (emptyInFilter !== undefined)
    return refuse(`filter.${emptyInFilter.name}`, "record")
  // Заміна за самим скоупом через пропущений ключ стерла б увесь тенант.
  const narrowing = key.filter((a) => a !== carrier)
  if (
    op.mode === "replace" &&
    narrowing.length > 0 &&
    !narrowing.some((a) => named.includes(a.name))
  )
    return refuse("filter", "structural")

  const encodeRecords = (
    place: "records" | "expected",
    rows: readonly Record<string, unknown>[]
  ): Columns[] | Refused => {
    const encoded: Columns[] = []
    for (const [i, row] of rows.entries()) {
      const path = `${place}.${i}`
      const one = encodeAttributes(columns, row, {
        allowed: (a) => a.insert,
        // Ключ, який дав `filter`, запис не повторює, навіть тим самим
        // значенням: розбіжності тоді не буває.
        forced: named,
        path,
        pathKind: "record",
        prefix: `${path}.`,
        // `expected` порівнюють зі збереженим, а не пишуть: значення, довше за
        // межу, чи документ поза профілем у базі інакше не дали б ні змінити, ні
        // видалити запис.
        ...(place === "expected" ? { profile: false } : { maxBytes: true }),
      })
      if ("error" in one) return one
      const empty = key.find(
        (a) =>
          !named.includes(a.name) &&
          required.includes(a) &&
          isEmpty(one.columns, a)
      )
      if (empty !== undefined) return refuse(`${path}.${empty.name}`, "record")
      encoded.push(one.columns)
    }
    return encoded
  }
  const records = encodeRecords("records", op.records)
  if ("error" in records) return records
  // Пропущене `expected` — «перемагає останній», порожнє — «тут нічого немає».
  const expected =
    op.expected === undefined
      ? undefined
      : encodeRecords("expected", op.expected)
  if (expected !== undefined && "error" in expected) return expected
  return {
    action: "write",
    object: op.object,
    mode: op.mode,
    args: {
      filter: JSON.stringify(filter.columns),
      records: JSON.stringify(records),
      expected: expected === undefined ? null : JSON.stringify(expected),
    },
    input: {
      filter: named,
      records: records.length,
      expected: expected?.length ?? 0,
    },
  }
}
