import rawSources from './source-registry.json'
import rawAutomatedSources from './auto-sources.json'
import type { Source } from '../types'

export function mergeSources(baseSources: Source[], automatedSources: Source[]): Source[] {
  const byId = new Map(baseSources.map((source) => [source.id, source]))
  for (const source of automatedSources) byId.set(source.id, source)
  return [...byId.values()]
}

export const sourceRegistry = mergeSources(rawSources as Source[], rawAutomatedSources as Source[])

const sourcesById = new Map(sourceRegistry.map((source) => [source.id, source]))

export function getSource(id: string): Source {
  const source = sourcesById.get(id)
  if (!source) throw new Error(`Unknown source id: ${id}`)
  return source
}
