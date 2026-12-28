import { z } from "zod"
import { metadataRefSchema } from "./metadata-ref"

/**
 * Closed vocabulary of object events a metadata file may declare. A kind takes
 * events when its schema has the `events` key.
 */
export const OBJECT_EVENTS = ["filling"] as const

/**
 * Оголошення подій об'єкта (спека життєвого циклу §5.5). Власного `id` запис не
 * має: подія — слово словника, а не елемент, який перейменовують.
 */
export const objectEventSchema = z.strictObject({
  event: z.enum(OBJECT_EVENTS).meta({
    description: "Event the object module handles.",
  }),
  whenChanged: z.array(z.string().min(1)).min(1).optional().meta({
    description:
      "Only for filling: attributes whose change asks for filling, as a header attribute name or <tabularSection>.<attribute>.",
  }),
})

export type ObjectEvent = z.infer<typeof objectEventSchema>

/**
 * Без типового значення: порожній список, доданий кожному об'єктові, змінив би
 * хеш знімка проєктів, що подій не мають.
 */
export const objectEventsSchema = z.array(objectEventSchema).optional().meta({
  description:
    "Events the object module (<Name>.module.ts) handles, each at most once.",
})

/**
 * З чого створюють об'єкт (спека життєвого циклу §5.5). Без типового значення, як
 * `events`: порожній список змінив би хеш знімка решти проєктів.
 */
export const basedOnSchema = z.array(metadataRefSchema).min(1).optional().meta({
  description:
    "Catalogs and documents a new object may be created from, each at most once; the filling event of the object module gets the chosen row as source. The card of the source offers the command.",
})
