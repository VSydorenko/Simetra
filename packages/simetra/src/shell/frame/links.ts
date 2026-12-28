import { createLink } from "@tanstack/react-router"
import {
  createElement,
  useId,
  type ComponentProps,
  type ReactElement,
} from "react"
import type {
  Section,
  SectionObject,
  SectionRegister,
  SectionReport,
} from "./hooks"

/*
 * Посилання роутера, але активність каже рамка: `Link` ставить
 * `aria-current="page"` і на картці, адреса якої лежить під адресою списку.
 */
const Anchor = ({
  current,
  ...props
}: ComponentProps<"a"> & { current?: "page" | "true" | undefined }) =>
  createElement("a", {
    ...props,
    // `disabled` ставить роутер кожному власному елементу; в `<a>` його немає.
    ...{ disabled: undefined },
    "aria-current": current,
  })

const RouterAnchor = createLink(Anchor)

/** Шлях — рядок дерева застосунку: його типів T6 не знає (`navigation.ts`). */
export function FrameLink(
  props: ComponentProps<typeof Anchor> & {
    to: string
    search?: object | undefined
    [data: `data-${string}`]: string | undefined
  }
) {
  return createElement(RouterAnchor, props as never)
}

function SectionItem({
  item,
}: {
  item: SectionObject | SectionRegister | SectionReport
}) {
  return createElement(
    "li",
    null,
    createElement(
      FrameLink,
      {
        to: item.to,
        search: item.type === "report" ? item.search : undefined,
        className: "simetra-frame-item",
        current: item.current,
        "data-object": item.object,
        // Згорнуте меню показує лише іконку.
        title: item.title,
      },
      createElement(item.icon, { size: 16, "aria-hidden": true }),
      createElement("span", null, item.title)
    )
  )
}

function Items(props: { id: string; items: Section["items"] }): ReactElement {
  return createElement(
    "ul",
    {
      "aria-labelledby": props.id,
      className: "simetra-frame-section__items",
    },
    // Ключ — місце: той самий об'єкт може стояти в розділі двічі.
    props.items.map((item, place) =>
      item.type === "subsystem"
        ? createElement(NestedSection, { key: place, section: item })
        : createElement(SectionItem, { key: place, item })
    )
  )
}

function NestedSection({ section }: { section: Section }) {
  const id = useId()
  return createElement(
    "li",
    { className: "simetra-frame-section__nested" },
    createElement(
      "span",
      { id, className: "simetra-frame-section__name" },
      section.title
    ),
    createElement(Items, { id, items: section.items })
  )
}

/** Розділ із назвою й посиланнями: одна розмітка для меню й головної. */
export function SectionList(props: { section: Section; heading: "h2" | "p" }) {
  const { section, heading } = props
  const id = useId()
  return createElement(
    "div",
    { className: "simetra-frame-section" },
    createElement(
      heading,
      { id, className: "simetra-frame-section__title" },
      section.title
    ),
    createElement(Items, { id, items: section.items })
  )
}
