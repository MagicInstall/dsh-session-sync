/**
 * Small semantic-version helpers shared by the updater and the sync engine's
 * pluginVersion compatibility gate. Versions are the plugin's package.json
 * versions (vX.Y.Z) and may carry a prerelease suffix.
 */

/** Parse `vX.Y.Z[-pre][+build]`. Returns null for anything else. */
export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function comparable(value) {
  return typeof value === 'string' ? parseVersion(value) : value
}

/** Semantic-version comparison (major.minor.patch, then prerelease rules). */
export function compareVersions(left, right) {
  const a = comparable(left)
  const b = comparable(right)
  if (a === null || b === null) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const one = a.prerelease[index]
    const two = b.prerelease[index]
    if (one === undefined) return -1
    if (two === undefined) return 1
    if (one === two) continue
    const numericOne = /^\d+$/u.test(one)
    const numericTwo = /^\d+$/u.test(two)
    if (numericOne && numericTwo) return Number(one) > Number(two) ? 1 : -1
    if (numericOne !== numericTwo) return numericOne ? -1 : 1
    return one > two ? 1 : -1
  }
  return 0
}

export function isNewerVersion(candidate, current) {
  const result = compareVersions(candidate, current)
  return result === 1
}
