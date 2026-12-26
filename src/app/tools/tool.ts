/** Shared tool primitives and schemas for the main and executor Sessions. */
import { z } from 'zod'
import { IM_WORDS, wordCount } from '../../infra/text.ts'
import { canonicalResource, readBatch, resourceGrammar } from '../resources.ts'

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string
  /** Requires the assignment captured by the native Worker, including across a reused Session ID. */
  requiresAssignment?: true
  /** Owner-supplied instructions added to the prompt only while this tool is available to its Worker. */
  workerInstructions?: string
  description: string
  schema: S
  /** Only native invocations with both file tools can attest to the current assignment. */
  execute: (args: z.infer<S>, signal: AbortSignal, nativeFileAssignment?: string, workerAssignment?: string) => Promise<unknown>
}
export type RegisterTool = <S extends z.ZodType>(name: string, description: string, schema: S, execute: Tool<S>['execute']) => void
export const tool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool

/** Human-facing acknowledgement text, constrained to `IM_WORDS` regardless of which channel it is posted to. */
export const AcknowledgementSchema = z.string().trim().min(1)
  .refine(text => wordCount(text) <= IM_WORDS, `An acknowledgement has at most ${IM_WORDS} words (Chinese uses word segmentation); write one short sentence.`)
/**
 * Builds the `orchestrator_read` tool, scoping allowed resource patterns to the main Session or to an
 * Executor Session (which may read only its own ticket and messages that reached it).
 */
export function readTool(description: string, executor: boolean,
  read: (resource: string, offset: number | undefined, limit: number | undefined, signal: AbortSignal, workerAssignment?: string) => Promise<unknown>): Tool {
  return tool({
    name: 'orchestrator_read',
    description,
    schema: z.object({
      resource: z.string().min(1).optional().describe(`URI — ${resourceGrammar(executor)}.`),
      resources: z.array(z.string().trim().min(1)).min(1).max(4).optional()
        .describe('Instead of resource, batch distinct URIs. Continue each partial value individually.'),
      offset: z.number().int().min(0).optional().describe('Copy next_offset and use next_resource when present. Restart stale reviews at offset 0.'),
      limit: z.number().int().min(1).max(8000).optional()
        .describe('Text characters (default 4000), list items (default 20, max 50) or total batch JSON characters.'),
    }).strict().refine(args => (args.resource === undefined) !== (args.resources === undefined), 'Supply either resource or resources')
      .refine(args => !args.resources || new Set(args.resources.map(canonicalResource)).size === args.resources.length, 'Resources must be unique'),
    execute: async (args, signal, _native, assignment) => {
      const one = (resource: string, offset?: number, limit?: number) => read(resource, offset, limit, signal, executor ? assignment : undefined)
      return args.resources ? readBatch(args.resources, args.offset ?? 0, args.limit, executor, one, signal)
        : one(args.resource!, args.offset, args.limit)
    },
  })
}
