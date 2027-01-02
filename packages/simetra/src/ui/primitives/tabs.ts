import { Tabs as BaseTabs } from "@base-ui/react/tabs"
import { createElement, type ReactElement, type ReactNode } from "react"

export interface TabItem {
  readonly id: string
  readonly title: string
  /** Why the tab needs the person: a dot on it, and the words for a reader. */
  readonly mark?: string | undefined
  /** How much waits on the tab, in words beside the title. */
  readonly note?: string | undefined
  /** How much is set on the tab: a number beside the title and words for a reader. */
  readonly count?:
    { readonly shown: string; readonly words: string } | undefined
  /**
   * The content lives only while the tab is open. Without it a closed tab stays
   * in the DOM: a half-typed date and a text not yet chosen live in the field.
   */
  readonly whileOpen?: boolean
  readonly content: ReactNode
}

export interface TabsProps {
  /** The accessible name of the strip. */
  label: string
  /** The first one is open while `value` names none of them. */
  items: readonly TabItem[]
  value: string
  onChange(this: void, id: string): void
}

/**
 * The parts of one screen under a strip of tabs; the open tab is the state of
 * the owner. One tab has no strip. Not exported from `simetra/ui`.
 */
export function Tabs(props: TabsProps): ReactElement {
  const { label, items, onChange } = props
  const value = items.some(({ id }) => id === props.value)
    ? props.value
    : items[0]?.id
  const alone = items.length < 2
  return createElement(
    BaseTabs.Root,
    {
      value: value ?? null,
      onValueChange: (next: unknown) => {
        // Зниклу вкладку Base UI міняє сам і кличе з `null`: відкриту вже
        // вибрано вище.
        if (typeof next === "string") onChange(next)
      },
    },
    alone
      ? null
      : createElement(
          BaseTabs.List,
          {
            key: "strip",
            className: "simetra-tabs__strip",
            "aria-label": label,
          },
          items.map(({ id, title, mark, note, count }) =>
            createElement(
              BaseTabs.Tab,
              {
                key: id,
                value: id,
                className: "simetra-tabs__tab",
                ...{ "data-tab": id, "data-marked": mark && "" },
              },
              title,
              mark === undefined
                ? null
                : createElement(
                    "span",
                    { className: "simetra-hidden-text" },
                    `, ${mark}${note === undefined ? "" : ", "}`
                  ),
              note === undefined
                ? null
                : createElement(
                    "span",
                    { className: "simetra-tabs__note" },
                    note
                  ),
              count === undefined
                ? null
                : createElement(
                    "span",
                    { className: "simetra-tabs__count" },
                    createElement("span", { "aria-hidden": true }, count.shown),
                    createElement(
                      "span",
                      { className: "simetra-hidden-text" },
                      `, ${count.words}`
                    )
                  )
            )
          )
        ),
    items.map(({ id, whileOpen = false, content }) =>
      createElement(
        BaseTabs.Panel,
        {
          // Той самий елемент з іншими вкладками чи без смуги: монтування
          // наново губило б недописане в полі.
          key: `panel:${id}`,
          className: "simetra-tabs__panel",
          value: id,
          keepMounted: !whileOpen,
          // Base UI ховає закриту панель кадром пізніше: на мить стояли б обидві.
          hidden: id !== value,
          // У самій панелі робити нічого: `Tab` веде одразу в її поля.
          tabIndex: undefined,
          ...(alone ? { role: undefined, "aria-labelledby": undefined } : {}),
        },
        content
      )
    )
  )
}
