import { useEffect, useRef } from "react"

/**
 * Записує відкриття сторінки раз: `visit` називає людину й сторінку, `ready` —
 * чи вже можна лишити слід. Раз — бо інакше закрите в іншій вкладці верталося б, а
 * зміна скоупу під відкритою сторінкою клала б її в перелік іншої організації.
 * Без `visit` сторінки немає, і наступна та сама — нове відкриття.
 */
export function useVisit(
  visit: string | undefined,
  ready: boolean,
  write: () => void
): void {
  const last = useRef<string>(undefined)
  useEffect(() => {
    if (visit === undefined) {
      last.current = undefined
      return
    }
    if (!ready || last.current === visit) return
    last.current = visit
    write()
  }, [visit, ready, write])
}
