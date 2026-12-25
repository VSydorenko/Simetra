import type { CatalogEntry, CatalogEntryAttribute } from "simetra/model"
import {
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { S, key, org, postedTask, task } from "./core-support"

/*
 * Два каталоги одного застосунку (#1467): сервер уже знає нові мітку й тип
 * цілі пари, а клієнт завантажив каталог до оновлення. Хеш ядра в них той
 * самий, як і в справжньому оновленні, тож позначки «застарілий клієнт» немає.
 */

const OPEN = { name: "Open", label: "open" }
const CLOSED = { name: "Closed", label: "closed" }
const NEW = { name: "Fresh", label: "fresh" }

/** The state columns of a posted object. */
const FLAGS = postedTask.attributes.filter((a) =>
  ["posted", "deletionMark"].includes(a.name)
)

const attributes = (newer: boolean): CatalogEntryAttribute[] => {
  const enumValues = newer ? [OPEN, CLOSED, NEW] : [OPEN, CLOSED]
  const project = {
    object: { kind: "Catalog" as const, name: "Project" },
    label: "project",
  }
  const region = {
    object: { kind: "Catalog" as const, name: "Region" },
    label: "region",
  }
  return [
    catalogEntryAttribute({
      name: "status",
      column: "status",
      type: "Ref",
      enumValues,
    }),
    catalogEntryAttribute({
      name: "subject",
      column: "subject_id",
      type: "Ref",
      pair: {
        typeColumn: "subject_type",
        targets: newer ? [project, region] : [project],
      },
    }),
    catalogEntryAttribute({
      name: "labels",
      column: "labels",
      type: "Ref",
      array: true,
      enumValues,
    }),
  ]
}

const objectsOf = (newer: boolean): CatalogEntry[] => {
  const known = attributes(newer)
  const status = known[0]!
  const names = new Set(known.map((a) => a.name))
  return [
    {
      ...postedTask,
      attributes: [
        ...task.attributes.filter((a) => !names.has(a.name)),
        ...known,
        { ...status, name: "stage", column: "stage", load: "lazy" as const },
        // Ім'я з прототипу: успадковане `constructor` — не прислане значення.
        { ...status, name: "constructor", column: "constructor_status" },
        ...FLAGS,
      ],
      tabularSections: [catalogEntrySection({ attributes: [status] })],
    },
    { ...org, attributes: known },
  ]
}

/** The catalog of the server after the update. */
export const NEW_OBJECTS = objectsOf(true)
/** The catalog the client loaded before the update. */
export const OLD_OBJECTS = objectsOf(false)

const ID = key(700)

/** A value both catalogs know, per form of an unknown value. */
export const KNOWN = {
  status: "Open",
  subject: { type: "Catalog.Project", id: ID },
  labels: ["Open"],
  stage: "Open",
} as const

/** A value only {@link NEW_OBJECTS} knows, for the same fields. */
export const UNKNOWN = {
  status: "Fresh",
  subject: { type: "Catalog.Region", id: ID },
  labels: ["Open", "Fresh"],
  stage: "Fresh",
} as const

export type UnknownField = keyof typeof UNKNOWN

/** A task with every field in a value the client knows. */
export const knownTask = (n: number) => ({
  ref: key(n),
  org: S,
  title: `t${n}`,
  notes: `body ${n}`,
  constructor: "Open",
  posted: false,
  deletionMark: false,
  ...KNOWN,
})
