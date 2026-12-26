import { z } from "zod"

/**
 * Мови інтерфейсу. Окремим файлом: каталог клієнта читає лише їх, а схема
 * проєкту цілком у браузері зайва.
 */
export const interfaceLocaleSchema = z.enum(["uk", "en"])
