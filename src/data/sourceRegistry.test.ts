import { describe, expect, it } from 'vitest'
import { mergeSources } from './sourceRegistry'

describe('source registry composition', () => {
  it('combines base and automated sources without duplicate ids', () => {
    const base = [{ id: 'base', title: 'Base', url: 'https://example.com/base', publisher: 'Example', evidenceLevel: 'authority-page' as const }]
    const automated = [{ id: 'auto-1', title: 'Auto', url: 'https://example.com/auto', publisher: 'Example', evidenceLevel: 'official-announcement' as const }]

    expect(mergeSources(base, automated)).toEqual([...base, ...automated])
    expect(mergeSources(base, [{ ...automated[0], title: 'Updated auto' }])).toHaveLength(2)
  })
})
