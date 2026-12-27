import {
  catalogIndex,
  CommandFailure,
  errorToWire,
  wireCommandErrorSchema,
  wireWriteErrorSchema,
  type CatalogIndex,
  type RuntimeCatalog,
  type WireCommandError,
  type WireWriteError,
  type WriteFate,
} from "simetra/model"

// Одна форма помилки команди на дроті для обробника даних і маршрутів host-а:
// дві копії розходилися (індекс без регістрів, читання без суворої схеми).

/**
 * Сувора схема помилки на дроті: поле поза `CommandError` (зокрема текст) не
 * виходить — кидає `ZodError`. Помилка запису — зі своєю схемою й долею,
 * решта — без поля. Кидок, а не запасний код: обробник даних журналює його
 * причину у своєму зовнішньому `catch`.
 */
export function strictWireError(
  error: WireCommandError,
  fate: undefined
): WireCommandError
export function strictWireError(
  error: WireCommandError,
  fate: WriteFate | undefined
): WireCommandError | WireWriteError
export function strictWireError(
  error: WireCommandError,
  fate: WriteFate | undefined
): WireCommandError | WireWriteError {
  return fate === undefined
    ? wireCommandErrorSchema.parse(error)
    : wireWriteErrorSchema.parse({ ...error, fate })
}

const indexes = new WeakMap<RuntimeCatalog, CatalogIndex>()

function indexOf(catalog: RuntimeCatalog): CatalogIndex {
  let index = indexes.get(catalog)
  if (index === undefined) {
    index = catalogIndex(
      catalog.objects,
      catalog.registers,
      undefined,
      catalog.reports
    )
    indexes.set(catalog, index)
  }
  return index
}

/**
 * The wire form of a thrown runtime refusal, the same as the data handler
 * sends: a `CommandFailure` is mapped to wire ids (`errorToWire` over the
 * catalog's objects and registers) and checked by the strict wire schema —
 * `WireWriteError` with `fate` when `fate` is given, else `WireCommandError`.
 * Any other exception, or a failure with a field outside the wire schema,
 * becomes `command.internal` (with `fate` when given) and carries no text. Use
 * it in a host route that answers a runtime refusal as
 * `{ ok: false, error, requestId }`.
 */
export function commandFailureToWire(
  catalog: RuntimeCatalog,
  error: unknown,
  fate?: WriteFate
): WireCommandError | WireWriteError {
  if (error instanceof CommandFailure) {
    try {
      return strictWireError(errorToWire(indexOf(catalog), error.error), fate)
    } catch {
      // Поле поза схемою чи геттер, що кидає: текст не виходить назовні
    }
  }
  return fate === undefined
    ? { code: "command.internal" }
    : { code: "command.internal", fate }
}
