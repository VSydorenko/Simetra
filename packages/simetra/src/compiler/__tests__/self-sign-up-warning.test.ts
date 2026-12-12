import { describe, expect, it } from "vitest"
import {
  applyChanges,
  compile,
  deleteElement,
  explainObject,
  renameElement,
  type CompileResult,
} from "simetra/compiler"
import {
  ANNOUNCEMENT_FILE,
  PROJECT_FILE,
  REGION_FILE,
  ROLE_FILE,
  compileRights,
  grant,
  objects,
  role,
  unscopedDimension,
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
          objects: "Announcement, Region (published)",
          roles: "Everyone: Announcement.read (own)",
        },
      },
    ])
  })

  it("is silent without selfSignUp", async () => {
    expect(await selfSignUpDiagnostics(false)).toEqual([])
  })

  // Спека публічної частини §5.5: прийняте не повторюється, а нове — знову
  // попереджає й лише ним.
  describe("acceptance", () => {
    const ANNOUNCEMENT = { kind: "Document", name: "Announcement" }
    const REGION = { kind: "Catalog", name: "Region" }
    const EVERYONE = { kind: "Role", name: "Everyone" }
    const READ_OWN = {
      role: EVERYONE,
      object: ANNOUNCEMENT,
      actions: ["read"],
      extent: "own",
    }
    const ALL = { objects: [{ object: ANNOUNCEMENT }], grants: [READ_OWN] }
    const CONDITIONAL = { role: "authenticated", published: true }
    const warning = (objects: string, roles: string) => [
      {
        code: "project.self-sign-up",
        severity: "warning",
        file: PROJECT_FILE,
        pointer: "/selfSignUp",
        params: { objects, roles },
      },
    ]
    const brief = (result: CompileResult) =>
      result.diagnostics
        .filter((d) => d.severity === "error" || d.code.startsWith("project."))
        .map((d) => [d.code, d.pointer, d.params])

    it("is silent when every object and grant is accepted", async () => {
      expect(await selfSignUpDiagnostics(true, undefined, ALL)).toEqual([])
    })

    it.each([
      [
        "an object without its grant",
        { objects: ALL.objects },
        warning("", "Everyone: Announcement.read (own)"),
      ],
      [
        "a grant without its object",
        { grants: ALL.grants },
        warning("Announcement", ""),
      ],
      [
        "the same action in another extent",
        { objects: ALL.objects, grants: [{ ...READ_OWN, extent: "any" }] },
        warning("", "Everyone: Announcement.read (own)"),
      ],
      [
        "another action of the grant",
        {
          objects: ALL.objects,
          grants: [{ ...READ_OWN, actions: ["update"] }],
        },
        warning("", "Everyone: Announcement.read (own)"),
      ],
    ])("names only what is not accepted: %s", async (_, accepted, expected) => {
      expect(await selfSignUpDiagnostics(true, undefined, accepted)).toEqual(
        expected
      )
    })

    it("warns again, with the new object only, when the openness grows", async () => {
      expect(await selfSignUpDiagnostics(true, CONDITIONAL, ALL)).toEqual(
        warning("Region (published)", "")
      )
      expect(
        await selfSignUpDiagnostics(true, CONDITIONAL, {
          ...ALL,
          objects: [...ALL.objects, { object: REGION, published: true }],
        })
      ).toEqual([])
    })

    // Зняття умови публікації — нова відкритість: прийняті опубліковані рядки
    // не покривають усіх; прийняті всі рядки покривають і умовну форму.
    it("warns again when the conditional publicRead becomes unconditional", async () => {
      const published = {
        ...ALL,
        objects: [...ALL.objects, { object: REGION, published: true }],
      }
      expect(
        await selfSignUpDiagnostics(true, "authenticated", published)
      ).toEqual(warning("Region", ""))
      expect(
        await selfSignUpDiagnostics(true, CONDITIONAL, {
          ...ALL,
          objects: [...ALL.objects, { object: REGION }],
        })
      ).toEqual([])
    })

    // Запис без відкритості, яку він покриває, мовчки прийняв би її повернення:
    // попередження називає запис, і автор його прибирає (рішення архітекторки).
    describe("a stale entry", () => {
      const withoutGrant = (accepted: unknown) =>
        withRoles(
          {
            [PROJECT_FILE]: { selfSignUp: true, selfSignUpAccepted: accepted },
            [ANNOUNCEMENT_FILE]: {
              trackAuthor: true,
              ownership: ["createdBy"],
              publicRead: "authenticated",
            },
          },
          { [ROLE_FILE("Everyone")]: { grants: [] } }
        )
      const signUp = async (files: Map<string, string>) =>
        brief(await compileRights(files))

      it("warns about a grant entry once the grant is gone, and the openness warns again when it returns", async () => {
        expect(await signUp(withoutGrant(ALL))).toEqual([
          [
            "project.self-sign-up-stale",
            "/selfSignUpAccepted/grants/0",
            { entry: "Everyone: Announcement.read (own)" },
          ],
        ])
        // Автор прибрав застарілий запис, грант повернувся: відкритість знову
        // неприйнята, а прийнята повторно — ні попередження, ні застарілості.
        const entryRemoved = { objects: ALL.objects }
        expect(await signUp(layers(true, undefined, entryRemoved))).toEqual([
          [
            "project.self-sign-up",
            "/selfSignUp",
            { objects: "", roles: "Everyone: Announcement.read (own)" },
          ],
        ])
        expect(await signUp(layers(true, undefined, ALL))).toEqual([])
      })

      it.each([
        [
          "an object without publicRead authenticated",
          { object: REGION },
          "Region",
        ],
        [
          "the published rows of an object open in full",
          { object: ANNOUNCEMENT, published: true },
          "Announcement (published)",
        ],
      ])("warns about %s", async (_, entry, name) => {
        expect(
          await signUp(
            layers(true, undefined, {
              ...ALL,
              objects: [...ALL.objects, entry],
            })
          )
        ).toEqual([
          [
            "project.self-sign-up-stale",
            "/selfSignUpAccepted/objects/1",
            { entry: name },
          ],
        ])
      })

      it("is reported without selfSignUp too", async () => {
        expect(await signUp(layers(false, undefined, undefined))).toEqual([])
        const files = withRoles(
          {
            [PROJECT_FILE]: {
              selfSignUpAccepted: { objects: [{ object: REGION }] },
            },
          },
          {}
        )
        expect(await signUp(files)).toEqual([
          [
            "project.self-sign-up-stale",
            "/selfSignUpAccepted/objects/0",
            { entry: "Region" },
          ],
        ])
      })
    })

    it.each([
      [
        "an unknown object",
        { objects: [{ object: { kind: "Document", name: "Nope" } }] },
        [
          [
            "reference.unresolved",
            "/selfSignUpAccepted/objects/0/object",
            { kind: "Document", name: "Nope" },
          ],
        ],
      ],
      [
        "an unknown action",
        { grants: [{ ...READ_OWN, actions: ["pin"] }] },
        [
          [
            "rights.action-unknown",
            "/selfSignUpAccepted/grants/0/actions/0",
            { action: "pin", object: "Announcement" },
          ],
        ],
      ],
      [
        "an unknown dimension",
        { grants: [{ ...READ_OWN, extent: { dimension: "nope" } }] },
        [
          [
            "rights.dimension-unknown",
            "/selfSignUpAccepted/grants/0/extent/dimension",
            { dimension: "nope" },
          ],
        ],
      ],
      [
        "a role that is not a role of every user",
        { grants: [{ ...READ_OWN, role: ANNOUNCEMENT }] },
        [
          [
            "project.self-sign-up-role",
            "/selfSignUpAccepted/grants/0/role",
            { kind: "Document", name: "Announcement" },
          ],
        ],
      ],
    ])("reports %s in an entry", async (_, accepted, expected) => {
      const result = await compileRights(layers(true, undefined, accepted))
      expect(
        brief(result).filter(([code]) => code !== "project.self-sign-up")
      ).toEqual(expected)
    })

    // Прийняття — рішення про відкритість, а не про модель бази: хеш знімка,
    // за яким `plan` бачить зміни, від нього не залежить.
    it("does not change the model hash", async () => {
      const hashOf = async (accepted?: unknown) =>
        (await compileRights(layers(true, undefined, accepted))).model!.hash
      expect(await hashOf(ALL)).toBe(await hashOf())
    })

    it.each([
      [ANNOUNCEMENT, "Notice"],
      [EVERYONE, "Anyone"],
    ])("rename of %j rewrites the accepted names", async (target, newName) => {
      const files = layers(true, undefined, ALL)
      const renamed = await renameElement(files, {
        target: target as { kind: "Document"; name: string },
        newName,
      })
      expect(renamed.ok).toBe(true)
      const result = await compileRights(applyChanges(files, renamed.changes))
      expect(brief(result)).toEqual([])
    })

    // `TaskComment` і роль `Everyone` інших посилань не мають: відмову дає
    // саме запис прийняття.
    it.each([
      ["an object", { kind: "Catalog", name: "TaskComment" }],
      ["a role", EVERYONE],
    ])("refuses to delete %s that is accepted", async (_, target) => {
      const files = layers(true, undefined, {
        ...ALL,
        objects: [
          ...ALL.objects,
          { object: { kind: "Catalog", name: "TaskComment" } },
        ],
      })
      const result = await deleteElement(files, {
        target: target as { kind: "Catalog"; name: string },
      })
      expect(result.ok).toBe(false)
      expect(result.changes).toEqual([])
      expect(
        result.diagnostics.map((d) => [d.code, d.file, d.params?.role])
      ).toContainEqual([
        "operation.delete-referenced",
        PROJECT_FILE,
        "selfSignUp.accepted",
      ])
    })

    it("explain names the acceptance among the references of the object", async () => {
      const result = await compileRights(layers(true, undefined, ALL))
      const explained = explainObject(result.model!, ANNOUNCEMENT as never)
      expect(explained!.referencedBy).toContainEqual({
        file: PROJECT_FILE,
        pointer: "/selfSignUpAccepted/objects/0/object",
        role: "selfSignUp.accepted",
      })
    })

    // Кастомна дія в проєкції — UUID; і перелік, і прийняття — її ім'я.
    describe("a custom action", () => {
      const PIN = { ...READ_OWN, actions: ["pin"] }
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

      it("is named and accepted by its name", async () => {
        const warnings = async (accepted?: unknown) =>
          (await compileRights(withPin(accepted))).diagnostics
            .filter((d) => d.code === "project.self-sign-up")
            .map((d) => d.params)
        expect(await warnings()).toEqual([
          { objects: "", roles: "Everyone: Announcement.pin (own)" },
        ])
        expect(await warnings({ grants: [PIN] })).toEqual([])
      })

      it("rename rewrites the accepted action", async () => {
        const files = withPin({ grants: [PIN] })
        const renamed = await renameElement(files, {
          target: { kind: "Document", name: "Announcement", element: ["pin"] },
          newName: "feature",
        })
        expect(renamed.ok).toBe(true)
        const after = await compileRights(applyChanges(files, renamed.changes))
        expect(brief(after)).toEqual([])
      })

      it("delete of the accepted action is refused", async () => {
        // Грант ролі теж називає дію: лишаємо тільки запис прийняття.
        const files = withPin({ grants: [PIN] })
        const roleFile = JSON.parse(files.get(ROLE_FILE("Everyone"))!) as {
          grants: unknown[]
        }
        files.set(
          ROLE_FILE("Everyone"),
          JSON.stringify({
            ...roleFile,
            grants: [
              grant(objects(["Document", "Announcement"]), ["read"], "own"),
            ],
          })
        )
        const result = await deleteElement(files, {
          target: { kind: "Document", name: "Announcement", element: ["pin"] },
        })
        expect(result.ok).toBe(false)
        expect(
          result.diagnostics.map((d) => [d.code, d.file, d.pointer])
        ).toEqual([
          [
            "operation.delete-referenced",
            PROJECT_FILE,
            "/selfSignUpAccepted/grants/0/actions/0",
          ],
        ])
      })
    })

    // Обсяг-вимір: грант ролі `everyUser` з виміром `region` однотенантного
    // `Task`; вимір у прийнятті — посилання на елемент проєкту.
    describe("a dimension extent", () => {
      const TASK = { kind: "Document", name: "Task" }
      const READER = { kind: "Role", name: "Reader" }
      const BY_REGION = {
        role: READER,
        object: TASK,
        actions: ["read"],
        extent: { dimension: "region" },
      }
      function dimensionFiles(accepted?: unknown): Map<string, string> {
        const files = unscopedDimension()
        const project = JSON.parse(files.get(PROJECT_FILE)!) as object
        files.set(
          PROJECT_FILE,
          JSON.stringify({
            ...project,
            selfSignUp: true,
            ...(accepted === undefined ? {} : { selfSignUpAccepted: accepted }),
          })
        )
        files.set(
          ROLE_FILE("Reader"),
          JSON.stringify(
            role(uuid(9950), "Reader", "everyUser", {
              grants: [
                grant(objects(["Document", "Task"]), ["read"], {
                  dimension: "region",
                }),
              ],
            })
          )
        )
        return files
      }
      const signUp = async (files: Map<string, string>) =>
        brief(await compile(files))

      it("is named by the dimension and accepted with it", async () => {
        expect(await signUp(dimensionFiles())).toEqual([
          [
            "project.self-sign-up",
            "/selfSignUp",
            { objects: "", roles: "Reader: Task.read (region)" },
          ],
        ])
        expect(await signUp(dimensionFiles({ grants: [BY_REGION] }))).toEqual(
          []
        )
      })

      it("rename of the dimension rewrites the acceptance", async () => {
        const files = dimensionFiles({ grants: [BY_REGION] })
        const renamed = await renameElement(files, {
          target: { kind: "Project", element: ["region"] },
          newName: "area",
        })
        expect(renamed.ok).toBe(true)
        expect(await signUp(applyChanges(files, renamed.changes))).toEqual([])
      })

      it("delete of the dimension is refused while it is accepted", async () => {
        const files = dimensionFiles({ grants: [BY_REGION] })
        const result = await deleteElement(files, {
          target: { kind: "Project", element: ["region"] },
        })
        expect(result.ok).toBe(false)
        expect(
          result.diagnostics.map((d) => [d.code, d.file, d.pointer])
        ).toContainEqual([
          "operation.delete-referenced",
          PROJECT_FILE,
          "/selfSignUpAccepted/grants/0/extent/dimension",
        ])
      })
    })
  })
})
