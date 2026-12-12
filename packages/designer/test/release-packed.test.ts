import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
// Скрипти релізу лежать у корені репо без тестового раннера
import { diffHashes, hashDir } from "../../../scripts/release/packed.mjs"

it("accepts exactly the expected set of tarballs", () => {
  expect(
    diffHashes({ "a.tgz": "1", "b.tgz": "2" }, { "b.tgz": "2", "a.tgz": "1" })
  ).toEqual([])
})

it("rejects a missing, an extra and a changed tarball", () => {
  const problems = diffHashes(
    { "a.tgz": "1", "b.tgz": "2" },
    { "a.tgz": "x", "c.tgz": "3" }
  )
  expect(problems).toEqual([
    "hash differs: a.tgz",
    "missing: b.tgz",
    "unexpected: c.tgz",
  ])
})

it("treats an empty expectation as a mismatch", () => {
  expect(diffHashes({}, {})).toEqual(["no expected hashes"])
})

it("hashes only .tgz files, by content", () => {
  const dir = mkdtempSync(join(tmpdir(), "packed-test-"))
  try {
    writeFileSync(join(dir, "a.tgz"), "abc")
    writeFileSync(join(dir, "notes.txt"), "ignored")
    expect(hashDir(dir)).toEqual({
      "a.tgz":
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
