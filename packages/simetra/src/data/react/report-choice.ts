import {
  reportLookSchema,
  reportOwnVariantSchema,
  reportSettingsSchema,
} from "simetra/model"
import type { ReportChoice } from "../store/report-store"

/*
 * Окремо від сховища: код сховища звітів є в `simetra/data`, а це читання — лише в
 * `simetra/data/react`. Разом їх обидва входи тягли б спільною частиною збірки.
 */

/**
 * A choice kept outside the runtime — on the device or in the state of a move;
 * `undefined` — its settings are of no known form. What is only beside them is
 * dropped alone. Whether the report still has what is named, the store judges.
 */
export function readReportChoice(value: unknown): ReportChoice | undefined {
  const {
    settings,
    off,
    look,
    own: of,
  } = (value ?? {}) as Record<string, unknown>
  const own = reportSettingsSchema.safeParse(settings)
  if (!own.success) return undefined
  // Вимкнені відбори судить та сама схема: форма в них однакова.
  const aside = reportSettingsSchema.safeParse({ ...own.data, filters: off })
  const filters = aside.success ? aside.data.filters : undefined
  const variant = reportOwnVariantSchema.safeParse(of)
  const seen = look === undefined ? undefined : reportLookSchema.safeParse(look)
  return {
    settings: own.data,
    ...(filters === undefined ? {} : { off: filters }),
    ...(seen?.success ? { look: seen.data } : {}),
    ...(variant.success ? { own: variant.data } : {}),
  }
}
