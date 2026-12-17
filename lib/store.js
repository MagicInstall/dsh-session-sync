/**
 * Low-level helpers for the session-sync bundle: hashing, zstd framing,
 * atomic JSON/batch writes, and safe path handling.
 */
import { createHash, randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function hasZstd() {
  return typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'
}

/** Encode one value as a path segment that cannot escape its parent directory. */
export function safeSegment(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (character) => (
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  ))
}

export function batchName(fromSeq, toSeq) {
  return `${String(fromSeq).padStart(9, '0')}-${String(toSeq).padStart(9, '0')}.jsonl.zst`
}

export function parseBatchName(name) {
  const match = /^(\d{9})-(\d{9})\.jsonl\.zst$/u.exec(name)
  if (match === null) return undefined
  return { fromSeq: Number(match[1]), toSeq: Number(match[2]) }
}

/** Compress a batch body. zstd when the runtime has it, gzip otherwise. */
export function packText(text) {
  const buffer = Buffer.from(text, 'utf8')
  return hasZstd() ? zlib.zstdCompressSync(buffer) : zlib.gzipSync(buffer)
}

export function unpackText(buffer) {
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(ZSTD_MAGIC)) {
    return zlib.zstdDecompressSync(buffer).toString('utf8')
  }
  return zlib.gunzipSync(buffer).toString('utf8')
}

/** Pack one batch: a metadata line followed by one JSON line per event. */
export function packBatch(meta, events) {
  const lines = [JSON.stringify(meta)]
  for (const event of events) lines.push(JSON.stringify(event))
  return packText(`${lines.join('\n')}\n`)
}

export function unpackBatch(buffer) {
  const text = unpackText(buffer)
  const lines = text.split('\n')
  const meta = JSON.parse(lines[0])
  const events = []
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '') continue
    events.push(JSON.parse(line))
  }
  return { meta, events }
}

/** Stable stringify for comparing stored events regardless of key order. */
export function canonicalJson(value) {
  return JSON.stringify(sortValue(value))
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value !== null && typeof value === 'object') {
    const result = {}
    for (const key of Object.keys(value).sort()) result[key] = sortValue(value[key])
    return result
  }
  return value
}

export function fingerprint(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export async function ensureDir(directory) {
  await fsp.mkdir(directory, { recursive: true })
}

export async function pathExists(target) {
  try {
    await fsp.access(target)
    return true
  } catch {
    return false
  }
}

export async function realpathOrNull(target) {
  try {
    return await fsp.realpath(target)
  } catch {
    return null
  }
}

export async function isDirectory(target) {
  try {
    const stat = await fsp.stat(target)
    return stat.isDirectory()
  } catch {
    return false
  }
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

let tempCounter = 0

export async function writeJsonAtomic(file, value) {
  await ensureDir(path.dirname(file))
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${tempCounter += 1}`
  await fsp.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fsp.rename(temp, file)
}

export async function writeFileAtomic(file, value) {
  await ensureDir(path.dirname(file))
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${tempCounter += 1}`
  await fsp.writeFile(temp, value)
  await fsp.rename(temp, file)
}

export async function listDirents(directory) {
  try {
    return await fsp.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

export function isInside(child, parent) {
  if (child === parent) return true
  return child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`)
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export function deviceFileName(id) {
  return `${safeSegment(id)}.json`
}

export function randomId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/gu, '').slice(0, 16)}`
}
