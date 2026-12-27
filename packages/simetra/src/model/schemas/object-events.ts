import { z } from "zod"

/**
 * Closed vocabulary of object events a metadata file may declare. Which events
 * an object has is a fact of its kind (`KindDefinition.events`).
 */
export const OBJECT_EVENTS = ["filling"] as const

export type ObjectEventName = (typeof OBJECT_EVENTS)[number]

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
