// Процес, що знімає ціль, доки його не вб'ють посеред рядків.
//
// `node --import tsx snapshot-holder.ts <JSON параметрів copyTarget без портів>`
import { createApplyDatabase } from "../../schema-engine"
import { copyTarget } from "../snapshot"

await copyTarget({
  ...(JSON.parse(process.argv[2]!) as Omit<
    Parameters<typeof copyTarget>[0],
    "reader" | "writer"
  >),
  reader: createApplyDatabase({ readOnly: true }),
  writer: createApplyDatabase({ readOnly: false }),
})
process.stdout.write("copied\n")
