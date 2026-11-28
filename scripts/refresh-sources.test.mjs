import { describe, expect, it } from 'vitest'
import { extractTitle, mergeSourceManifests, parseArgs, refreshSources } from './refresh-sources.mjs'
import { mergeSourceManifests as mergeValidatedSourceManifests, validateGeneratedArtifacts, validateRegistryAndSnapshot } from './validate-data.mjs'

describe('refresh-sources', () => {
  it('combines the base registry with generated official sources', () => {
    const base = [{ id: 'base', url: 'https://example.com/base' }]
    const automated = [{ id: 'auto', url: 'https://example.com/auto' }]

    expect(mergeSourceManifests(base, automated)).toEqual([...base, ...automated])
    expect(mergeSourceManifests(base, [{ ...automated[0], url: 'https://example.com/updated' }])).toHaveLength(2)
    expect(mergeValidatedSourceManifests(base, automated)).toEqual([...base, ...automated])
  })

  it('extracts and decodes an HTML title', () => {
    expect(extractTitle('<html><head><title>  Official &amp; source  </title></head></html>')).toBe('Official & source')
  })

  it('retains per-source success and failure records', async () => {
    const sources = [
      { id: 'ok', url: 'https://example.com/ok' },
      { id: 'bad', url: 'https://example.com/bad' },
    ]
    const snapshot = await refreshSources({
      sources,
      now: new Date('2026-11-20T00:00:00Z'),
      retries: 0,
      fetchImpl: async (url) => {
        if (url.endsWith('/bad')) throw new Error('network unavailable')
        return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<title>OK page</title>' }
      },
    })

    expect(snapshot.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: 'ok', ok: true, httpStatus: 200, title: 'OK page' }),
      expect.objectContaining({ sourceId: 'bad', ok: false, error: 'network unavailable' }),
    ]))
  })

  it('retries transient HTTP failures and records the successful attempt count', async () => {
    let calls = 0
    const waits = []
    const snapshot = await refreshSources({
      sources: [{ id: 'flaky', url: 'https://example.com/flaky' }],
      now: new Date('2026-11-20T00:00:00Z'),
      retries: 2,
      retryDelayMs: 10,
      sleep: async (delay) => waits.push(delay),
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) return { ok: false, status: 429, headers: { get: (name) => name === 'retry-after' ? '0' : 'text/html' }, text: async () => '' }
        return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<title>Recovered</title>' }
      },
    })

    expect(calls).toBe(2)
    expect(waits).toEqual([0])
    expect(snapshot.records[0]).toEqual(expect.objectContaining({ sourceId: 'flaky', ok: true, attempts: 2, title: 'Recovered' }))
  })

  it('parses refresh command options', () => {
    expect(parseArgs(['--fixture', 'fixture.json', '--allow-failures', '--timeout-ms', '5000'])).toEqual({
      manifestPath: undefined,
      outputPath: undefined,
      fixturePath: 'fixture.json',
      allowFailures: true,
      timeoutMs: 5000,
      retries: 2,
      retryDelayMs: 500,
      concurrency: 4,
    })
  })

  it('limits concurrent refreshes and exposes changed content hashes', async () => {
    let active = 0
    let maxActive = 0
    const sources = Array.from({ length: 5 }, (_, index) => ({ id: `source-${index}`, url: `https://example.com/${index}` }))
    const snapshot = await refreshSources({
      sources,
      concurrency: 2,
      now: new Date('2026-11-20T00:00:00Z'),
      retries: 0,
      previousSnapshot: { records: [{ sourceId: 'source-0', contentHash: 'old-hash' }] },
      fetchImpl: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 0))
        active -= 1
        return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<title>Changed</title>' }
      },
    })

    expect(maxActive).toBeLessThanOrEqual(2)
    expect(snapshot.records).toHaveLength(5)
    expect(snapshot.records[0]).toEqual(expect.objectContaining({ contentChanged: true, previousContentHash: 'old-hash' }))
  })

  it('rejects duplicate or unsafe registry entries and unknown snapshot sources', () => {
    const issues = validateRegistryAndSnapshot(
      [
      { id: 'duplicate', url: 'https://example.com/one', evidenceLevel: 'authority-page' },
        { id: 'duplicate', url: 'http://example.com/two', evidenceLevel: 'not-valid' },
      ],
      { generatedAt: '2026-11-20T00:00:00Z', records: [{ sourceId: 'missing', ok: true }] },
    )

    expect(issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(['duplicate-source-id', 'source-url-not-https', 'invalid-evidence-level', 'snapshot-source-not-in-registry', 'missing-snapshot-record']))
  })

  it('validates generated Matter/source/review joins before publication', () => {
    const source = { id: 'auto-source', url: 'https://example.com/auto', title: 'Auto source', publisher: 'Example', evidenceLevel: 'official-announcement' }
    const matter = {
      id: 'auto-matter',
      regime: 'ai-act',
      sources: [source],
      events: [{ sourceIds: ['auto-source'] }],
    }
    const review = { 'auto-matter': { status: 'verified', reviewedAt: '2026-11-29', reviewer: 'automation:official-source-rules', note: 'automatic' } }

    expect(validateGeneratedArtifacts([matter], [source], review)).toEqual([])
    expect(validateGeneratedArtifacts([{ ...matter, sources: [] }], [source], review).map((item) => item.code)).toContain('generated-matter-without-source')
  })

  it('rejects a successful but stale source snapshot', () => {
    const issues = validateRegistryAndSnapshot(
      [{ id: 'stale', url: 'https://example.com/stale', evidenceLevel: 'authority-page', refreshIntervalDays: 7 }],
      { generatedAt: '2026-11-20T00:00:00Z', records: [{ sourceId: 'stale', checkedAt: '2026-11-01T00:00:00Z', ok: true }] },
      new Date('2026-11-20T00:00:00Z'),
    )

    expect(issues.map((issue) => issue.code)).toContain('stale-source-record')
  })
})
