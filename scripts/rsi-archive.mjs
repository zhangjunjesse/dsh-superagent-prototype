import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'

// npm emits regular USTAR entries for this package. Never extract supplied paths or
// execute code from evidence. Reject unsupported extensions and ambiguous duplicates.
export function packageEntries(bytes) {
  const tar = gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 })
  const files = new Map()
  const names = new Set()
  assert.equal(tar.length % 512, 0)
  let offset = 0
  while (tar[offset]) {
    const header = tar.subarray(offset, offset + 512)
    const field = (start, length) => header.toString('utf8', start, start + length).split('\0')[0]
    function octal(start, length) {
      const value = field(start, length).trim()
      assert.match(value, /^[0-7]+$/)
      return Number.parseInt(value, 8)
    }
    assert.equal(field(257, 6), 'ustar')
    assert.equal(header[156], 48, 'Expected a regular file')
    const sum = header.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0)
    assert.equal(octal(148, 8), sum, 'Bad tar header checksum')
    const prefix = field(345, 155)
    const name = (prefix ? prefix + '/' : '') + field(0, 100)
    const size = octal(124, 12)
    offset += 512
    assert.ok(name.startsWith('package/'))
    const path = name.slice('package/'.length)
    for (const part of path.split('/')) {
      assert.ok(part && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part) && part.toLowerCase() !== '.artifacts', 'Unsafe archive path')
      assert.doesNotMatch(part, /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i)
    }
    assert.ok(!names.has(path.toLowerCase()), 'Duplicate archive path')
    names.add(path.toLowerCase())
    files.set(path, tar.subarray(offset, offset + size))
    offset += Math.ceil(size / 512) * 512
  }
  assert.ok(tar.length >= offset + 1024 && tar.subarray(offset).every(byte => byte === 0), 'Invalid tar ending')
  assert.ok(files.size, 'Empty archive')
  return files
}
