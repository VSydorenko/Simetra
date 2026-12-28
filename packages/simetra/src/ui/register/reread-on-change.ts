import { useEffect, useRef } from "react"
import type { UseResultResult } from "simetra/data/react"

/**
 * Reads the view again when `key` changes, and never on mount: the core reads a
 * view it shows for the first time itself.
 */
export function useRereadOnChange(view: UseResultResult, key: unknown): void {
  const opened = useRef(false)
  // StrictMode монтує двічі: другий раз — теж показ, а не зміна.
  useEffect(
    () => () => {
      opened.current = false
    },
    []
  )
  useEffect(() => {
    if (opened.current) view.refresh()
    opened.current = true
    // `refresh` новий на кожен знімок: залежність від нього читала б без кінця.
  }, [key])
}
