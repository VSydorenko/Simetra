import { uuid } from "../helpers"
import {
  ANNOUNCEMENT_FILE,
  ROLE_FILE,
  deny,
  grant,
  grantAll,
  objects,
  role,
  type Layer,
} from "./rights"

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
      parts: [{ rows: [{ groups: [{ field: "key" }] }] }],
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

export const HOURS_REPORT = objects(["Report", "HoursReport"])
export const PLATFORM_REPORT = objects(["Report", "PlatformReport"])

export const REPORT_USER_ID = uuid(50_870)
export const REPORT_ALL_ID = uuid(50_871)
export const REPORT_DENIED_ID = uuid(50_872)
export const REPORT_READER_ID = uuid(50_873)
export const REPORT_SELECTOR_ID = uuid(50_874)
export const PLATFORM_USER_ID = uuid(50_875)
export const PLATFORM_ALL_ID = uuid(50_876)

/**
 * Ролі поверх `rightsReports()`: кожна форма гранту, що дає `use`, і поруч ті,
 * що давати його не сміють. Роль без `use` має інше живе право, тож порожня
 * відповідь про звіт — не наслідок ролі, яка не діє.
 */
export function reportRoles(): Layer {
  const org = { scopeKind: "org" }
  const roles: [string, string, unknown, unknown[]][] = [
    [REPORT_USER_ID, "ReportUser", org, [grant(HOURS_REPORT, ["use"], "any")]],
    [REPORT_ALL_ID, "ReportAll", org, [grantAll("any")]],
    [
      REPORT_DENIED_ID,
      "ReportDenied",
      org,
      [grantAll("any"), deny(HOURS_REPORT, ["use"])],
    ],
    [
      REPORT_READER_ID,
      "ReportReader",
      org,
      [grant({ withAction: "read" }, ["read", "use"], "any")],
    ],
    [
      REPORT_SELECTOR_ID,
      "ReportSelector",
      org,
      [grant({ withAction: "use" }, ["read", "use"], "any")],
    ],
    [
      PLATFORM_USER_ID,
      "PlatformUser",
      "global",
      [grant(PLATFORM_REPORT, ["use"], "any")],
    ],
    [PLATFORM_ALL_ID, "PlatformAll", "global", [grantAll("any")]],
  ]
  return Object.fromEntries(
    roles.map(([id, name, assignedOn, grants]) => [
      ROLE_FILE(name),
      role(id, name, assignedOn, { grants }),
    ])
  )
}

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
