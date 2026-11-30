import { describe, expect, it } from "vitest"
import { applyChanges, deleteElement, renameElement } from "simetra/compiler"
import {
  ANNOUNCEMENT_FILE,
  PROJECT_FILE,
  REGION_FILE,
  ROLE_FILE,
  compileRights,
  grant,
  objects,
  withRoles,
} from "./fixtures/rights"
import { uuid } from "./helpers"

// Announcement — `authenticated`, Region — `anon`: гість бачить `anon` і без
// самореєстрації, тож у переліку лише перший. Роль Everyone — рівня everyUser.
function layers(
  selfSignUp: boolean,
  regionPublicRead: unknown = "anon",
  accepted?: unknown
) {
  return withRoles(
    {
      [PROJECT_FILE]: selfSignUp
        ? {
            selfSignUp: true,
            ...(accepted === undefined ? {} : { selfSignUpAccepted: accepted }),
          }
        : {},
      [ANNOUNCEMENT_FILE]: {
        trackAuthor: true,
        ownership: ["createdBy"],
        publicRead: "authenticated",
      },
      [REGION_FILE]: { scope: "none", publicRead: regionPublicRead },
    },
    {
      [ROLE_FILE("Everyone")]: {
        grants: [grant(objects(["Document", "Announcement"]), ["read"], "own")],
      },
    }
  )
}

async function selfSignUpDiagnostics(
  selfSignUp: boolean,
  regionPublicRead?: unknown,
  accepted?: unknown
) {
  const result = await compileRights(
    layers(selfSignUp, regionPublicRead, accepted)
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.diagnostics
    .filter((d) => d.code === "project.self-sign-up")
    .map(({ code, severity, file, pointer, params }) => ({
      code,
      severity,
      file,
      pointer,
      params,
    }))
}

describe("self sign-up warning", () => {
  it("lists the authenticated object and the everyUser grants, not the anon object", async () => {
    expect(await selfSignUpDiagnostics(true)).toEqual([
      {
        code: "project.self-sign-up",
        severity: "warning",
        file: PROJECT_FILE,
        pointer: "/selfSignUp",
        params: {
          objects: "Announcement",
          roles: "Everyone: Announcement.read (own)",
        },
      },
    ])
  })

  // Р-D1-13, стик D5: опубліковані рядки умовного `authenticated` відкриті
  // кожному дійсному користувачу, тож самореєстрація відкриває їх будь-кому —
  // роль із контракту дає `publicReadRoleOf` для обох форм.
  it("lists an object with the conditional authenticated publicRead", async () => {
    expect(
      await selfSignUpDiagnostics(true, {
        role: "authenticated",
        published: true,
      })
    ).toEqual([
      {
        code: "project.self-sign-up",
        severity: "warning",
        file: PROJECT_FILE,
        pointer: "/selfSignUp",
        params: {
          objects: "Announcement, Region",
          roles: "Everyone: Announcement.read (own)",
        },
      },
    ])
  })

  it("is silent without selfSignUp", async () => {
    expect(await selfSignUpDiagnostics(false)).toEqual([])
  })

  // Спека публічної частини §5.5: прийняте не повторюється, а нове — знову попереджає й лише ним.
  describe("acceptance", () => {
    const ANNOUNCEMENT = { kind: "Document", name: "Announcement" }
    const REGION = { kind: "Catalog", name: "Region" }
    const EVERYONE = { kind: "Role", name: "Everyone" }
    const ALL = {
      objects: [ANNOUNCEMENT],
      grants: [
        {
          role: EVERYONE,
          object: ANNOUNCEMENT,
          actions: ["read"],
          extent: "own",
        },
      ],
    }
    const warning = (objects: string, roles: string) => [
      {
        code: "project.self-sign-up",
        severity: "warning",
        file: PROJECT_FILE,
        pointer: "/selfSignUp",
        params: { objects, roles },
      },
    ]

    it("is silent when every object and grant is accepted", async () => {
      expect(await selfSignUpDiagnostics(true, undefined, ALL)).toEqual([])
    })

    it.each([
      [
        "an object without its grant",
        { objects: [ANNOUNCEMENT] },
        warning("", "Everyone: Announcement.read (own)"),
      ],
      [
        "a grant without its object",
        { grants: ALL.grants },
        warning("Announcement", ""),
      ],
      [
        "the same action in another extent",
        {
          objects: [ANNOUNCEMENT],
          grants: [{ ...ALL.grants[0], extent: "any" }],
        },
        warning("", "Everyone: Announcement.read (own)"),
      ],
      [
        "another action of the grant",
        {
          objects: [ANNOUNCEMENT],
          grants: [{ ...ALL.grants[0], actions: ["update"] }],
        },
        warning("", "Everyone: Announcement.read (own)"),
      ],
    ])("names only what is not accepted: %s", async (_, accepted, expected) => {
      expect(await selfSignUpDiagnostics(true, undefined, accepted)).toEqual(
        expected
      )
    })

    it("warns again, with the new object only, when the openness grows", async () => {
      expect(
        await selfSignUpDiagnostics(
          true,
          { role: "authenticated", published: true },
          ALL
        )
      ).toEqual(warning("Region", ""))
      expect(
        await selfSignUpDiagnostics(
          true,
          { role: "authenticated", published: true },
          { ...ALL, objects: [ANNOUNCEMENT, REGION] }
        )
      ).toEqual([])
    })

    // Кастомна дія в проєкції — UUID; і перелік, і прийняття — її ім'я.
    it("names and accepts a custom action by its name", async () => {
      const withPin = (accepted?: unknown) =>
        withRoles(
          {
            [PROJECT_FILE]: {
              selfSignUp: true,
              ...(accepted === undefined
                ? {}
                : { selfSignUpAccepted: accepted }),
            },
            [ANNOUNCEMENT_FILE]: {
              trackAuthor: true,
              ownership: ["createdBy"],
              customActions: [{ id: uuid(9901), name: "pin" }],
            },
          },
          {
            [ROLE_FILE("Everyone")]: {
              grants: [
                grant(objects(["Document", "Announcement"]), ["pin"], "own"),
              ],
            },
          }
        )
      const warnings = async (accepted?: unknown) =>
        (await compileRights(withPin(accepted))).diagnostics
          .filter((d) => d.code === "project.self-sign-up")
          .map((d) => d.params)
      expect(await warnings()).toEqual([
        { objects: "", roles: "Everyone: Announcement.pin (own)" },
      ])
      expect(
        await warnings({
          grants: [
            {
              role: EVERYONE,
              object: ANNOUNCEMENT,
              actions: ["pin"],
              extent: "own",
            },
          ],
        })
      ).toEqual([])
      // Ім'я дії в прийнятті — посилання з індексу: `rename` дії його
      // переписує, і прийняття лишається чинним.
      const files = withPin({
        grants: [
          {
            role: EVERYONE,
            object: ANNOUNCEMENT,
            actions: ["pin"],
            extent: "own",
          },
        ],
      })
      const renamed = await renameElement(files, {
        target: { kind: "Document", name: "Announcement", element: ["pin"] },
        newName: "feature",
      })
      expect(renamed.ok).toBe(true)
      const after = await compileRights(applyChanges(files, renamed.changes))
      expect(
        after.diagnostics.filter(
          (d) => d.code === "project.self-sign-up" || d.severity === "error"
        )
      ).toEqual([])
    })

    // Видалення прийнятої цілі не пише нічого, доки запис прийняття є.
    // `TaskComment` і роль `Everyone` інших посилань не мають: відмову дає
    // саме запис прийняття, а `ok: false` — обгортка нічого не пише.
    it.each([
      ["an object", { kind: "Catalog", name: "TaskComment" }],
      ["a role", EVERYONE],
    ])("refuses to delete %s that is accepted", async (_, target) => {
      const files = layers(true, undefined, {
        ...ALL,
        objects: [ANNOUNCEMENT, { kind: "Catalog", name: "TaskComment" }],
      })
      const result = await deleteElement(files, {
        target: target as { kind: "Catalog"; name: string },
      })
      expect(result.ok).toBe(false)
      expect(
        result.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => [d.code, d.file])
      ).toContainEqual(["reference.unresolved", PROJECT_FILE])
    })

    it("an accepted name that is not an object is reference.unresolved", async () => {
      const result = await compileRights(
        layers(true, undefined, {
          objects: [{ kind: "Document", name: "Nope" }],
        })
      )
      expect(
        result.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => [d.code, d.pointer])
      ).toEqual([["reference.unresolved", "/selfSignUpAccepted/objects/0"]])
    })

    // Прийняття — рішення про відкритість, а не про модель бази: хеш знімка,
    // за яким `plan` бачить зміни, від нього не залежить.
    it("does not change the model hash", async () => {
      const hashOf = async (accepted?: unknown) =>
        (await compileRights(layers(true, undefined, accepted))).model!.hash
      expect(await hashOf(ALL)).toBe(await hashOf())
    })

    it("rename rewrites the accepted names", async () => {
      const files = layers(true, undefined, ALL)
      const renamed = await renameElement(files, {
        target: ANNOUNCEMENT as { kind: "Document"; name: string },
        newName: "Notice",
      })
      expect(renamed.ok).toBe(true)
      const result = await compileRights(applyChanges(files, renamed.changes))
      expect(
        result.diagnostics.filter(
          (d) => d.code === "project.self-sign-up" || d.severity === "error"
        )
      ).toEqual([])
    })
  })
})
