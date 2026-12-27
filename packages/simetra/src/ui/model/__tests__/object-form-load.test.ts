import { expect, it, vi } from "vitest"
import type { ObjectForm, ObjectForms } from "../object-form"
import { loadObjectForm, objectFormChange } from "../object-form-load"

const NAME = "Document.Order"
const given = (module: unknown) =>
  vi.fn(() => Promise.resolve(module)) as unknown as ObjectForms[string]

it("two forms of one object share one import, and the code is then there at once", async () => {
  const load = given({ default: { change: () => {} } })
  expect(objectFormChange(load)).toBeUndefined()
  await Promise.all([loadObjectForm(NAME, load), loadObjectForm(NAME, load)])
  await loadObjectForm(NAME, load)
  expect(load).toHaveBeenCalledOnce()
  expect(objectFormChange(load)).toBeDefined()
})

it("`change` keeps the form it belongs to as `this`", async () => {
  const written: unknown[] = []
  const form = {
    rate: 3,
    change() {
      written.push(this.rate)
    },
  }
  const load = given({ default: form })
  await loadObjectForm(NAME, load)
  objectFormChange(load)!({} as Parameters<ObjectForm["change"]>[0])
  expect(written).toEqual([3])
})

it.each([
  ["no default export", {}],
  ["no change", { default: {} }],
  ["change is not a function", { default: { change: true } }],
])(
  "a module with %s is refused with its code and asked for again",
  async (_, module) => {
    const load = given(module)
    const refused = loadObjectForm(NAME, load)
    await expect(refused).rejects.toMatchObject({
      code: "ui.object-form-no-change",
      message: expect.stringMatching(
        /Document\.Order.*\(ui\.object-form-no-change\)$/
      ) as string,
    })
    expect(objectFormChange(load)).toBeUndefined()
    await expect(loadObjectForm(NAME, load)).rejects.toThrow(TypeError)
    expect(load).toHaveBeenCalledTimes(2)
  }
)
