import { SUPABASE_NAMES } from "simetra/model"

/**
 * Функції сесії Supabase (`sql.provider-function-foreign`, спека маршруту
 * §5.5): прийнятий SQL їх кличе, а база застосунку їх не має.
 */
export const FOREIGN_SESSION_FUNCTIONS: ReadonlySet<string> = new Set(
  SUPABASE_NAMES.sessionFunctions
)
