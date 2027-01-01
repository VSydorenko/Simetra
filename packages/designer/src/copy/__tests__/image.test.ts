import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, it } from "vitest"
import { COPY_SERVER_IMAGE } from "../image"

it("the image of the copy server is the published version of docker/postgres, pinned by digest", () => {
  const dockerfile = readFileSync(
    resolve(import.meta.dirname, "../../../../../docker/postgres/Dockerfile"),
    "utf8"
  )
  const version = /^LABEL org\.opencontainers\.image\.version=(\S+)$/m.exec(
    dockerfile
  )?.[1]
  expect(version).toBeDefined()
  const [name, digest] = COPY_SERVER_IMAGE.split("@")
  expect(name).toBe(`ghcr.io/vsydorenko/simetra-postgres:${version}`)
  expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/)
})
