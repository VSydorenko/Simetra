import { describeViewWritePath } from "./view-write-path.support"

/**
 * Доказ на стеку postgres: запис крізь подання без
 * `security_invoker` обминає RLS таблиці виду для ролі запиту, з ним —
 * `42501`. Тіло — `view-write-path.support.ts`.
 */
describeViewWritePath()
