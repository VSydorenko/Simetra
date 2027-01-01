// Процес, що тримає сервер копії, доки його не вб'ють: межу життя сервера
// доводить лише справжня смерть процесу.
//
// `node --import tsx copy-holder.ts <JSON параметрів startCopyServer>`
import { startCopyServer } from "../server"

await startCopyServer(
  JSON.parse(process.argv[2]!) as Parameters<typeof startCopyServer>[0]
)
process.stdout.write("ready\n")
setInterval(() => undefined, 60_000)
