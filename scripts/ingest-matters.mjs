import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_DISCOVERY_REGISTRY = path.join(ROOT, 'src/data/discovery-registry.json')
const DEFAULT_OUTPUT_DIR = path.join(ROOT, 'src/data')
const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_RETRIES = 2
const DEFAULT_RETRY_DELAY_MS = 600
const DEFAULT_CONCURRENCY = 4

const AI_ACT_SIGNAL = /\b(?:AI Act|Artificial Intelligence Act|Regulation\s*\(EU\)\s*2024\/1689|KI[- ]Verordnung|KI[- ]VO)\b/i
const ADJACENT_SIGNALS = [
  /\bGDPR\b/i,
  /\bGeneral Data Protection Regulation\b/i,
  /\bconsumer protection\b/i,
  /\bconsumer rights?\b/i,
  /\bDigital Markets Act\b/i,
  /\bDMA\b/i,
  /\bDigital Services Act\b/i,
  /\bDSA\b/i,
]
const AI_ACT_ACTION_SIGNAL = /\b(?:article|implementation|enforcement|enforce|compliance|obligation|obligations|prohibited practice|high[- ]risk|transparency|general[- ]purpose|GPAI|market surveillance|AI Office|information request|request for information|formal investigation|investigation|inquiry|complaint|serious incident|incident report|corrective measure|remedial|fine|penalty|sanction|guidance|guidelines|framework)\b/i
const TRACKING_QUERY_KEYS = /^(?:utm_[^=]+|fbclid|gclid|mc_cid|mc_eid)$/i

function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_match, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function stripTags(value) {
  return decodeEntities(String(value ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function normalizeDate(value) {
  if (!value) return undefined
  const text = String(value).trim()
  const timestamp = Date.parse(text)
  if (Number.isNaN(timestamp)) return undefined
  return new Date(timestamp).toISOString().slice(0, 10)
}

function safeUrl(value, base) {
  try {
    const url = new URL(String(value), base)
    if (url.protocol !== 'https:') return undefined
    return url
  } catch {
    return undefined
  }
}

export function canonicalizeUrl(value) {
  const url = safeUrl(value)
  if (!url) return undefined
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_QUERY_KEYS.test(key)) url.searchParams.delete(key)
  }
  url.hostname = url.hostname.toLowerCase()
  url.pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/'
  return url.toString()
}

export function stableArticleId(value) {
  const canonical = canonicalizeUrl(value)
  if (!canonical) throw new Error(`Cannot create a stable id for invalid URL: ${value}`)
  return `auto-${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`
}

function allowedPath(discovery, pathname, indexPath) {
  const prefixes = discovery.articlePathPrefixes ?? discovery.articlePathPrefix ?? [`${indexPath.replace(/\/$/, '')}/`]
  return (Array.isArray(prefixes) ? prefixes : [prefixes]).some((prefix) => pathname.startsWith(prefix))
}

function extractAttribute(tag, attribute) {
  const match = String(tag).match(new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
  return decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? '')
}

export function discoverCandidates(html, discovery) {
  const indexUrl = canonicalizeUrl(discovery.indexUrl)
  if (!indexUrl) return []
  const index = new URL(indexUrl)
  const candidates = new Map()
  const linkPattern = /<a\b[^>]*\bhref\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>[\s\S]*?<\/a>/gi
  for (const match of String(html ?? '').matchAll(linkPattern)) {
    const tag = match[0]
    const href = extractAttribute(tag, 'href')
    const url = safeUrl(href, index.href)
    if (!url || url.hostname.toLowerCase() !== String(discovery.allowedHost ?? index.hostname).toLowerCase()) continue
    if (!allowedPath(discovery, url.pathname, index.pathname)) continue
    const canonical = canonicalizeUrl(url.href)
    if (!canonical || candidates.has(canonical)) continue
    const title = stripTags(tag.replace(/^[\s\S]*?>/, '').replace(/<\/a>[\s\S]*$/, ''))
    if (!title) continue
    candidates.set(canonical, { url: canonical, title, discovery })
  }
  return [...candidates.values()]
}

export function dedupeArticles(articles) {
  const byUrl = new Map()
  for (const article of articles ?? []) {
    const url = canonicalizeUrl(article.url)
    if (!url || byUrl.has(url)) continue
    byUrl.set(url, { ...article, url })
  }
  return [...byUrl.values()]
}

function extractMeta(html, names) {
  for (const name of names) {
    const pattern = new RegExp(`<meta\\b[^>]*(?:name|property|itemprop)\\s*=\\s*["']${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`, 'i')
    const tag = String(html).match(pattern)?.[0]
    if (tag) {
      const value = extractAttribute(tag, 'content')
      if (value) return value
    }
  }
  return undefined
}

function extractJsonLdDate(html) {
  const blocks = String(html).matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
  for (const block of blocks) {
    try {
      const value = JSON.parse(block[1])
      const entries = Array.isArray(value) ? value : [value]
      for (const entry of entries) {
        const date = entry?.datePublished ?? entry?.dateModified
        if (date) return date
      }
    } catch {
      // JSON-LD is advisory; the page can still be classified from visible metadata.
    }
  }
  return undefined
}

function extractArticleDate(html) {
  return normalizeDate(
    extractMeta(html, ['article:published_time', 'datePublished', 'date', 'DC.date', 'dcterms.date'])
      ?? String(html).match(/<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["']/i)?.[1]
      ?? extractJsonLdDate(html),
  )
}

function firstSentence(text, fallback) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return fallback
  const sentence = clean.match(/^(.{40,320}?[.!?])(?:\s|$)/)?.[1]
  return sentence ?? clean.slice(0, 320)
}

function actionFor(text) {
  if (/\b(?:imposes?|imposed|received)\s+(?:an?\s+)?(?:administrative\s+)?(?:fine|penalty)|\bfined\b|\bpenalt(?:y|ies)\s+(?:decision|imposed)|\bsanction decision\b|\bsanctioned\b|\badministrative sanction\b/i.test(text)) {
    return { actionType: 'penalty', actionSubtype: 'sanction-decision', status: 'concluded' }
  }
  if (/\b(?:corrective measure|corrective measures|remedial action|remedial measures|order(?:ed)? to comply|compliance order)\b/i.test(text)) {
    return { actionType: 'remediation', actionSubtype: 'corrective-measure', status: 'follow-up' }
  }
  const formalInvestigation = /\b(?:formal investigation|non-compliance investigation|infringement investigation)\b/i.test(text)
  const formalInvestigationNegated = /\b(?:did not|didn't|not|no|without)\b[^.]{0,80}\b(?:formal investigation|non-compliance investigation|infringement investigation)\b/i.test(text)
  if (formalInvestigation && !formalInvestigationNegated) {
    return { actionType: 'investigation', actionSubtype: 'formal-investigation', status: 'ongoing' }
  }
  if (/\b(?:serious incident|incident report|loss[- ]of[- ]control)\b/i.test(text)) {
    return { actionType: 'investigation', actionSubtype: 'incident-review', status: 'ongoing' }
  }
  if (/\b(?:request(?:s)? for information|information request|inquiry|complaint|investigation|investigates?|probe)\b/i.test(text)) {
    return { actionType: 'investigation', actionSubtype: 'information-request', status: 'ongoing' }
  }
  return { actionType: 'guidance', actionSubtype: 'guidance', status: 'published' }
}

function scopeFor(text) {
  if (/\b(?:GPAI|general[- ]purpose|frontier model)\b/i.test(text)) return 'gpai'
  if (/\b(?:transparency|deepfake|labell?ing|synthetic content)\b/i.test(text)) return 'transparency'
  if (/\bhigh[- ]risk\b/i.test(text)) return 'high-risk'
  if (/\b(?:prohibited practice|prohibited system|banned practice)\b/i.test(text)) return 'prohibited-practices'
  if (/\b(?:governance|AI Office|market surveillance|implementation|enforcement framework)\b/i.test(text)) return 'governance'
  return 'other'
}

function legalBasisFor(text) {
  const values = [...String(text).matchAll(/\bArticle\s+\d+[A-Za-z]*(?:\(\d+\))?(?:\([a-z]\))?/gi)].map((match) => match[0].replace(/\s+/g, ' ').trim())
  const unique = [...new Set(values)]
  if (/Regulation\s*\(EU\)\s*2024\/1689/i.test(text)) unique.unshift('Regulation (EU) 2024/1689')
  return unique.length ? unique : ['AI Act']
}

function sourceFor(article) {
  const { discovery } = article
  return {
    id: stableArticleId(article.url),
    title: article.title.trim(),
    url: canonicalizeUrl(article.url),
    publisher: discovery.publisher,
    publishedAt: normalizeDate(article.publishedAt),
    evidenceLevel: 'official-announcement',
    refreshIntervalDays: 7,
  }
}

function matterFrom(article, source, action, now) {
  const publishedAt = normalizeDate(article.publishedAt)
  const verifiedAt = new Date(now).toISOString()
  const text = String(article.text ?? '').replace(/\s+/g, ' ').trim()
  const title = article.title.trim()
  const eventDate = publishedAt ?? normalizeDate(now) ?? '1970-01-01'
  const eventId = `${source.id}-event`
  return {
    id: source.id,
    title,
    shortTitle: title.length > 96 ? `${title.slice(0, 93).trimEnd()}...` : title,
    regime: 'ai-act',
    authorityLane: article.discovery.authorityLane,
    authorityName: article.discovery.authorityName,
    primaryAuthorityId: article.discovery.primaryAuthorityId,
    ...(article.discovery.memberState ? { memberState: article.discovery.memberState } : {}),
    currentActionType: action.actionType,
    currentActionSubtype: action.actionSubtype,
    status: action.status,
    subject: title,
    scope: scopeFor(`${title} ${text}`),
    legalBasis: legalBasisFor(`${title} ${text}`),
    summary: firstSentence(text, title),
    inclusionNote: 'Accepted automatically because the source is an official authority publication with an explicit AI Act signal. No manual review is required.',
    firstPublishedAt: publishedAt,
    lastUpdatedAt: publishedAt,
    lastVerifiedAt: verifiedAt,
    dateBasis: 'source-published',
    events: [{
      id: eventId,
      date: eventDate,
      label: action.actionType === 'guidance' ? 'Official publication captured' : `${action.actionType[0].toUpperCase()}${action.actionType.slice(1)} signal captured`,
      detail: firstSentence(text, title),
      actionType: action.actionType,
      actionSubtype: action.actionSubtype,
      sourceIds: [source.id],
      citation: title,
      isTrackerCapture: false,
    }],
    sources: [source],
  }
}

export function buildMatter(result, now = new Date()) {
  if (!result?.accepted) return undefined
  if (result.matter) {
    return {
      ...result.matter,
      lastVerifiedAt: new Date(now).toISOString(),
    }
  }
  return matterFrom(result.article, result.source, result.action, now)
}

export function classifyArticle({ title, text, url, publishedAt, discovery }) {
  const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (!cleanTitle) return { accepted: false, reason: 'missing-title' }
  const normalizedDate = normalizeDate(publishedAt)
  if (!normalizedDate) return { accepted: false, reason: 'missing-published-date' }
  const signalText = `${cleanTitle} ${String(text ?? '').slice(0, 1500)}`
  const hasAiActSignal = AI_ACT_SIGNAL.test(signalText)
  const hasAdjacentSignal = ADJACENT_SIGNALS.some((pattern) => pattern.test(signalText))
  if (!hasAiActSignal && hasAdjacentSignal) return { accepted: false, reason: 'adjacent-regime-only' }
  if (!hasAiActSignal || !AI_ACT_ACTION_SIGNAL.test(signalText)) return { accepted: false, reason: 'missing-ai-act-signal' }
  const article = { title: cleanTitle, text: String(text ?? ''), url, publishedAt: normalizedDate, discovery }
  const action = actionFor(signalText)
  const source = sourceFor(article)
  const matter = matterFrom(article, source, action, normalizedDate)
  const review = {
    status: 'verified',
    reviewedAt: normalizedDate,
    reviewer: 'automation:official-source-rules',
    note: 'Accepted by deterministic official-source AI Act rules; no manual review required.',
  }
  return { accepted: true, article, action, matter, source, sources: [source], review }
}

export function extractArticlePage(html, candidate) {
  const pageTitle = extractMeta(html, ['og:title', 'twitter:title'])
    ?? stripTags(String(html).match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i)?.[0] ?? '')
  const title = pageTitle?.trim() || candidate.title
  const body = stripTags(html)
  return {
    ...candidate,
    title: title || candidate.title,
    text: body,
    publishedAt: extractArticleDate(html) ?? candidate.publishedAt,
  }
}

export function ingestArticles({ articles = [], existingMatters = [], existingSources = [], existingReviews = {}, now = new Date() } = {}) {
  const acceptedMatters = new Map(existingMatters.map((matter) => [matter.id, matter]))
  const acceptedSources = new Map(existingSources.map((source) => [source.id, source]))
  const reviews = { ...existingReviews }
  const rejected = []
  for (const article of dedupeArticles(articles)) {
    const result = classifyArticle(article)
    if (!result.accepted) {
      rejected.push({ url: article.url, title: article.title, reason: result.reason })
      continue
    }
    const matter = buildMatter(result, now)
    acceptedMatters.set(matter.id, matter)
    acceptedSources.set(result.source.id, result.source)
    reviews[matter.id] = result.review
  }
  const matters = [...acceptedMatters.values()].sort((left, right) => `${right.lastUpdatedAt}-${right.id}`.localeCompare(`${left.lastUpdatedAt}-${left.id}`))
  const sources = [...acceptedSources.values()].sort((left, right) => left.id.localeCompare(right.id))
  return { matters, sources, reviews, rejected }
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

function parseArgs(argv) {
  const result = { allowFailures: false, maxItems: 30, timeoutMs: DEFAULT_TIMEOUT_MS, retries: DEFAULT_RETRIES, retryDelayMs: DEFAULT_RETRY_DELAY_MS, concurrency: DEFAULT_CONCURRENCY, discoveryPath: DEFAULT_DISCOVERY_REGISTRY, outputDir: DEFAULT_OUTPUT_DIR }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--allow-failures') result.allowFailures = true
    else if (arg === '--max-items') result.maxItems = Number(argv[++index])
    else if (arg === '--timeout-ms') result.timeoutMs = Number(argv[++index])
    else if (arg === '--retries') result.retries = Number(argv[++index])
    else if (arg === '--retry-delay-ms') result.retryDelayMs = Number(argv[++index])
    else if (arg === '--concurrency') result.concurrency = Number(argv[++index])
    else if (arg === '--discovery-registry') result.discoveryPath = path.resolve(argv[++index])
    else if (arg === '--output-dir') result.outputDir = path.resolve(argv[++index])
    else if (arg === '--help') result.help = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  return result
}

function retryable(status) {
  return status === 429 || status >= 500
}

async function fetchText(url, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES, retryDelayMs = DEFAULT_RETRY_DELAY_MS, sleep = (delay) => new Promise((resolve) => setTimeout(resolve, delay)) } = {}) {
  let lastError
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'ai-act-tracker-ingest/1.0' },
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      })
      const body = await response.text()
      if (!response.ok && retryable(response.status) && attempt <= retries) {
        await sleep(Math.min(retryDelayMs * 2 ** (attempt - 1), 10000))
        continue
      }
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
      return body
    } catch (error) {
      lastError = error
      if (attempt <= retries) {
        await sleep(Math.min(retryDelayMs * 2 ** (attempt - 1), 10000))
        continue
      }
    }
  }
  throw lastError ?? new Error(`Unable to fetch ${url}`)
}

async function mapWithConcurrency(items, worker, concurrency = DEFAULT_CONCURRENCY) {
  const results = Array(items.length)
  let next = 0
  const count = Math.max(1, Math.min(Number.isFinite(concurrency) ? Math.floor(concurrency) : DEFAULT_CONCURRENCY, items.length || 1))
  const run = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: count }, run))
  return results
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: npm run ingest:data -- [--allow-failures] [--max-items 30] [--timeout-ms 15000] [--retries 2] [--retry-delay-ms 600] [--concurrency 4]')
    return
  }
  const discoveries = await readJson(options.discoveryPath)
  const candidates = []
  const failures = []
  for (const discovery of discoveries) {
    try {
      const html = await fetchText(discovery.indexUrl, options)
      candidates.push(...discoverCandidates(html, discovery))
    } catch (error) {
      failures.push({ url: discovery.indexUrl, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  const uniqueCandidates = dedupeArticles(candidates).slice(0, Math.max(0, options.maxItems))
  const fetched = await mapWithConcurrency(uniqueCandidates, async (candidate) => {
    try {
      const html = await fetchText(candidate.url, options)
      return extractArticlePage(html, candidate)
    } catch (error) {
      failures.push({ url: candidate.url, reason: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }, options.concurrency)
  const output = options.outputDir
  const result = ingestArticles({
    articles: fetched.filter(Boolean),
    existingMatters: await readOptionalJson(path.join(output, 'auto-matters.json'), []),
    existingSources: await readOptionalJson(path.join(output, 'auto-sources.json'), []),
    existingReviews: await readOptionalJson(path.join(output, 'auto-editorial-review.json'), {}),
    now: new Date(),
  })
  await writeFile(path.join(output, 'auto-matters.json'), `${JSON.stringify(result.matters, null, 2)}\n`, 'utf8')
  await writeFile(path.join(output, 'auto-sources.json'), `${JSON.stringify(result.sources, null, 2)}\n`, 'utf8')
  await writeFile(path.join(output, 'auto-editorial-review.json'), `${JSON.stringify(result.reviews, null, 2)}\n`, 'utf8')
  console.log(`Ingested ${result.matters.length} auto matters; ${result.sources.length} auto sources; ${result.rejected.length} rejected; ${failures.length} fetch failures`)
  if (failures.length && !options.allowFailures) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

