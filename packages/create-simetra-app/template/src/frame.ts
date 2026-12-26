import { defineFrame } from "simetra/shell"
import type { InterfaceCodeNames } from "../generated/interface-names"
import { clientCatalog } from "./app"
import { FRAME } from "./demo-config"

/** Рамка застосунку: розділи меню — підсистеми метаданих. */
export const frame = defineFrame<InterfaceCodeNames>(clientCatalog, FRAME)
