import { createElement, type ReactElement } from "react"
import { useCan } from "simetra/data/react"
import type { ChoiceProblem } from "../list/list-choice"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { RefusalText } from "../refusal"
import { UnreadableText } from "../settings/unreadable-text"

/** Why the choice of columns is not in force or not saved. */
export function ChoiceNotice({
  store,
  problem,
  id,
}: {
  /** The object that keeps the choice: the right is asked for it. */
  store: string
  problem: ChoiceProblem | undefined
  /** The id of the words; without it they repeat what stands over the table. */
  id?: string
}): ReactElement | null {
  const { message } = useTexts()
  // Гість публічного списку вибору не має, і база відмовляє йому в читанні: це
  // не збій, про який треба казати. Доки права невідомі, теж мовчимо.
  const can = useCan("create", store)
  if (problem === undefined || can === "denied" || can === "awaiting-snapshot")
    return null
  const action = (label: string, onClick: () => void) =>
    createElement(Button, { onClick }, label)
  const reload = () =>
    action(message("action.reloadPage"), () => window.location.reload())
  const retry = (run: (() => void) | undefined) =>
    run === undefined ? null : action(message("action.retry"), run)
  const [text, actions] = (() => {
    switch (problem.kind) {
      case "damaged":
        return [
          createElement(UnreadableText, { reason: "damaged" }),
          action(message("columns.usual"), problem.reset),
        ]
      case "format-unknown":
        return [
          createElement(UnreadableText, { reason: "format-unknown" }),
          reload(),
        ]
      case "not-read":
        return [
          createElement(RefusalText, { error: problem.error }),
          retry(problem.retry),
        ]
      case "not-saved":
        return [
          [
            message("columns.notSaved"),
            " ",
            createElement(RefusalText, { key: "why", error: problem.error }),
          ],
          // Поверх новішого формату стара вкладка не запише й удруге.
          problem.error.code === "command.stale-client"
            ? reload()
            : retry(problem.retry),
        ]
    }
  })()
  return createElement(
    "div",
    {
      "data-region": id === undefined ? undefined : "columns-problem",
      className: "simetra-list__problem",
    },
    createElement(
      Notice,
      { tone: "warning", actions },
      // Повтор мовчить: диктор уже почув слова над таблицею.
      createElement(
        "span",
        { id, role: id === undefined ? undefined : "status" },
        text
      )
    )
  )
}
