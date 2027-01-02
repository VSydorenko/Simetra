import { act } from "@testing-library/react"
import { useMemo, useState } from "react"
import type { DocumentBody, DocumentKind } from "simetra/model"
import { key } from "../../../data/store/__tests__/core-support"
import type { ChosenDocumentChoice } from "../chosen-document"
import { OBJECT } from "./documents.support"
import { EPOCH } from "./port.support"

/**
 * Збережений вибір, який веде тест: прочитане — його, а запис відповіді не
 * дістає, тож зміни екрана вважають себе незаписаними й лягають на кожне
 * прочитане тіло наново. `useChoice` кличе один компонент.
 */
export function drivenChoice<K extends DocumentKind>(first: object) {
  type Choice = Extract<ChosenDocumentChoice<K>, { available: true }>
  type Body = DocumentBody<K>
  const written: Body[] = []
  let show: (body: Body) => void
  const useChoice = (): Choice => {
    const [{ body, version }, setRead] = useState({
      body: first as Body,
      version: 1,
    })
    show = (next) => setRead({ body: next, version: version + 1 })
    const current = useMemo<Choice["current"]>(
      () => ({
        state: "ready",
        id: key(500),
        base: { version, versionEpoch: EPOCH, bodySeen: true },
        body,
      }),
      [body, version]
    )
    const [actions] = useState<Pick<Choice, "set" | "clear">>(() => ({
      set: (next) => {
        written.push(next)
        return new Promise(() => {})
      },
      clear: () => new Promise(() => {}),
    }))
    return { available: true, object: OBJECT, current, ...actions } as Choice
  }
  return {
    useChoice,
    written,
    read: (body: object) => act(async () => show(body as Body)),
  }
}
