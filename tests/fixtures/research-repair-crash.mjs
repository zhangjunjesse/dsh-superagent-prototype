import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const { root, execution, file, checkpoint, snapshot, repair, operationId, committedIdentity } = JSON.parse(fs.readFileSync(0, 'utf8'))
const { renameSync, linkSync, rmSync } = fs
function crash() {
  fs.writeFileSync(join(root, checkpoint), checkpoint, { flag: 'wx' })
  process.kill(process.pid, 'SIGKILL')
}
fs.renameSync = (from, to) => {
  renameSync(from, to)
  if (from === file && checkpoint === 'moved') crash()
}
fs.linkSync = (from, to) => {
  linkSync(from, to)
  if (to === file && (checkpoint === 'linked' || checkpoint === 'restoring')) crash()
}
fs.rmSync = (path, options) => {
  const removingStage = checkpoint === 'cleaning' && path !== file &&
    fs.lstatSync(path, { bigint: true }).ino === fs.lstatSync(file, { bigint: true }).ino
  rmSync(path, options)
  if (removingStage) crash()
}
syncBuiltinESMExports()
const { TaskFiles } = await import('../../src/process-runtime/task-files.ts')
const files = new TaskFiles(root, execution, {
  executionDirectory: id => id === 'ticket' ? execution : undefined,
  assignmentId: () => 'attempt',
})
if (checkpoint === 'restoring' || checkpoint === 'cleaning') {
  files.recoverResearchRepair('ticket', 'attempt', snapshot, repair, operationId, committedIdentity)
} else {
  files.applyResearchRepair('ticket', 'attempt', snapshot, repair, operationId)
}
throw new Error('The crash checkpoint was not reached')
