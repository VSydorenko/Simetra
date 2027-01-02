import { useLayoutEffect, useRef, useState } from "react"

export interface AskedAddress {
  /** An asked text has not come back yet. */
  isWaiting: boolean
  /** The last asked text; without one — the text in force. */
  last(this: void): string
  /**
   * Notes the text and sends it; does nothing when it is {@link last}. The
   * promise of `send` gives the text in force once the address has settled:
   * another one when a later navigation won.
   */
  ask(this: void, wanted: string, send: () => Promise<string> | void): void
}

/**
 * What a field has given to the address against what the address says: the rows
 * may be on their way while the person types on, so a text in force that the
 * field itself has asked for is no news to it.
 */
export function useAskedAddress(
  /** The text in force. */
  text: string,
  on: {
    /** A text it has not asked for has come. Runs in a render: only sets state. */
    onOther(text: string): void
    /** Another navigation has won over `wanted`; `settled` is in force. */
    onOvertaken(wanted: string, settled: string): void
  }
): AskedAddress {
  /** Тексти, які поле віддало, а адреса ще не показала: найдавніший перший. */
  const [asked, setAsked] = useState<readonly string[]>([])
  const [known, setKnown] = useState(text)
  if (text !== known) {
    setKnown(text)
    const at = asked.indexOf(text)
    // Свій текст прийшов: набране відтоді лишається. Маршрутизатор може
    // пропустити проміжний, тож разом із ним ідуть і давніші.
    setAsked(at === -1 ? [] : asked.slice(at + 1))
    if (at === -1) on.onOther(text)
  }
  // Дві зміни одного такту: друга рахує від першої, а не від показаного кадру.
  const now = useRef({ asked, text })
  useLayoutEffect(() => {
    now.current = { asked, text }
  }, [asked, text])
  const turns = useRef(0)
  const last = () => now.current.asked.at(-1) ?? now.current.text
  return {
    isWaiting: asked.length > 0,
    last,
    ask(wanted, send) {
      if (wanted === last()) return
      const next = [...now.current.asked, wanted]
      now.current = { ...now.current, asked: next }
      setAsked(next)
      const turn = (turns.current += 1)
      void send()?.then((settled) => {
        // Адреса стала інша, ніж просили: «Назад» чи меню випередили рядки. Самої
        // зміни `text` може й не бути, тож інакше поле чекало б без кінця.
        if (turn !== turns.current) return
        // Свій текст ще покаже рендер і сам зніме його з черги. Але той, що вже
        // чинний (зміну взято назад до рядків), нового показу не має.
        if (settled === wanted && settled !== now.current.text) return
        now.current = { ...now.current, asked: [] }
        setAsked([])
        if (settled !== wanted) on.onOvertaken(wanted, settled)
      })
    },
  }
}
