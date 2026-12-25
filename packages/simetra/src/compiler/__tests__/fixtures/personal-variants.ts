import { uuid } from "../helpers"

export const VARIANTS_FILE =
  "catalogs/PersonalVariants/PersonalVariants.meta.json"
export const VARIANTS_ID = uuid(6500)
export const VARIANTS_TABLE = "personal_variants"
export const VARIANTS = { kind: "Catalog", name: "PersonalVariants" }

/** Довідник ролі `personalVariants` у найменшій чинній формі. */
export const personalVariants = (overrides: Record<string, unknown> = {}) => ({
  id: VARIANTS_ID,
  physicalName: VARIANTS_TABLE,
  kindLabel: VARIANTS_TABLE,
  role: "personalVariants",
  scope: "none",
  ...VARIANTS,
  ...overrides,
})
