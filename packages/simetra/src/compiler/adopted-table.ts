import { KIND_REGISTRY, type MetadataKind } from "simetra/model"

/** Вид описує прийняту таблицю: її промотують, а на неї посилаються як на `CustomTable`. */
export const isAdoptedTable = (kind: MetadataKind) =>
  KIND_REGISTRY[kind].declared && KIND_REGISTRY[kind].materializes === "table"
