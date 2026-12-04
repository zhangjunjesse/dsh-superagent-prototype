import { z } from 'zod'

export const GithubDraftRepositorySchema = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/).max(200)
  .refine(name => !['.', '..'].includes(name.split('/')[1]!))
export const GithubDraftBranchSchema = z.string().min(1).max(1024).refine(ref =>
  ref !== '@' && ref !== 'HEAD' && !ref.startsWith('-') && !ref.startsWith('refs/') && !ref.endsWith('.')
  && !ref.includes('..') && !ref.includes('@{') && !/[\x00-\x20\x7f~^:?*\[\\]/u.test(ref)
  && ref.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock')),
'Expected a short Git branch name')
