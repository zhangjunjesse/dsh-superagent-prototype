import { DelegationExecutor } from '../../src/process-runtime/delegation-executor.ts'
import type { TaskMaterialProvider } from '../../src/process-runtime/task-materials.ts'

// Match the process manager when the host has no external source adapter.
// A declared prerequisite still blocks dispatch until an adapter attests it.
export const declaredTaskMaterials: TaskMaterialProvider = ({ declaredRequirements }) => ({
  requirements: [...(declaredRequirements ?? [])],
  facts: [],
})

/** Direct executor scenarios use the same host contract as the process fixtures. */
export function delegationWithHostMaterials(...args: ConstructorParameters<typeof DelegationExecutor>): DelegationExecutor {
  args[11] ??= declaredTaskMaterials
  return new DelegationExecutor(...args)
}
