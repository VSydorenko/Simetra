import { TABULAR_LINES_MAX } from "./read"
import { REPORT_PATH_MAX } from "./report"

/*
 * Поле звіту, яке рахує код застосунку: межі й суд, спільні для файлу, запиту
 * й вікна налаштувань.
 */

/** Different fields computed by code that one report may name. */
export const REPORT_COMPUTED_FIELDS_MAX = 4

/** Objects one field computed by code may be asked about in one report. */
// Стільки ж значень бере `in` і рядків віддає одне `ctx.read`: код дістає
// потрібне одним запитом.
export const REPORT_COMPUTED_OBJECTS_MAX = TABULAR_LINES_MAX

/**
 * Names of the path to the object of a field computed by code: the value itself
 * is one more step, so the whole is no longer than any other path.
 */
export const REPORT_COMPUTED_OF_MAX = REPORT_PATH_MAX - 1
