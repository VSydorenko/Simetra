import { uuid } from "../helpers"
import { ANNOUNCEMENT_FILE, type Layer } from "./rights"

const ref = (kind: string, name: string) => ({ kind, name })

export const HOURS_REPORT_ID = uuid(50_820)
export const PLATFORM_REPORT_ID = uuid(50_821)
export const TEAM_REPORT_ID = uuid(50_822)

/** Звіт з одним показником; `n` — перший вільний номер `id` його елементів. */
const report = (
  id: string,
  n: number,
  name: string,
  kindLabel: string,
  scope: string,
  from: { register: string; dimension: string; resource: string }
) => ({
  id,
  kind: "Report",
  name,
  kindLabel,
  scope,
  sources: [
    {
      id: uuid(n),
      name: "source",
      object: ref("AccumulationRegister", from.register),
    },
  ],
  fields: [{ id: uuid(n + 1), name: "key", from: { source: from.dimension } }],
  measures: [
    {
      id: uuid(n + 2),
      name: "closing",
      source: "source",
      resource: from.resource,
      value: "closing",
    },
  ],
  variants: [
    {
      id: uuid(n + 3),
      name: "main",
      period: { named: "thisMonth" },
      rows: [{ groups: [{ field: "key" }] }],
      measures: ["closing"],
    },
  ],
})

const HOURS = { register: "TaskHours", dimension: "region", resource: "hours" }

/** Скоуплений і нескоуплений звіти над регістром домену політик. */
export const rightsReports = (): Layer => ({
  "reports/HoursReport/HoursReport.meta.json": report(
    HOURS_REPORT_ID,
    50_830,
    "HoursReport",
    "hours_report",
    "org",
    HOURS
  ),
  "reports/PlatformReport/PlatformReport.meta.json": report(
    PLATFORM_REPORT_ID,
    50_840,
    "PlatformReport",
    "platform_report",
    "none",
    HOURS
  ),
})

/** Єдиний об'єкт виду скоупу `team` — звіт над нескоупленим регістром. */
export const teamReport = (): Layer => ({
  "reports/TeamReport/TeamReport.meta.json": report(
    TEAM_REPORT_ID,
    50_850,
    "TeamReport",
    "team_report",
    "team",
    { register: "Views", dimension: "page", resource: "views" }
  ),
  [ANNOUNCEMENT_FILE]: {
    registerMovements: [ref("AccumulationRegister", "Views")],
    posting: {
      movements: [
        {
          register: ref("AccumulationRegister", "Views"),
          source: "document",
          movementType: "Receipt",
          fields: { page: "'x'", views: "1" },
        },
      ],
    },
  },
  "accumulation-registers/Views/Views.meta.json": {
    id: uuid(50_860),
    kind: "AccumulationRegister",
    name: "Views",
    physicalName: "views",
    kindLabel: "views",
    scope: "none",
    registerType: "Balance",
    recorderTypes: [ref("Document", "Announcement")],
    dimensions: [
      {
        id: uuid(50_861),
        name: "page",
        physicalName: "page",
        type: "String",
        length: 8,
      },
    ],
    resources: [
      {
        id: uuid(50_862),
        name: "views",
        physicalName: "views",
        type: "Integer",
      },
    ],
  },
})
