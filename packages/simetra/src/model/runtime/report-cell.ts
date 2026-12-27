import type { RuntimeAttribute } from "./catalog"

/**
 * The attribute a cell of a measure is read, ordered and compared as: decimal
 * text without bounds, or `null`.
 */
export const reportCellAttribute = (id: string): RuntimeAttribute => ({
  name: id,
  column: id,
  type: "Numeric",
  pgType: "numeric",
  castType: "numeric",
  required: false,
  insert: false,
  update: false,
})
