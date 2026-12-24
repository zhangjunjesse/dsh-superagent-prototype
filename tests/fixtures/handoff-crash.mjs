/** Kill a real receiver after committing a prefix, or in the no-replace publication window. */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const [source, producerWorkspace, state, workspace, serialized, step] = process.argv.slice(2);
if (step === 'publication') {
  const link = fs.linkSync;
  fs.linkSync = (...args) => {
    link(...args);
    if (args[1].endsWith('result.bin')) process.exit(74);
  };
  syncBuiltinESMExports();
}
const { TaskFiles } = await import('../../src/process-runtime/task-files.ts');
const { Store } = await import('../../src/app/store.ts');
const original = new TaskFiles(source, producerWorkspace, { assignmentExists: () => true });
const receiver = new TaskFiles(state, workspace, { store: new Store(join(state, 'worker.sqlite')) });
await receiver.materialize('receiver', [JSON.parse(serialized)], async input => {
  if (step === 'prefix' && input.offset === 4194304) process.exit(74);
  return original.read(input);
}, { assignmentId: 'receiving-assignment', check() {}, async verify() {} });
throw new Error('The handoff crash point was not reached');
