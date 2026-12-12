// Звіряє tarball-и в теці з хешами, які порахував job `package`: артефакт не
// може поручитися за себе сам, тож еталон іде окремим шляхом — виходом job-а.
//
//   PACKED_HASHES='{"simetra-1.0.0.tgz":"<sha256>",…}' \
//     node scripts/release/verify-packed.mts <dir>
import { diffHashes, hashDir } from "./packed.mts"

const dir = process.argv[2]
if (!dir) throw new Error("usage: verify-packed.mts <dir>")
const raw = process.env.PACKED_HASHES
if (!raw) throw new Error("PACKED_HASHES is empty")

const actual = hashDir(dir)
const problems = diffHashes(JSON.parse(raw) as Record<string, string>, actual)
if (problems.length > 0) {
  for (const p of problems) console.error(`::error::${p}`)
  process.exit(1)
}
console.log(`${Object.keys(actual).length} tarball(s) match the hashes`)
