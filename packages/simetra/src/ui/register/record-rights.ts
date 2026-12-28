import { useMemo } from "react"
import { useCan } from "simetra/data/react"
import type { RecordRights } from "simetra/ui/model"

/**
 * What the user may do with the records of a register in this scope; `null` —
 * the scope is not chosen, or the register has none.
 */
export function useRecordRights(
  register: string,
  scope: string | null
): RecordRights {
  const read = useCan("read", register, { scope }) !== "denied"
  const write = useCan("write", register, { scope }) !== "denied"
  return useMemo(() => ({ read, write }), [read, write])
}
