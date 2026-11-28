import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REGISTRY_PATH = path.join(ROOT, 'src/data/source-registry.json')
const AUTOMATED_REGISTRY_PATH = path.join(ROOT, 'src/data/auto-sources.json')
const SNAPSHOT_PATH = path.join(ROOT, 'src/data/source-snapshot.json')
const EVIDENCE_LEVELS = new Set(['decision', 'official-announcement', 'authority-page', 'secondary'])

function issue(code, pathName, message) {
  return { code, path: pathName, message }
}

function isHttps(url) {
  return typeof url === 'string' && /^https:\/\/[^\s]+$/i.test(url)
}

export function mergeSourceManifests(baseSources, automatedSources) {
  const byId = new Map((baseSources ?? []).map((source) => [source.id, source]))
  for (const source of automatedSources ?? []) byId.set(source.id, source)
  return [...byId.values()]
}

export function validateGeneratedArtifacts(matters, sources, reviews) {
  const issues = []
  const sourceIds = new Set((sources ?? []).map((source) => source.id))
  const matterIds = new Set()
  for (const source of sources ?? []) {
    if (!String(source.id).startsWith('auto-')) issues.push(issue('generated-source-id-not-stable', `generated.sources.${source.id}`, `Generated source id must use the auto- prefix: ${source.id}`))
    if (!isHttps(source.url)) issues.push(issue('generated-source-url-not-https', `generated.sources.${source.id}.url`, `Generated source URL must use HTTPS: ${source.url}`))
  }
  for (const matter of matters ?? []) {
    if (matterIds.has(matter.id)) issues.push(issue('generated-duplicate-matter-id', `generated.matters.${matter.id}`, `Duplicate generated matter id: ${matter.id}`))
    matterIds.add(matter.id)
    if (!String(matter.id).startsWith('auto-')) issues.push(issue('generated-matter-id-not-stable', `generated.matters.${matter.id}`, `Generated matter id must use the auto- prefix: ${matter.id}`))
    if (matter.regime !== 'ai-act') issues.push(issue('generated-matter-not-ai-act', `generated.matters.${matter.id}.regime`, 'Generated matters must be AI Act matters'))
    if (!matter.sources?.length) issues.push(issue('generated-matter-without-source', `generated.matters.${matter.id}.sources`, 'Generated matters must retain at least one source'))
    for (const source of matter.sources ?? []) {
      if (!sourceIds.has(source.id)) issues.push(issue('generated-unknown-source', `generated.matters.${matter.id}.sources.${source.id}`, `Generated matter source is not present in auto-sources: ${source.id}`))
    }
    for (const event of matter.events ?? []) {
      for (const sourceId of event.sourceIds ?? []) {
        if (!sourceIds.has(sourceId)) issues.push(issue('generated-unknown-event-source', `generated.matters.${matter.id}.events.${event.id ?? 'event'}`, `Generated event source is not present in auto-sources: ${sourceId}`))
      }
    }
    if (!reviews?.[matter.id]) issues.push(issue('generated-missing-review', `generated.review.${matter.id}`, `Generated matter has no automation review record: ${matter.id}`))
  }
  for (const matterId of Object.keys(reviews ?? {})) {
    if (!matterIds.has(matterId)) issues.push(issue('generated-unknown-review', `generated.review.${matterId}`, `Generated review references an unknown matter: ${matterId}`))
  }
  return issues
}

export function validateRegistryAndSnapshot(registry, snapshot, now = new Date()) {
  const issues = []
  const ids = new Set()
  for (const source of registry) {
    if (ids.has(source.id)) issues.push(issue('duplicate-source-id', `registry.${source.id}`, `Duplicate source id: ${source.id}`))
    ids.add(source.id)
    if (!isHttps(source.url)) issues.push(issue('source-url-not-https', `registry.${source.id}.url`, `Source URL must use HTTPS: ${source.url}`))
    if (!EVIDENCE_LEVELS.has(source.evidenceLevel)) issues.push(issue('invalid-evidence-level', `registry.${source.id}.evidenceLevel`, `Invalid evidence level: ${source.evidenceLevel}`))
  }

  const recordIds = new Set()
  for (const record of snapshot.records ?? []) {
    if (recordIds.has(record.sourceId)) issues.push(issue('duplicate-snapshot-source-id', `snapshot.${record.sourceId}`, `Duplicate snapshot source id: ${record.sourceId}`))
    recordIds.add(record.sourceId)
    if (!ids.has(record.sourceId)) issues.push(issue('snapshot-source-not-in-registry', `snapshot.${record.sourceId}`, `Snapshot source is not present in registry: ${record.sourceId}`))
    if (record.checkedAt && Number.isNaN(new Date(record.checkedAt).getTime())) issues.push(issue('invalid-snapshot-date', `snapshot.${record.sourceId}.checkedAt`, `Invalid snapshot date: ${record.checkedAt}`))
    if (record.ok === false && !record.error) issues.push(issue('failed-snapshot-without-error', `snapshot.${record.sourceId}`, 'A failed source snapshot must retain an error message'))
    const source = registry.find((candidate) => candidate.id === record.sourceId)
    if (source && record.ok && record.checkedAt) {
      const checkedAt = new Date(record.checkedAt)
      const intervalDays = source.refreshIntervalDays ?? 30
      const ageDays = (now.getTime() - checkedAt.getTime()) / (1000 * 60 * 60 * 24)
      if (!Number.isNaN(checkedAt.getTime()) && ageDays > intervalDays) issues.push(issue('stale-source-record', `snapshot.${record.sourceId}.checkedAt`, `Source refresh record is ${Math.floor(ageDays)} days old; maximum is ${intervalDays} days`))
    }
  }
  for (const source of registry) {
    if (!recordIds.has(source.id)) issues.push(issue('missing-snapshot-record', `snapshot.${source.id}`, `No refresh record exists for registry source: ${source.id}`))
  }
  if (!snapshot.generatedAt || Number.isNaN(new Date(snapshot.generatedAt).getTime())) issues.push(issue('invalid-snapshot-generated-at', 'snapshot.generatedAt', `Invalid snapshot generatedAt: ${snapshot.generatedAt}`))
  return issues
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

async function readOptionalJson(filePath, fallback) {
  try {
    return await readJson(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

async function main() {
  const registry = mergeSourceManifests(await readJson(REGISTRY_PATH), await readOptionalJson(AUTOMATED_REGISTRY_PATH, []))
  const snapshot = await readJson(SNAPSHOT_PATH)
  const automatedSources = await readOptionalJson(AUTOMATED_REGISTRY_PATH, [])
  const automatedMatters = await readOptionalJson(path.join(ROOT, 'src/data/auto-matters.json'), [])
  const automatedReviews = await readOptionalJson(path.join(ROOT, 'src/data/auto-editorial-review.json'), {})
  const issues = [
    ...validateRegistryAndSnapshot(registry, snapshot),
    ...validateGeneratedArtifacts(automatedMatters, automatedSources, automatedReviews),
  ]
  if (issues.length > 0) {
    for (const item of issues) console.error(`${item.code} at ${item.path}: ${item.message}`)
    process.exitCode = 1
    return
  }
  console.log(`Data validation passed: ${registry.length} sources, ${snapshot.records?.length ?? 0} refresh records, ${automatedMatters.length} automated matters.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
