import { describe, expect, it } from 'vitest'
import {
  buildMatter,
  canonicalizeUrl,
  classifyArticle,
  dedupeArticles,
  discoverCandidates,
  stableArticleId,
  ingestArticles,
} from './ingest-matters.mjs'

const discovery = {
  id: 'discovery-eu-news',
  authorityLane: 'ai-office',
  authorityName: 'European Commission · AI Office',
  primaryAuthorityId: 'ai-office',
  publisher: 'European Commission · DG CONNECT',
  indexUrl: 'https://digital-strategy.ec.europa.eu/en/news',
  allowedHost: 'digital-strategy.ec.europa.eu',
}

function article(overrides = {}) {
  return {
    title: 'AI Act update',
    text: 'The European Commission published an official AI Act update under Article 50.',
    url: 'https://digital-strategy.ec.europa.eu/en/news/ai-act-update',
    publishedAt: '2026-11-29',
    discovery,
    ...overrides,
  }
}

describe('ingest-matters', () => {
  it.each([
    ['guidance', 'Commission publishes guidance on AI Act transparency obligations', 'The official AI Act guidance explains Article 50 transparency obligations.'],
    ['investigation', 'AI Office sends requests for information under the AI Act', 'The AI Office sent requests for information under Article 91 of the AI Act.'],
    ['remediation', 'AI Office orders corrective measures under the AI Act', 'The AI Office required corrective measures to address non-compliance with the AI Act.'],
    ['penalty', 'AI Office imposes a fine for AI Act non-compliance', 'The Commission imposed a fine in a decision for non-compliance with the AI Act.'],
  ])('accepts an official %s action with the correct subtype', (actionType, title, text) => {
    const result = classifyArticle(article({ title, text }))

    expect(result.accepted).toBe(true)
    expect(result.matter.currentActionType).toBe(actionType)
    expect(result.matter.sources[0].url).toBe(article({ title, text }).url)
  })

  it('keeps an information request out of the formal-investigation subtype', () => {
    const result = classifyArticle(article({
      title: 'AI Office requests information from GPAI providers under the AI Act',
      text: 'The AI Office sent requests for information and did not announce a formal investigation or infringement finding.',
    }))

    expect(result).toEqual(expect.objectContaining({ accepted: true }))
    expect(result.matter.currentActionSubtype).toBe('information-request')
  })

  it('accepts a formal investigation only when the article says so explicitly', () => {
    const result = classifyArticle(article({
      title: 'AI Office opens a formal investigation under the AI Act',
      text: 'The Commission opened a formal investigation into possible non-compliance with the AI Act.',
    }))

    expect(result.matter.currentActionSubtype).toBe('formal-investigation')
  })

  it.each([
    ['GDPR', 'The authority investigates an AI company under the GDPR.'],
    ['consumer protection', 'The authority opens a consumer protection case about an AI product.'],
    ['DMA', 'The Commission opens a DMA investigation into an AI platform.'],
    ['DSA', 'The Commission opens a DSA investigation into an AI platform.'],
  ])('rejects %s-only material', (_label, text) => {
    const result = classifyArticle(article({ title: `Investigation into AI company under ${_label}`, text }))

    expect(result).toEqual({ accepted: false, reason: 'adjacent-regime-only' })
  })

  it('rejects a generic AI article without an AI Act legal basis', () => {
    const result = classifyArticle(article({
      title: 'Commission announces a new AI research programme',
      text: 'The programme supports artificial intelligence research and innovation across Europe.',
    }))

    expect(result).toEqual({ accepted: false, reason: 'missing-ai-act-signal' })
  })

  it('rejects an article without a title or publication date', () => {
    expect(classifyArticle(article({ title: '', publishedAt: undefined })).accepted).toBe(false)
    expect(classifyArticle(article({ title: 'AI Act guidance', publishedAt: undefined })).reason).toBe('missing-published-date')
  })

  it('canonicalizes URLs and generates stable ids', () => {
    const first = 'https://digital-strategy.ec.europa.eu/en/news/ai-act-update?utm_source=test#section'
    const second = 'https://digital-strategy.ec.europa.eu/en/news/ai-act-update'

    expect(canonicalizeUrl(first)).toBe(second)
    expect(stableArticleId(first)).toBe(stableArticleId(second))
  })

  it('keeps only same-domain article links from a discovery page', () => {
    const html = `
      <a href="/en/news/ai-act-update">AI Act update</a>
      <a href="https://digital-strategy.ec.europa.eu/en/news/ai-act-update?utm_source=x">Duplicate</a>
      <a href="https://example.com/news/other">External</a>
      <a href="/en/policies/ai-act">Policy page</a>
    `

    expect(discoverCandidates(html, discovery)).toEqual([
      expect.objectContaining({ url: 'https://digital-strategy.ec.europa.eu/en/news/ai-act-update' }),
    ])
  })

  it('deduplicates articles by canonical URL', () => {
    const result = dedupeArticles([
      article({ url: 'https://digital-strategy.ec.europa.eu/en/news/ai-act-update?utm_medium=email' }),
      article({ url: 'https://digital-strategy.ec.europa.eu/en/news/ai-act-update' }),
    ])

    expect(result).toHaveLength(1)
    expect(result[0].url).toBe('https://digital-strategy.ec.europa.eu/en/news/ai-act-update')
  })

  it('builds a deterministic Matter and automation review record', () => {
    const result = classifyArticle(article({
      title: 'Commission publishes AI Act guidance',
      text: 'The official AI Act guidance explains Article 50 transparency obligations.',
    }))
    const matter = buildMatter(result, new Date('2026-11-29T00:00:00Z'))

    expect(matter.id).toMatch(/^auto-/)
    expect(matter.events[0].sourceIds).toEqual([matter.sources[0].id])
    expect(result.review).toEqual(expect.objectContaining({ status: 'verified', reviewer: 'automation:official-source-rules' }))
  })

  it('publishes accepted records and preserves prior records when a refresh is rejected', () => {
    const accepted = article({
      title: 'Commission publishes AI Act guidance',
      text: 'The official AI Act guidance explains Article 50 transparency obligations.',
    })
    const previous = classifyArticle(article({
      url: 'https://digital-strategy.ec.europa.eu/en/news/previous-ai-act-update',
      title: 'Previous AI Act guidance',
      text: 'The AI Act guidance explained Article 50 transparency obligations.',
    }))
    const result = ingestArticles({
      articles: [accepted, article({ url: 'https://digital-strategy.ec.europa.eu/en/news/ai-research-only', title: 'AI research only', text: 'A research programme supports artificial intelligence.' })],
      existingMatters: [previous.matter],
      existingSources: previous.sources,
      existingReviews: { [previous.matter.id]: previous.review },
      now: new Date('2026-11-29T00:00:00Z'),
    })

    expect(result.matters.map((matter) => matter.id)).toEqual(expect.arrayContaining([previous.matter.id, stableArticleId(accepted.url)]))
    expect(result.rejected).toEqual([expect.objectContaining({ reason: 'missing-ai-act-signal' })])
    expect(result.reviews[stableArticleId(accepted.url)]).toEqual(expect.objectContaining({ status: 'verified' }))
  })
})
