import { describe, expect, it } from "vitest"
import {
  COMMENT_FILE,
  PROJECT_CATALOG_FILE,
  PROJECT_ID,
  PROJECT_LEAD_ID,
  ROLE_FILE,
  TASK_FILE,
  TASK_ID,
  catalog,
  compileRights,
  grantAll,
  refAttribute,
  rightsFiles,
  withRoles,
} from "./fixtures/rights"
import { uuid } from "./helpers"

type Files = ReturnType<typeof rightsFiles>

function errors(result: Awaited<ReturnType<typeof compileRights>>) {
  return result.diagnostics.filter((d) => d.severity === "error")
}

async function contractOf(files: Files, objectId: string) {
  const result = await compileRights(files)
  expect(errors(result)).toEqual([])
  return result.model!.contracts.rights.find((c) => c.objectId === objectId)!
}

async function codes(files: Files) {
  return errors(await compileRights(files)).map((d) => [d.code, d.pointer])
}

const ref = (kind: string, name: string) => ({ kind, name })

const CONTAINER = { [PROJECT_CATALOG_FILE]: { rightsContainer: true } }

const COMMENT_ID = uuid(6050)
const REPLY_ID = uuid(6075)
const REPLY_FILE = "catalogs/TaskReply/TaskReply.meta.json"

/** Відповідь на коментар, прив'язана до нього: рівень 3 ланцюжка. */
const reply = () =>
  catalog(REPLY_ID, "TaskReply", "task_reply", {
    containerBinding: "comment",
    attributes: [
      refAttribute(
        6076,
        "comment",
        "comment_id",
        ref("Catalog", "TaskComment")
      ),
    ],
  })

/** Ланцюжок Project (контейнер) ← Task ← TaskComment ← TaskReply. */
const CHAIN = {
  [TASK_FILE]: { containerBinding: "project" },
  [COMMENT_FILE]: { containerBinding: "task" },
  [REPLY_FILE]: reply(),
}

describe("rights container", () => {
  it("binds a document to a container catalog", async () => {
    const files = rightsFiles({
      ...CONTAINER,
      [TASK_FILE]: { containerBinding: "project" },
    })
    const task = await contractOf(files, TASK_ID)
    expect(task.binding).toEqual({
      containerId: PROJECT_ID,
      carrier: { column: "project_id", value: "project_id" },
    })
    expect(task.container).toBeUndefined()
    const project = await contractOf(files, PROJECT_ID)
    expect(project.container).toBe(true)
    expect(project.binding).toBeUndefined()
  })

  it("binds through a chain", async () => {
    const comment = await contractOf(
      rightsFiles({
        ...CONTAINER,
        [TASK_FILE]: { containerBinding: "project" },
        [COMMENT_FILE]: { containerBinding: "task" },
      }),
      COMMENT_ID
    )
    expect(comment.binding).toEqual({
      containerId: PROJECT_ID,
      carrier: {
        column: "task_id",
        value: "task_id_project_id",
        via: {
          objectId: TASK_ID,
          table: { schema: "public", name: "task" },
          column: "project_id",
        },
      },
    })
  })

  // Рівень 3: значення прив'язки цілі — її копія, а ім'я копії — колонка
  // реквізиту й кінцева колонка прямої прив'язки (Р-К1-3), тож контейнерна
  // роль бачить вид через кінцевий контейнер.
  it("gives a container role its grant on level 3 of a chain", async () => {
    const files = withRoles(CHAIN, {
      [ROLE_FILE("ProjectLead")]: { grants: [grantAll("any")] },
    })
    const result = await compileRights(files)
    expect(errors(result)).toEqual([])
    const model = result.model!
    const reply = model.contracts.rights.find((c) => c.objectId === REPLY_ID)!
    expect(reply.binding).toEqual({
      containerId: PROJECT_ID,
      carrier: {
        column: "comment_id",
        value: "comment_id_project_id",
        via: {
          objectId: COMMENT_ID,
          table: { schema: "public", name: "task_comment" },
          column: "task_id_project_id",
        },
      },
    })
    expect(
      model.contracts.rightsProjection.some(
        (row) => row.roleId === PROJECT_LEAD_ID && row.objectId === REPLY_ID
      )
    ).toBe(true)
  })

  // Вкладений контейнер (§3): ланцюжок кінчається на першому контейнері, тож
  // роль зовнішнього не сягає виду, прив'язаного до внутрішнього, а сам
  // внутрішній — прив'язаний вид зовнішнього.
  it("ends a chain at the first container", async () => {
    const files = withRoles(CHAIN, {
      [COMMENT_FILE]: { rightsContainer: true, containerBinding: "task" },
      [ROLE_FILE("ProjectLead")]: { grants: [grantAll("any")] },
    })
    const result = await compileRights(files)
    expect(errors(result)).toEqual([])
    const model = result.model!
    const contract = (id: string) =>
      model.contracts.rights.find((c) => c.objectId === id)!
    expect(contract(REPLY_ID).binding).toEqual({
      containerId: COMMENT_ID,
      carrier: { column: "comment_id", value: "comment_id" },
    })
    expect(contract(COMMENT_ID).binding?.containerId).toBe(PROJECT_ID)
    const lead = model.contracts.rightsProjection
      .filter((row) => row.roleId === PROJECT_LEAD_ID)
      .map((row) => row.objectId)
    expect(lead).toContain(COMMENT_ID)
    expect(lead).not.toContain(REPLY_ID)
  })

  it("rejects a target that is neither a container nor bound", async () => {
    expect(
      await codes(
        rightsFiles({
          ...CONTAINER,
          [COMMENT_FILE]: { containerBinding: "task" },
        })
      )
    ).toEqual([["rights.container-target", "/containerBinding"]])
  })

  // Цикл звітує кожен вид на ньому, а компіляція завершується: стадія 3 на
  // циклі копій не будує.
  it("rejects a cycle of two kinds", async () => {
    const result = await compileRights(
      rightsFiles({
        ...CONTAINER,
        [TASK_FILE]: {
          containerBinding: "comment",
          attributes: [
            refAttribute(6012, "project", "project_id", {
              kind: "Catalog",
              name: "Project",
            }),
            refAttribute(6014, "comment", "comment_id", {
              kind: "Catalog",
              name: "TaskComment",
            }),
          ],
        },
        [COMMENT_FILE]: { containerBinding: "task" },
      })
    )
    expect(errors(result).map((d) => [d.code, d.file, d.pointer])).toEqual(
      expect.arrayContaining([
        ["rights.container-binding-cycle", TASK_FILE, "/containerBinding"],
        ["rights.container-binding-cycle", COMMENT_FILE, "/containerBinding"],
      ])
    )
    expect(errors(result)).toHaveLength(2)
  })

  // Контейнер, до якого ланцюжок повертається через інший об'єкт, — цикл на
  // ньому самому, а не самоприв'язка; об'єкт, прив'язаний до контейнера, —
  // пряма прив'язка без помилки.
  it("rejects a container that a chain leads back to", async () => {
    const result = await compileRights(
      rightsFiles({
        [PROJECT_CATALOG_FILE]: {
          rightsContainer: true,
          containerBinding: "task",
          attributes: [
            refAttribute(6021, "task", "task_id", ref("Document", "Task")),
          ],
        },
        [TASK_FILE]: { containerBinding: "project" },
      })
    )
    expect(errors(result).map((d) => [d.code, d.file, d.pointer])).toEqual([
      [
        "rights.container-binding-cycle",
        PROJECT_CATALOG_FILE,
        "/containerBinding",
      ],
    ])
  })

  // Вид нижче циклу власної помилки не має: звітують види на циклі.
  it("reports a cycle only on its kinds", async () => {
    const result = await compileRights(
      rightsFiles({
        ...CONTAINER,
        [COMMENT_FILE]: {
          containerBinding: "parent",
          hierarchyType: "ItemsOnly",
        },
        [REPLY_FILE]: reply(),
      })
    )
    expect(errors(result).map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["rights.container-binding-cycle", COMMENT_FILE, "/containerBinding"],
    ])
  })

  it("rejects a binding to an object that is not a container", async () => {
    expect(
      await codes(rightsFiles({ [TASK_FILE]: { containerBinding: "project" } }))
    ).toEqual([["rights.container-target", "/containerBinding"]])
  })

  it("rejects a binding that leaves the tenant", async () => {
    expect(
      await codes(
        rightsFiles({
          ...CONTAINER,
          [TASK_FILE]: {
            containerBinding: "other",
            attributes: [
              {
                id: uuid(6016),
                name: "other",
                physicalName: "other_id",
                type: "Ref",
                ref: ref("Catalog", "Project"),
                crossScope: true,
              },
            ],
          },
        })
      )
    ).toEqual([["rights.carrier-cross-tenant", "/containerBinding"]])
  })

  it("rejects a container bound to itself", async () => {
    expect(
      await codes(
        rightsFiles({
          [PROJECT_CATALOG_FILE]: {
            rightsContainer: true,
            containerBinding: "ref",
          },
        })
      )
    ).toEqual([["rights.container-self", "/containerBinding"]])
  })

  // Посилання на себе — цикл (спека прав контейнера §2): і ключ, і батько
  // ієрархії ведуть назад до того самого виду.
  it.each([
    ["the key", { containerBinding: "ref" }],
    [
      "a hierarchy parent",
      { containerBinding: "parent", hierarchyType: "ItemsOnly" },
    ],
  ])(
    "rejects a non-container bound to itself through %s",
    async (_, comment) => {
      expect(await codes(rightsFiles({ [COMMENT_FILE]: comment }))).toEqual([
        ["rights.container-binding-cycle", "/containerBinding"],
      ])
    }
  )
})
