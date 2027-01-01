import { createFileRoute } from "@tanstack/react-router"
import { ListHost } from "simetra/ui"

/** Сторінка застосунку з двома таблицями, довша за екран. */
export const Route = createFileRoute("/two-lists")({
  component: () => (
    <>
      <ListHost object="Catalog.Product" />
      <ListHost object="Catalog.Client" />
    </>
  ),
})
