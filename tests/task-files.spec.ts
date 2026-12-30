import { createHash } from 'node:crypto'
import { closeSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync, type BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32, deflateRawSync, gzipSync, zstdCompressSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import { CodeCoordinatesSchema, repositoryHandoffError } from '../src/process-runtime/artifact-contract.ts'
import { Store } from '../src/app/store.ts'
import { TaskFiles, verifyHostAttestedConstraints, type MaterialConstraintInput } from '../src/process-runtime/task-files.ts'

// Reproduce a write race at the exact boundary between flushing and linking.
// Pinned metadata simulates a filesystem whose timestamps do not reveal an edit.
const io = vi.hoisted(() => ({
  afterFlush: undefined as undefined | (() => void),
  pinned: undefined as BigIntStats | undefined,
  forbidSyncContent: false,
  afterRead: undefined as undefined | (() => void),
}))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const reported = (stat: BigIntStats | undefined) => io.pinned && stat?.ino === io.pinned.ino ? io.pinned : stat
  return { ...fs,
    readSync: (...args: Parameters<typeof fs.readSync>) => {
      if (io.forbidSyncContent) throw new Error('Synchronous file read during registration')
      const count = fs.readSync(...args)
      io.afterRead?.()
      return count
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (io.forbidSyncContent) throw new Error('Synchronous file read during registration')
      return fs.readFileSync(...args)
    },
    writeSync: (...args: Parameters<typeof fs.writeSync>) => {
      if (io.forbidSyncContent) throw new Error('Synchronous file write during registration')
      return fs.writeSync(...args)
    },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => reported(fs.lstatSync(...args) as BigIntStats),
    fstatSync: (...args: Parameters<typeof fs.fstatSync>) => reported(fs.fstatSync(...args) as BigIntStats),
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (io.forbidSyncContent) throw new Error('Synchronous file write during registration')
      fs.writeFileSync(...args)
      if (String(args[0]).includes('task-artifact-versions')) io.afterFlush?.()
    },
  }
})
const roots: string[] = []
afterEach(() => {
  io.afterFlush = undefined
  io.pinned = undefined
  io.afterRead = undefined
  io.forbidSyncContent = false
  vi.restoreAllMocks()
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function task(options: ConstructorParameters<typeof TaskFiles>[2] = { assignmentId: () => 'a' }) {
  const root = mkdtempSync(join(tmpdir(), 'sj-task-files-'))
  roots.push(root)
  const files = new TaskFiles(root, root, options), dir = files.directory('t')
  function register(path: string, content?: Buffer | string) {
    if (content !== undefined) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    return files.register('t', [{ path }])
  }
  return { root, files, dir, register }
}

const bundle = Buffer.from('# v2 git bundle\nrefs/heads/main\n')
const explanation = '部门之间不能直接传送代码仓库或依赖目录，请改传仓库的 Git 分支和提交编号（SHA）。'

it('allows ordinary macOS resources and rejects actual Git bundle headers in any filename', () => {
  const { register } = task()
  const path = 'MyApp.app/Resources/zh.bundle/images/icon.png'
  expect(register(path, 'image')).toEqual([{ path }])
  expect(register('image.bundle', 'ordinary resource')).toHaveLength(1)
  expect(register('instructions.txt', 'Example\n# v2 git bundle\n')).toHaveLength(1)
  expect(repositoryHandoffError).toBe(explanation)
  expect(() => register('repo-backup.dat', bundle)).toThrow(explanation)
  expect(() => register('export.bin', '# v3 git bundle\n')).toThrow(explanation)
})

it('checks every segment for repository and dependency paths', () => {
  const { register } = task()
  for (const path of ['src/.git/HEAD', 'node_modules/cache', 'build/.venv/lib', 'venv/bin/python', '__pycache__/main.pyc',
    'src.git.tar', 'src.git.tar.gz', 'src.git.tgz', 'src.git.zip']) {
    expect(() => register(path, 'payload')).toThrow(explanation)
  }
})

it('measures all repository coordinates as one UTF-8 envelope and permits eight ordinary repositories', () => {
  const coordinates = Array.from({ length: 8 }, (_, i) => ({
    repoId: 'repo-' + i, alias: 'code-' + i, branch: 'feature/topic-' + i,
    baseSha: '0'.repeat(40), headSha: '1'.repeat(40), treeSha: '2'.repeat(40),
  }))
  expect(Buffer.byteLength(JSON.stringify({ codeCoordinates: coordinates }))).toBeGreaterThan(1024)
  expect(CodeCoordinatesSchema.parse(coordinates)).toEqual(coordinates)
  expect(CodeCoordinatesSchema.safeParse(coordinates.map(c => ({ ...c, branch: '字'.repeat(200) }))).success).toBe(false)
})

it('does not interpret a stray ustar marker at offset 257 as an archive', () => {
  const { register } = task()
  for (const length of [264, 512, 1024]) {
    const plain = Buffer.alloc(length, 0x20)
    plain.write('ustar', 257)
    expect(register('text-' + length + '.txt', plain)).toHaveLength(1)
  }
})


function tarHeader(name: string, size: number, type = '0', signed = false) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(size.toString(8).padStart(11, '0') + '\0', 124)
  header.write('00000000000\0', 136)
  header.fill(32, 148, 156)
  header.write(type, 156)
  header.write('ustar\0' + '00', 257)
  const checksum = header.reduce((sum, byte) => sum + (signed && byte >= 128 ? byte - 256 : byte), 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  return header
}

function member(name: string, body: Buffer, options: { type?: string; size?: number; signed?: boolean } = {}) {
  return Buffer.concat([tarHeader(name, options.size ?? body.length, options.type, options.signed), body,
    Buffer.alloc((512 - body.length % 512) % 512)])
}

const endTar = Buffer.alloc(1024)
function pax(type: string, size: string) {
  const record = ' size=' + size + '\n'
  let n = record.length
  while ((n + record).length !== n) n = (n + record).length
  return member('PaxHeaders/entry', Buffer.from(n + record), { type })
}

it('recognizes tar checksums using signed or unsigned bytes and validates later headers', () => {
  const { register } = task()
  for (const signed of [true, false]) {
    const first = member('报告.txt', Buffer.from('ok'), { signed })
    expect(register('report.tar', Buffer.concat([first, endTar]))).toHaveLength(1)
    const damaged = tarHeader('second.txt', 0)
    damaged[0] = 65
    expect(() => register('corrupt.tar', Buffer.concat([first, damaged, endTar]))).toThrow('无法核对压缩包')
    expect(() => register('report.dat', Buffer.concat([first, tarHeader('hidden/.git/HEAD', 0), endTar]))).toThrow(explanation)
  }
})

it('applies a PAX size once for x and across subsequent files for g, including gzip', () => {
  const { register } = task()
  const body = Buffer.alloc(521, 0x61)
  for (const type of ['x', 'g']) {
    const archive = Buffer.concat([pax(type, '521'), member('first', body, { size: 0 }),
      member('second', type === 'x' ? Buffer.alloc(1) : body, { size: type === 'x' ? 1 : 0 }), endTar])
    expect(register('notes.tar', archive)).toHaveLength(1)
    expect(register('notes.tgz', gzipSync(archive))).toHaveLength(1)
    expect(() => register('missing.tar', Buffer.concat([pax(type, '9000'), tarHeader('short', 0), endTar]))).toThrow('无法核对压缩包')
    expect(() => register('invalid.tar', Buffer.concat([pax(type, '1e4'), tarHeader('bad', 0), endTar]))).toThrow('无法核对压缩包')
  }
})

it('uses PAX sizes above 8 GiB to seek directly to the following header in a sparse file', () => {
  const { dir, register } = task({})
  const size = 2 ** 33 + 512, name = 'sparse.tar'
  const head = Buffer.concat([pax('x', String(size)), tarHeader('large.dat', 0)])
  const file = openSync(join(dir, name), 'wx')
  try {
    writeSync(file, head)
    ftruncateSync(file, head.length + size + 1536)
    writeSync(file, tarHeader('after.txt', 0), 0, 512, head.length + size)
    expect(register(name)).toHaveLength(1)
    writeSync(file, tarHeader('after/.git/HEAD', 0), 0, 512, head.length + size)
    expect(() => register(name)).toThrow(explanation)
  } finally { closeSync(file) }
})

it('blocks renamed bundle members in tar, tgz and unnamed gzip streams and rejects a truncated trailer', () => {
  const { register } = task()
  const tar = Buffer.concat([pax('x', '531'), member('readme', Buffer.alloc(531), { size: 1 }), member('change.dat', bundle), endTar])
  expect(() => register('code.tar', tar)).toThrow(new Error(explanation))
  for (const path of ['code.tgz', 'code.tar.gz', 'renamed.dat']) {
    expect(() => register(path, gzipSync(tar))).toThrow(new Error(explanation))
  }
  const truncated = gzipSync(Buffer.concat([member('ok', Buffer.from('safe')), endTar])).subarray(0, -3)
  expect(() => register('truncated.tgz', truncated)).toThrow('无法核对压缩包')
})

it('checks the last tar member after multiple compressed input and output chunks', () => {
  const { register } = task()
  const first = member('data', Buffer.alloc(768 * 1024 + 5, 0x61))
  const archive = (tail: Buffer) => gzipSync(Buffer.concat([first, member('tail', tail), endTar]), { level: 0 })
  const normal = archive(Buffer.from('report'))
  expect(normal.length).toBeGreaterThan(768 * 1024)
  expect(register('normal.tgz', normal)).toHaveLength(1)
  expect(() => register('blocked.tgz', archive(bundle))).toThrow(new Error(explanation))
})

it('streams a gzipped tar beyond 128 MiB and still inspects its last member', () => {
  const { register } = task()
  const block = gzipSync(Buffer.alloc(1024 * 1024))
  const parts = [gzipSync(tarHeader('large.dat', 129 * 1024 * 1024)), ...Array<Buffer>(129).fill(block)]
  const pack = (tail: Buffer) => Buffer.concat([...parts, gzipSync(Buffer.concat([member('tail', tail), endTar]))])
  expect(register('valid.tar.gz', pack(Buffer.from('ok')))).toHaveLength(1)
  expect(() => register('blocked.tar.gz', pack(bundle))).toThrow(new Error(explanation))
}, 30_000)

it('counts skipped tar bodies and concatenated gzip members across a whole registration', () => {
  const { files, dir, register } = task()
  const block = gzipSync(Buffer.alloc(1024 * 1024))
  const archive = Buffer.concat([gzipSync(tarHeader('data', 256 * 1024 * 1024)),
    ...Array<Buffer>(256).fill(block), gzipSync(endTar)])
  const batch = ['first.tgz', 'second.tgz'].map(path => ({ path }))
  for (const { path } of batch) writeFileSync(join(dir, path), archive)
  expect(() => files.register('t', batch)).toThrow('这批文件解压后的内容过大')
  expect(files.links('source', 't')).toEqual([])
  expect(register('first.tgz')).toHaveLength(1)
}, 30_000)

it('uses a single deadline for multiple files and never waits on a worker', () => {
  const implementation = readFileSync(new URL('../src/process-runtime/task-files.ts', import.meta.url), 'utf8')
  expect(implementation).not.toMatch(/Atomics\.wait|worker_threads|SharedArrayBuffer/)
  let now = 0
  const { files, dir } = task({ assignmentId: () => 'a', authorizeSourceExport: () => {
    now += 8000
    return false
  } })
  const batch = ['one.txt', 'two.txt'].map(path => ({ path }))
  for (const { path } of batch) writeFileSync(join(dir, path), 'report')
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    expect(() => files.register('t', batch)).toThrow('检查文件超时')
    expect(files.links('source', 't')).toEqual([])
    expect(files.register('t', batch.slice(0, 1))).toHaveLength(1)
  } finally { clock.mockRestore() }
})

// Real compressed member streams for the same JSON, produced by zipfile's
// ZIP_BZIP2 and ZIP_LZMA writers. The tests need no external decoder or CLI.
const metrics = Buffer.from('{"count":7}\n')
const external = {
  12: Buffer.from('QlpoOTFBWSZTWV7yBBUAAAVZgAAQEAAAkAgBhgogADEA000EAB6hpdIbxx4u5IpwoSC95Agq', 'base64'),
  14: Buffer.from('CQQFAF0AAIAAAD2IiGc0RbP3yRYvivgFtHff//HtQAA=', 'base64'),
}

// Generate the two independent filename tables, with ZIP64 size and offset
// extensions on the last member. The directory and locator point to actual bytes.
function zip(count: number, lastName: string, payload: Buffer, encoding: 0 | 8 | 12 | 14 | 93, wide: boolean) {
  const data = encoding === 8 ? deflateRawSync(payload) : encoding === 93 ? zstdCompressSync(payload)
    : encoding === 0 ? payload : external[encoding]
  const local = Buffer.alloc(count * 64 + 256 + data.length)
  const directory = Buffer.alloc(count * 80 + 256)
  let start = 0, central = 0
  for (let index = 0; index < count; index++) {
    const last = index === count - 1, extended = last && wide
    const name = last ? lastName : 'file-' + index
    const nameLength = Buffer.byteLength(name)
    const size = last ? payload.length : 0, compressed = last ? data.length : 0
    const method = last ? encoding : 0, checksum = last ? crc32(payload) : 0
    const version = method === 12 ? 46 : method === 14 || method === 93 ? 63 : extended ? 45 : 20
    local.writeUInt32LE(0x04034b50, start)
    directory.writeUInt32LE(0x02014b50, central)
    directory.writeUInt16LE(version, central + 4)
    directory.writeUInt32LE(extended ? 0xffffffff : start, central + 42)
    for (const isCentral of [false, true]) {
      const b = isCentral ? directory : local, at = isCentral ? central + 6 : start + 4
      b.writeUInt16LE(version, at)
      b.writeUInt16LE(method === 14 ? 0x802 : 0x800, at + 2)
      b.writeUInt16LE(method, at + 4)
      b.writeUInt32LE(checksum, at + 10)
      b.writeUInt32LE(extended ? 0xffffffff : compressed, at + 14)
      b.writeUInt32LE(extended ? 0xffffffff : size, at + 18)
      b.writeUInt16LE(nameLength, at + 22)
      const field = isCentral ? central + 46 : start + 30
      b.write(name, field)
      if (extended) {
        const extra = field + nameLength
        b.writeUInt16LE(isCentral ? 28 : 20, at + 24)
        b.writeUInt16LE(1, extra)
        b.writeUInt16LE(isCentral ? 24 : 16, extra + 2)
        b.writeBigUInt64LE(BigInt(size), extra + 4)
        b.writeBigUInt64LE(BigInt(compressed), extra + 12)
        if (isCentral) b.writeBigUInt64LE(BigInt(start), extra + 20)
      }
    }
    start += 30 + nameLength + (extended ? 20 : 0)
    central += 46 + nameLength + (extended ? 28 : 0)
    if (last) { data.copy(local, start); start += data.length }
  }
  const tail = Buffer.alloc(wide ? 98 : 22)
  if (wide) {
    tail.writeUInt32LE(0x06064b50)
    tail.writeBigUInt64LE(44n, 4)
    tail.writeUInt16LE(45, 12); tail.writeUInt16LE(45, 14)
    tail.writeBigUInt64LE(BigInt(count), 24)
    tail.writeBigUInt64LE(BigInt(count), 32)
    tail.writeBigUInt64LE(BigInt(central), 40)
    tail.writeBigUInt64LE(BigInt(start), 48)
    tail.writeUInt32LE(0x07064b50, 56)
    tail.writeBigUInt64LE(BigInt(start + central), 64)
    tail.writeUInt32LE(1, 72)
  }
  const end = tail.length - 22
  tail.writeUInt32LE(0x06054b50, end)
  tail.writeUInt16LE(wide ? 0xffff : count, end + 8)
  tail.writeUInt16LE(wide ? 0xffff : count, end + 10)
  tail.writeUInt32LE(wide ? 0xffffffff : central, end + 12)
  tail.writeUInt32LE(wide ? 0xffffffff : start, end + 16)
  return Buffer.concat([local.subarray(0, start), directory.subarray(0, central), tail])
}

it('reads a 65,537-entry ZIP64 central directory and checks the last member', () => {
  const { register } = task()
  const normal = zip(65_537, 'app/zh.bundle/icon.png', Buffer.from('icon'), 8, true)
  expect(register('resources.zip', normal)).toHaveLength(1)
  const hidden = zip(65_537, 'source/.git/HEAD', Buffer.from('ref'), 8, true)
  expect(() => register('source.zip', hidden)).toThrow(new Error(explanation))
}, 60_000)

it('inspects bundle headers in stored and deflated ZIP and ZIP64 members, including renamed archives', () => {
  const { register } = task()
  for (const wide of [true, false]) for (const method of [0, 8] as const) {
    const archive = zip(1, 'ordinary.dat', bundle, method, wide)
    expect(() => register('doc.bin', archive)).toThrow(new Error(explanation))
    expect(register('ordinary.zip', zip(1, 'macos.bundle', Buffer.from('asset'), method, wide))).toHaveLength(1)
  }
})

it.each([12, 14] as const)('accepts ordinary files under ZIP method %i and still rejects repository paths', method => {
  const { register } = task()
  for (const path of ['report.txt', 'reports/metrics.json', 'notes.MD', 'report.csv', 'assets/graph.svg']) {
    expect(register('report.zip', zip(1, path, metrics, method, false))).toHaveLength(1)
  }
  for (const path of ['.git/config', 'project/node_modules/readme.txt']) {
    expect(() => register('source.zip', zip(1, path, metrics, method, false))).toThrow(new Error(explanation))
  }
})

// Deterministic Python zipfile.ZipFile archives using ZIP_BZIP2 and ZIP_LZMA.
// writestr(ZipInfo(path), data, compress_type=codec) fixes the timestamp at 1980.
// All files, including the empty file, were read back with zipfile before embedding.
// The nested sample is a USTAR with public.txt followed by source/.git/config.
const pythonZip = {
  bzip: {
    clean: Buffer.from(
      'UEsDBC4AAAAMAAAAIQAwRE7mOAAAABEAAAAKAAAAcmVwb3J0LnRleEJaaDkxQVkmU1kxl87fAAABQ4AAEBAECiHcCiAAMQAACmmCMeqB' +
      'yMcushasO/F3JFOFCQMZfO3wUEsDBC4AAAAMAAAAIQDz7owvNgAAAAAUAAAOAAAAZGF0YS5jdXN0b21leHRCWmg5MUFZJlNZQBLMngAB' +
      '/+AQ0AAEAAACAAEgAFBmgCqaNIAFADQA4AKAHi7kinChIIAlmTxQSwMELgAAAAwAAAAhAAAAAAAOAAAAAAAAAAkAAABibGFuay5yc3RC' +
      'Wmg5F3JFOFCQAAAAAFBLAwQuAAAADAAAACEAYnQkn8EAAAAAFAAACQAAAGltYWdlLmJpbkJaaDkxQVkmU1nIaB9NAAAn+AB/////////' +
      '/7ABOADmAAmAAJgAAAAAcwAEwABMAAAAAApVUAAAAAAAAAAH8EwAmCEwgmGExAmKExgmOEyAmSEygmWEzAmaEzgmeE0AmiE0gmmE1Amq' +
      'E1gmuE2AmyE2gm2E3Am6E3gm+E4AnCE4gnGE5AnKE5gnOE6AnSE6gnWE7AnaE7gneE8AniE8gnmE9AnqE9gnuE+AnyE+gn2E/An6E/gn' +
      '+LuSKcKEhkNA+mhQSwMELgAAAAwAAAAhABnLRnZCAAAAFwAAAAkAAABub3Rlcy5vcmdCWmg5MUFZJlNZl4wGoAAAA92AABBIEBAAAAEW' +
      'pYcAIAAiID0g2k9QoaaYANNiQMsnaRNyUfJP8XckU4UJCXjAagBQSwMELgAAAAwAAAAhAMw7JTIuAAAAACAAAAgAAABkYXRhLmRhdEJa' +
      'aDkxQVkmU1mm22RrAAASJACABCAAAAggADDMBVNqYgUA8XckU4UJCm22RrBQSwMELgAAAAwAAAAhAAYXPbUwAAAACQAAAAYAAABSRUFE' +
      'TUVCWmg5MUFZJlNZ2mfgwQAAAhGAAAICA8QgIAAxDAgYjJpqx1zr4u5IpwoSG0z8GCBQSwECLgMuAAAADAAAACEAMERO5jgAAAARAAAA' +
      'CgAAAAAAAAAAAAAAgAEAAAAAcmVwb3J0LnRleFBLAQIuAy4AAAAMAAAAIQDz7owvNgAAAAAUAAAOAAAAAAAAAAAAAACAAWAAAABkYXRh' +
      'LmN1c3RvbWV4dFBLAQIuAy4AAAAMAAAAIQAAAAAADgAAAAAAAAAJAAAAAAAAAAAAAACAAcIAAABibGFuay5yc3RQSwECLgMuAAAADAAA' +
      'ACEAYnQkn8EAAAAAFAAACQAAAAAAAAAAAAAAgAH3AAAAaW1hZ2UuYmluUEsBAi4DLgAAAAwAAAAhABnLRnZCAAAAFwAAAAkAAAAAAAAA' +
      'AAAAAIAB3wEAAG5vdGVzLm9yZ1BLAQIuAy4AAAAMAAAAIQDMOyUyLgAAAAAgAAAIAAAAAAAAAAAAAACAAUgCAABkYXRhLmRhdFBLAQIu' +
      'Ay4AAAAMAAAAIQAGFz21MAAAAAkAAAAGAAAAAAAAAAAAAACAAZwCAABSRUFETUVQSwUGAAAAAAcABwCDAQAA8AIAAAAA', 'base64'),
    bundle: Buffer.from(
      'UEsDBC4AAAAMAAAAIQAU+r3PKgAAAAQAAAAKAAAAcmVwb3J0LnR4dEJaaDkxQVkmU1nzBNdXAAAAgYACAYQAIAAhmmgzTRM8XckU4UJD' +
      'zBNdXFBLAwQuAAAADAAAACEAaHPqaEcAAAAgAAAACgAAAGJhY2t1cC5kYXRCWmg5MUFZJlNZ+riX0QAAAtmAABBIAJAAN+cfACAAIoGR' +
      'oBtEKBpoZGTE6gsZCDmETIVrHwwtGfrlV0+LuSKcKEh9XEvogFBLAQIuAy4AAAAMAAAAIQAU+r3PKgAAAAQAAAAKAAAAAAAAAAAAAACA' +
      'AQAAAAByZXBvcnQudHh0UEsBAi4DLgAAAAwAAAAhAGhz6mhHAAAAIAAAAAoAAAAAAAAAAAAAAIABUgAAAGJhY2t1cC5kYXRQSwUGAAAA' +
      'AAIAAgBwAAAAwQAAAAAA', 'base64'),
    nested: Buffer.from(
      'UEsDBC4AAAAMAAAAIQDxie5bnAAAAAAoAAALAAAAcmVjb3Jkcy5iaW5CWmg5MUFZJlNZzd4NpgAAlf+AyZAAgEAB/4AAAQEKe6XeQAhI' +
      'IAByGpGjQGjRoAA09I9QSUnqT1NGT1PUbSD0ID1DTTKlwMUcAGx6SERlQvLQlXAtLBCHAdalfn2jI1gnjgRObCGOhdvJnNnkWnXZqP0K' +
      'iB67BvFyVErki6J7KBM7x4skaaQbJQphwmG4hCAPxdyRThQkM3eDaYBQSwECLgMuAAAADAAAACEA8YnuW5wAAAAAKAAACwAAAAAAAAAA' +
      'AAAAgAEAAAAAcmVjb3Jkcy5iaW5QSwUGAAAAAAEAAQA5AAAAxQAAAAAA', 'base64'),
  },
  lzma: {
    clean: Buffer.from(
      'UEsDBD8AAgAOAAAAIQAwRE7mJQAAABEAAAAKAAAAcmVwb3J0LnRleAkEBQBdAACAAAAuHMimSS2cvdZ7sBlifPwzMrRGcTb//95MAABQ' +
      'SwMEPwACAA4AAAAhAPPujC8zAAAAABQAAA4AAABkYXRhLmN1c3RvbWV4dAkEBQBdAACAAAAABa22XY8uG1rYgIFK1oDiNUrCyKq/FHHp' +
      'rilrLBUKHpLnwH//8i8AAFBLAwQ/AAIADgAAACEAAAAAABMAAAAAAAAACQAAAGJsYW5rLnJzdAkEBQBdAACAAACD//v//8AAAABQSwME' +
      'PwACAA4AAAAhAGJ0JJ9qAAAAABQAAAkAAABpbWFnZS5iaW4JBAUAXQAAgAAAAABSUAqE+ZuygCGpadYn4D4GWl8EjVPUBLo5VwUJwVUk' +
      '3p24cVkxYKGf+W9Jc/LI6oy6GospaSGA/jODfOI3D9G7RopfYA73dhDrwtmzNiPD52Wvx43d3z24Yf/6uiAAUEsDBD8AAgAOAAAAIQAZ' +
      'y0Z2LAAAABcAAAAJAAAAbm90ZXMub3JnCQQFAF0AAIAAABUIBkiCAcJ+ZQ2K5yzSwyK4laBdl+/We0iSAOP//1N0AABQSwMEPwACAA4A' +
      'AAAhAMw7JTI3AAAAACAAAAgAAABkYXRhLmRhdAkEBQBdAACAAAAg7/u//qOxXuX4P7KqJlX4aHBBcBUPjf0eTBuKQrcZ9GkYbEf8gL//' +
      '/1HkAABQSwMEPwACAA4AAAAhAAYXPbUdAAAACQAAAAYAAABSRUFETUUJBAUAXQAAgAAANxvKFAbC2Jr/3OMkXv//hUIAAFBLAQI/Az8A' +
      'AgAOAAAAIQAwRE7mJQAAABEAAAAKAAAAAAAAAAAAAACAAQAAAAByZXBvcnQudGV4UEsBAj8DPwACAA4AAAAhAPPujC8zAAAAABQAAA4A' +
      'AAAAAAAAAAAAAIABTQAAAGRhdGEuY3VzdG9tZXh0UEsBAj8DPwACAA4AAAAhAAAAAAATAAAAAAAAAAkAAAAAAAAAAAAAAIABrAAAAGJs' +
      'YW5rLnJzdFBLAQI/Az8AAgAOAAAAIQBidCSfagAAAAAUAAAJAAAAAAAAAAAAAACAAeYAAABpbWFnZS5iaW5QSwECPwM/AAIADgAAACEA' +
      'GctGdiwAAAAXAAAACQAAAAAAAAAAAAAAgAF3AQAAbm90ZXMub3JnUEsBAj8DPwACAA4AAAAhAMw7JTI3AAAAACAAAAgAAAAAAAAAAAAA' +
      'AIABygEAAGRhdGEuZGF0UEsBAj8DPwACAA4AAAAhAAYXPbUdAAAACQAAAAYAAAAAAAAAAAAAAIABJwIAAFJFQURNRVBLBQYAAAAABwAH' +
      'AIMBAABoAgAAAAA=', 'base64'),
    bundle: Buffer.from(
      'UEsDBD8AAgAOAAAAIQAU+r3PFwAAAAQAAAAKAAAAcmVwb3J0LnR4dAkEBQBdAACAAAA3G8ru6+jz///7PCAAUEsDBD8AAgAOAAAAIQBo' +
      'c+poNAAAACAAAAAKAAAAYmFja3VwLmRhdAkEBQBdAACAAAARiAtDcElTZ/MqUXP9x4Ncdo/z45c5Th1tfVALGpHHldrTZDy//+RDAABQ' +
      'SwECPwM/AAIADgAAACEAFPq9zxcAAAAEAAAACgAAAAAAAAAAAAAAgAEAAAAAcmVwb3J0LnR4dFBLAQI/Az8AAgAOAAAAIQBoc+poNAAA' +
      'ACAAAAAKAAAAAAAAAAAAAACAAT8AAABiYWNrdXAuZGF0UEsFBgAAAAACAAIAcAAAAJsAAAAAAA==', 'base64'),
    nested: Buffer.from(
      'UEsDBD8AAgAOAAAAIQDxie5bmAAAAAAoAAALAAAAcmVjb3Jkcy5iaW4JBAUAXQAAgAAAOB1IaGwcNXebw0lwL2uFsRhd3UVzTmzihIB8' +
      'SFAZJQ7y9KlW+mcNNdWSIFfS6i9jyGKdEKxFX4suyaq5rCOX39x/PNEU7K44C6VlhzIcb2gIcjk7vx3y+An4cgQJ7bA0uEbJ+doj7C4W' +
      '+UlrknruKHhhaVDVRm2X2iFTUd/M7PA7q0tnzAGcE///+nnmIFBLAQI/Az8AAgAOAAAAIQDxie5bmAAAAAAoAAALAAAAAAAAAAAAAACA' +
      'AQAAAAByZWNvcmRzLmJpblBLBQYAAAAAAQABADkAAADBAAAAAAA=', 'base64'),
  },
}

it.each(['bzip', 'lzma'] as const)('accepts real %s ZIP members regardless of extension, including empty and binary files', codec => {
  const { register } = task()
  // report.tex, data.customext, blank.rst, image.bin, notes.org, data.dat and README.
  const path = codec + '-tex.zip'
  expect(register(path, pythonZip[codec].clean)).toEqual([{ path }])
})

it.each(['bzip', 'lzma'] as const)('recognizes a renamed Git bundle in the second member of a real %s ZIP', codec => {
  const { register } = task()
  expect(() => register('reports.zip', pythonZip[codec].bundle)).toThrow(new Error(explanation))
})

it.each(['bzip', 'lzma'] as const)('checks later tar entries inside a renamed member of a real %s ZIP', codec => {
  const { register } = task()
  expect(() => register('archive.zip', pythonZip[codec].nested)).toThrow(new Error(explanation))
})

it.each([12, 14] as const)('reads harmless ZIP method %i members with archive-like names by content', method => {
  const { register } = task()
  for (const path of ['nested.tar', 'reports/nested.tar.gz', 'nested.zip', 'nested.tgz', 'repo.bundle', 'backup.dat',
    'binary.bin', 'pack.pack', 'reports/no-extension']) {
    expect(register('archive.zip', zip(1, path, metrics, method, false))).toHaveLength(1)
  }
})

it('reports an unknown ZIP method separately from repository contents, even on a text member', () => {
  const { register } = task()
  const archive = zip(1, 'report.txt', metrics, 0, false)
  const central = archive.readUInt32LE(archive.length - 6)
  archive.writeUInt16LE(99, 8)
  archive.writeUInt16LE(99, central + 10)
  const message = '暂不支持读取这种压缩格式，请改用标准 ZIP（Deflate）或 .tar.gz 格式后重试。'
  expect(() => register('unknown.zip', archive)).toThrow(new Error(message))
})

it('checks Zstandard ZIP names and bounded prefixes for small and large members', () => {
  const { register } = task()
  for (const tail of [Buffer.alloc(0), Buffer.alloc(2 * 1024 * 1024)]) {
    const clean = zip(1, 'archive.dat', Buffer.concat([metrics, tail]), 93, false)
    expect(register('clean.zip', clean)).toHaveLength(1)
    const hidden = zip(1, 'report.txt', Buffer.concat([bundle, tail]), 93, true)
    expect(() => register('hidden.zip', hidden)).toThrow(new Error(explanation))
  }
  expect(() => register('repo.zip', zip(1, '.git/config', metrics, 93, false))).toThrow(new Error(explanation))
})

it('rejects a ZIP64 locator outside the archive and mismatched local filenames', () => {
  const { register } = task()
  const archive = zip(1, 'note.txt', Buffer.from('read'), 0, true)
  archive.writeBigUInt64LE(2n ** 54n, archive.length - 34)
  expect(() => register('bad.zip', archive)).toThrow('无法核对压缩包')
  const mismatch = zip(1, 'note.txt', Buffer.from('read'), 8, false)
  mismatch.write('data.txt', 30)
  expect(() => register('mismatch.zip', mismatch)).toThrow('无法核对压缩包')
})

it('rechecks actual bytes on receipt, including older versions registered before archive checks', async () => {
  const { files } = task()
  const body = zip(1, 'plain.txt', bundle, 8, true)
  const version = { path: 'report.zip', size: body.length, sha256: createHash('sha256').update(body).digest('hex') }
  const artifact = { instanceId: 'other', ticketId: 'old', assignmentId: 'a', version }
  await expect(files.materialize('t', [artifact], async () => ({ data: body.toString('base64'), nextOffset: null })))
    .rejects.toThrow(new Error(explanation))
  expect(files.links('receiver', 't')).toEqual([])
})

it('keeps a permitted source download isolated from internal transfers and checks its precise digest', () => {
  const sha256 = createHash('sha256').update(bundle).digest('hex')
  const { files, register } = task({ assignmentId: () => 'a', authorizeSourceExport: item =>
    item.assignmentId === 'a' && item.ticketId === 't' && item.path === 'backup.dat' && item.sha256 === sha256 })
  expect(register('backup.dat', bundle)).toHaveLength(1)
  const version = files.links('source', 't')[0]!.version!
  expect(() => files.read({ artifact: { instanceId: 'source', ticketId: 't', assignmentId: 'a', version }, offset: 0, limit: 1 }))
    .toThrow(explanation)
  expect(() => register('backup.dat', Buffer.concat([bundle, Buffer.from('changed')]))).toThrow(explanation)
})

it('rechecks the source digest after flushing even if a same-size edit leaves the reported metadata unchanged', () => {
  const { dir, files, register } = task()
  const file = join(dir, 'report.txt')
  writeFileSync(file, 'original')
  io.pinned = lstatSync(file, { bigint: true })
  io.afterFlush = () => writeFileSync(file, 'modified')
  expect(() => register('report.txt')).toThrow('Artifact changed during capture')
  expect(readFileSync(file, 'utf8')).toBe('modified')
  expect(files.links('source', 't')).toEqual([])
})

it('rejects a size change between flushing the snapshot and publishing it', () => {
  const { dir, files, register } = task()
  io.afterFlush = () => writeFileSync(join(dir, 'result.txt'), 'a longer report')
  expect(() => register('result.txt', 'small')).toThrow('Artifact changed during capture')
  expect(files.links('source', 't')).toEqual([])
})

it('binds each source export to the ticket, run, canonical path, byte count and exact SHA-256', () => {
  const sha256 = createHash('sha256').update(bundle).digest('hex')
  const approved = { ticketId: 't', runId: 'a', assignmentId: 'a', path: 'backup.dat', sha256, bytes: bundle.length }
  const calls: unknown[] = []
  let run = 'a'
  const { files, register } = task({ assignmentId: () => run, authorizeSourceExport: item => {
    calls.push(item)
    return item.ticketId === approved.ticketId && item.runId === approved.runId && item.path === approved.path &&
      item.sha256 === approved.sha256 && item.bytes === approved.bytes
  } })
  expect(register('backup.dat', bundle)).toHaveLength(1)
  expect(calls).toEqual([approved])
  expect(() => register('other.dat', bundle)).toThrow(new Error(explanation))
  expect(() => register('backup.dat', Buffer.from(bundle.toString().replace('main', 'next')))).toThrow(new Error(explanation))
  writeFileSync(join(files.directory('other'), 'backup.dat'), bundle)
  expect(() => files.register('other', [{ path: 'backup.dat' }])).toThrow(new Error(explanation))
  run = 'different-run'
  expect(() => register('backup.dat', bundle)).toThrow(new Error(explanation))
  expect(calls).toHaveLength(5)
})


function versionFiles(root: string) {
  const dir = join(root, 'task-artifact-versions')
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(name => join(dir, name))
    .filter(path => lstatSync(path).isFile())
}

it.each(['direct', 'staged'])('checks every text and PNG byte with the grant owner before %s publication', async mode => {
  const binding = { instanceId: 'studio', ticketId: 't', assignmentId: 'a' }
  const bodies = [
    { path: 'readme.txt', bytes: Buffer.from('核对原图\n') },
    { path: 'image.png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') },
  ]
  const versions = bodies.map(({ path, bytes }) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }))
  const digest = createHash('sha256').update(JSON.stringify(versions.toSorted((a, b) => a.path.localeCompare(b.path)))).digest('hex')
  const outputs = versions.map(version => ({ ...binding, version: { ...version, bundle: digest } }))
  const visible: number[] = []
  const verify = vi.fn((input: MaterialConstraintInput): boolean => {
    visible.push(files.links('studio', 't').length)
    return input.outputs?.length === outputs.length && outputs.every(expected =>
      input.outputs?.some(({ version }) => version.path === expected.version.path && version.sha256 === expected.version.sha256))
  })
  const { files, dir } = task({ instanceId: 'studio', assignmentId: () => 'a', constraintsRequired: true,
    materialGrants: { listFinalizedArtifacts: vi.fn(), authorizeMaterialGrant: vi.fn(), resumeCopy: vi.fn(),
      verifyHostAttestedConstraints: verify } })
  for (const { path, bytes } of bodies) writeFileSync(join(dir, path), bytes)
  const artifacts = bodies.map(({ path }) => ({ path }))
  if (mode === 'direct') files.register('t', artifacts)
  else {
    const staged = await files.stageRegistration('t', artifacts)
    expect(verify).toHaveBeenCalledOnce()
    expect(files.links('studio', 't')).toEqual([])
    staged.commit()
    expect(verify).toHaveBeenCalledTimes(2)
  }
  expect(verify).toHaveBeenCalled()
  for (const [input] of verify.mock.calls) expect(input).toMatchObject({
    ...binding, stage: 'registration', constraintsRequired: true, bundle: digest, outputs,
  })
  expect(visible.every(count => count === 0)).toBe(true)
  expect(files.verificationOutputs(binding)).toEqual(outputs)
  const changed = Buffer.from(bodies[1]!.bytes)
  changed[changed.length - 1] = changed.at(-1)! ^ 1
  writeFileSync(join(dir, 'image.png'), changed)
  if (mode === 'direct') expect(() => files.register('t', artifacts)).toThrow(/复用/)
  else await expect(files.stageRegistration('t', artifacts)).rejects.toMatchObject({ code: 'MUST_REUSE' })
  expect(files.verificationOutputs(binding)).toEqual(outputs)
})

it('rejects a mismatched bundle or altered candidate before asking the host to verify reuse', () => {
  const verify = vi.fn(() => true)
  const binding = { instanceId: 'studio', ticketId: 't', assignmentId: 'a' }
  const version = { path: 'draft.txt', sha256: createHash('sha256').update('A').digest('hex'), size: 1 }
  const digest = createHash('sha256').update(JSON.stringify([version])).digest('hex')
  const check = (candidate: typeof version & { bundle: string }) => verifyHostAttestedConstraints(
    { constraintsRequired: true, verifyHostAttestedConstraints: verify },
    { ...binding, stage: 'registration', bundle: digest, outputs: [{ ...binding, version: candidate }] })
  expect(() => check({ ...version, bundle: '0'.repeat(64) })).toThrow(/复用/)
  expect(() => check({ ...version, bundle: digest, size: 2 })).toThrow(/复用/)
  expect(verify).not.toHaveBeenCalled()
  check({ ...version, bundle: digest })
  expect(verify).toHaveBeenCalledOnce()
})

it('discards the direct registration proof for the original owner if the live assignment changes', () => {
  let assignmentId = 'a'
  const discardReuseProof = vi.fn()
  const verify = vi.fn((_input: MaterialConstraintInput) => { assignmentId = 'other'; return true })
  const { files, register } = task({ instanceId: 'studio', assignmentId: () => assignmentId,
    constraintsRequired: true, verifyHostAttestedConstraints: verify, discardReuseProof })
  expect(() => register('report.txt', 'original')).toThrow('Artifact assignment changed')
  const { outputs } = verify.mock.calls[0]![0]
  expect(discardReuseProof).toHaveBeenCalledOnce()
  expect(discardReuseProof.mock.calls[0]![0]).toMatchObject({ instanceId: 'studio', ticketId: 't', assignmentId: 'a',
    bundle: outputs![0]!.version.bundle, outputs })
  expect(files.links('studio', 't')).toEqual([])
})

it('discards a provisional grant once on SQLite rollback and preserves a later committed proof', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sj-reuse-proof-'))
  roots.push(root)
  const store = new Store(join(root, 'owner.sqlite'))
  try {
    const verify = vi.fn((_input: MaterialConstraintInput) => true), discardReuseProof = vi.fn()
    const files = new TaskFiles(root, root, { store, instanceId: 'studio', assignmentId: () => 'a', constraintsRequired: true,
      materialGrants: { listFinalizedArtifacts: vi.fn(), authorizeMaterialGrant: vi.fn(), resumeCopy: vi.fn(),
        verifyHostAttestedConstraints: verify, discardReuseProof } })
    const path = 'report.txt', file = join(files.directory('t'), path)
    writeFileSync(file, 'A')
    const rejected = await files.stageRegistration('t', [{ path }])
    expect(() => store.atomic(() => { rejected.commit(); throw new Error('rejected report') })).toThrow('rejected report')
    rejected.discard()
    const { outputs } = verify.mock.calls[0]![0]
    expect(discardReuseProof).toHaveBeenCalledOnce()
    expect(discardReuseProof.mock.calls[0]![0]).toMatchObject({ instanceId: 'studio', ticketId: 't', assignmentId: 'a',
      bundle: outputs![0]!.version.bundle, outputs })
    expect(versionFiles(root)).toEqual([])
    writeFileSync(file, 'B')
    const accepted = await files.stageRegistration('t', [{ path }])
    store.atomic(accepted.commit)
    rejected.discard()
    accepted.discard()
    const identical = await files.stageRegistration('t', [{ path }])
    identical.discard()
    expect(discardReuseProof).toHaveBeenCalledOnce()
    expect(files.links('studio', 't')[0]!.version).toMatchObject({ sha256: createHash('sha256').update('B').digest('hex') })
  } finally { store.close() }
})

it('prepares outside SQLite and publishes the very same staged inode without synchronous content I/O', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sj-registration-'))
  roots.push(root)
  const store = new Store(join(root, 'owner.sqlite'))
  try {
    const files = new TaskFiles(root, root, { store, assignmentId: () => 'a' })
    const dir = files.directory('t')
    const body = Buffer.alloc(4 * 1024 * 1024, 0x61)
    writeFileSync(join(dir, 'report.data'), body)
    const input: Parameters<TaskFiles['register']>[0] = { ticketId: 't', artifacts: [{ path: 'report.data' }] }
    let yielded = false
    setImmediate(() => { yielded = true })
    io.forbidSyncContent = true
    const staged = await files.stageRegistration(input)
    expect(yielded).toBe(true)
    expect(files.links('producer', 't')).toEqual([])
    const [temp] = versionFiles(root)
    expect(temp).toMatch(/\.tmp$/)
    const stamp = lstatSync(temp!, { bigint: true })
    store.atomic(() => {
      expect(staged.commit()).toEqual(input.artifacts)
      expect(files.links('producer', 't')).toHaveLength(1)
      io.forbidSyncContent = false // afterCommit writes the HTTP index after SQLite releases the savepoint.
    })
    staged.discard()
    const final = versionFiles(root)
    expect(final).toHaveLength(1)
    expect(final[0]).toMatch(/report\.data$/)
    expect(lstatSync(final[0]!, { bigint: true }).ino).toBe(stamp.ino)
    expect(files.links('producer', 't')[0]!.version?.sha256).toBe(createHash('sha256').update(body).digest('hex'))
    const again = await files.stageRegistration('t', input.artifacts)
    store.atomic(() => {
      io.forbidSyncContent = true
      again.commit()
      io.forbidSyncContent = false
    })
    expect(versionFiles(root)).toEqual(final)
    expect(files.links('producer', 't')).toHaveLength(1)
    await expect(store.atomic(() => files.stageRegistration(input))).rejects.toThrow('before opening the write transaction')
  } finally { store.close() }
})

it('discards temporary files, never exposes a failed batch, and detects an edit between staging and commit', async () => {
  const { root, files, dir } = task()
  const artifacts = [{ path: 'notes' }, { path: 'other' }]
  writeFileSync(join(dir, 'notes'), 'first')
  writeFileSync(join(dir, 'other'), 'last')
  const discarded = await files.stageRegistration('t', artifacts)
  expect(versionFiles(root)).toHaveLength(2)
  discarded.discard()
  discarded.discard()
  expect(versionFiles(root)).toEqual([])
  expect(discarded.commit).toThrow('already closed')
  const changed = await files.stageRegistration({ ticketId: 't', artifacts })
  writeFileSync(join(dir, 'other'), 'edit')
  expect(changed.commit).toThrow('Artifact changed during capture')
  expect(versionFiles(root)).toEqual([])
  writeFileSync(join(dir, 'other'), pythonZip.lzma.nested)
  await expect(files.stageRegistration('t', artifacts)).rejects.toThrow(explanation)
  expect(versionFiles(root)).toEqual([])
  expect(files.links('producer', 't')).toEqual([])
})

it('discards a rolled-back registration without removing a previously committed version', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sj-registration-rollback-'))
  roots.push(root)
  const store = new Store(join(root, 'owner.sqlite'))
  try {
    const files = new TaskFiles(root, root, { store, assignmentId: () => 'a' })
    const dir = files.directory('t')
    writeFileSync(join(dir, 'saved'), 'saved')
    writeFileSync(join(dir, 'pending'), 'pending')
    const first = await files.stageRegistration('t', [{ path: 'saved' }])
    store.atomic(first.commit)
    const saved = versionFiles(root)
    const staged = await files.stageRegistration('t', [{ path: 'saved' }, { path: 'pending' }])
    expect(() => store.atomic(() => { staged.commit(); throw new Error('rejected report') })).toThrow('rejected report')
    staged.discard()
    expect(versionFiles(root)).toEqual(saved)
    expect(files.links('producer', 't').map(item => item.version?.path)).toEqual(['saved'])
  } finally { store.close() }
})

it('rechecks the current assignment and exact export approval before publishing', async () => {
  let authorized = true, assignment = 'a'
  const { root, files, dir } = task({ assignmentId: () => assignment, authorizeSourceExport: () => authorized })
  writeFileSync(join(dir, 'data'), bundle)
  const revoked = await files.stageRegistration('t', [{ path: 'data' }])
  authorized = false
  expect(revoked.commit).toThrow(new Error(explanation))
  authorized = true
  const moved = await files.stageRegistration('t', [{ path: 'data' }])
  assignment = 'b'
  expect(moved.commit).toThrow('Artifact assignment changed')
  expect(versionFiles(root)).toEqual([])
})

it('checks both legacy ZIP codecs on the asynchronous path and rejects corrupt headers without claiming to find code', async () => {
  const { files, dir, root } = task()
  for (const codec of ['bzip', 'lzma'] as const) {
    const path = codec + '.zip'
    writeFileSync(join(dir, path), pythonZip[codec].clean)
    const prepared = await files.stageRegistration('t', [{ path }])
    prepared.discard()
    for (const data of [pythonZip[codec].bundle, pythonZip[codec].nested]) {
      writeFileSync(join(dir, path), data)
      await expect(files.stageRegistration('t', [{ path }])).rejects.toThrow(new Error(explanation))
    }
    const bad = zip(1, 'readme.txt', metrics, codec === 'bzip' ? 12 : 14, false)
    bad[30 + 'readme.txt'.length + (codec === 'bzip' ? 0 : 2)] = 0
    writeFileSync(join(dir, path), bad)
    await expect(files.stageRegistration('t', [{ path }])).rejects.toThrow('暂不支持读取这种压缩格式')
  }
  expect(versionFiles(root)).toEqual([])
})

it('shares the expansion limit across asynchronously staged gzip files and removes both copies on failure', async () => {
  const { files, dir, root } = task()
  const block = gzipSync(Buffer.alloc(1024 * 1024))
  const packed = Buffer.concat([gzipSync(tarHeader('data', 256 * 1024 * 1024)),
    ...Array<Buffer>(256).fill(block), gzipSync(endTar)])
  const artifacts = ['one.tgz', 'two.tgz'].map(path => ({ path }))
  for (const item of artifacts) writeFileSync(join(dir, item.path), packed)
  await expect(files.stageRegistration('t', artifacts)).rejects.toThrow('这批文件解压后的内容过大')
  expect(versionFiles(root)).toEqual([])
}, 30_000)

it('enforces the deadline during cold versionRange verification and during a cached range read', () => {
  const { root, register } = task()
  register('result.dat', Buffer.alloc(512 * 1024, 42))
  const [snapshot] = versionFiles(root)
  const original = lstatSync(snapshot!, { bigint: true })
  const reader = new TaskFiles(root, root, { assignmentId: () => 'a' })
  const version = reader.links('source', 't')[0]!.version!
  const read = () => reader.read({ artifact: { instanceId: 'source', ticketId: 't', assignmentId: 'a', version }, offset: 0, limit: 64 })
  let time = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
  try {
    io.afterRead = () => { time += 15001 }
    expect(read).toThrow('检查文件超时')
    expect(lstatSync(snapshot!, { bigint: true }).ino).toBe(original.ino)
    io.afterRead = undefined
    expect(read().nextOffset).toBe(64)
    io.afterRead = () => { time += 15001 }
    expect(read).toThrow('检查文件超时')
    expect(lstatSync(snapshot!, { bigint: true }).ino).toBe(original.ino)
    io.afterRead = undefined
    expect(read().nextOffset).toBe(64)
  } finally { clock.mockRestore() }
})

it('verifies and slices a plain snapshot beyond 512 MiB without spending the archive expansion quota', () => {
  // Model a previously registered sparse file on restart, without writing 512 MiB of zeros.
  const { root, dir } = task()
  const offset = 512 * 1024 * 1024, tail = Buffer.from('end of report')
  const hash = createHash('sha256'), zeros = Buffer.alloc(1024 * 1024)
  for (let bytes = 0; bytes < offset; bytes += zeros.length) hash.update(zeros)
  const version = { path: 'report.dat', sha256: hash.update(tail).digest('hex'), size: offset + tail.length }
  const digest = (id: string) => createHash('sha256').update(id).digest('hex')
  const snapshot = join(root, 'task-artifact-versions', digest('t'), digest('a'), version.sha256, version.path)
  mkdirSync(dirname(snapshot), { recursive: true })
  const fd = openSync(snapshot, 'wx')
  try { writeSync(fd, tail, 0, tail.length, offset) } finally { closeSync(fd) }
  const item = { path: version.path }
  const record = { workspace: dir, artifacts: [item], versions: [{ ...item, assignmentId: 'a', version }] }
  writeFileSync(join(root, 'task-files.json'), JSON.stringify({ version: 1, tasks: { t: record } }))
  const reader = new TaskFiles(root, root, { assignmentId: () => 'a' })
  const artifact = { instanceId: 'source', ticketId: 't', assignmentId: 'a', version }
  const slice = (start: number) => Buffer.from(reader.read({ artifact, offset: start, limit: tail.length }).data, 'base64')
  expect(slice(0)).toEqual(zeros.subarray(0, tail.length))
  expect(slice(offset)).toEqual(tail)
  expect(slice(offset)).toEqual(tail)
  expect(lstatSync(snapshot).size).toBe(version.size)
}, 30_000)

it('starts a fresh commit deadline after a minute waiting outside registration', async () => {
  const { files, dir } = task()
  const artifacts = [{ path: 'report.txt' }]
  writeFileSync(join(dir, 'report.txt'), 'ready')
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const staged = await files.stageRegistration('t', artifacts)
    now += 60_000
    expect(staged.commit()).toEqual(artifacts)
    expect(files.links('source', 't')[0]!.version?.size).toBe(5)
  } finally { clock.mockRestore() }
})

it('times out a slow export recheck within commit and removes the uncommitted snapshot', async () => {
  let now = 0, checks = 0
  const { files, root, dir } = task({ assignmentId: () => 'a', authorizeSourceExport: () => {
    if (++checks === 2) now += 5001
    return true
  } })
  writeFileSync(join(dir, 'export.dat'), bundle)
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const staged = await files.stageRegistration('t', [{ path: 'export.dat' }])
    expect(staged.commit).toThrow('检查文件超时')
    expect(checks).toBe(2)
    expect(versionFiles(root)).toEqual([])
    expect(files.links('source', 't')).toEqual([])
  } finally { clock.mockRestore() }
})

it('rejects staging that runs past its deadline and removes all private files', async () => {
  let now = 0
  const { files, root, dir } = task({ assignmentId: () => 'a', authorizeSourceExport: item => {
    if (item.path === 'two.txt') now = 15001
    return false
  } })
  const artifacts = [{ path: 'one.txt' }, { path: 'two.txt' }]
  for (const item of artifacts) writeFileSync(join(dir, item.path), 'text')
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    await expect(files.stageRegistration('t', artifacts)).rejects.toThrow('检查文件超时')
    expect(versionFiles(root)).toEqual([])
  } finally { clock.mockRestore() }
})
