import { describe, expect, test } from 'vitest'
import {
  CANDIDATE_STALE_DAYS,
  isCuratedDiscovery,
  isStaleCandidate,
  mergeCuratedDiscovery,
} from './agentDiscovery'
import type { AgentDiscoveryItem, GitHubRepo } from './agentDiscovery'

const DAY_MS = 86_400_000

function buildItem(overrides: Partial<AgentDiscoveryItem> = {}): AgentDiscoveryItem {
  return {
    id: '1',
    name: 'demo',
    fullName: 'owner/demo',
    url: 'https://github.com/owner/demo',
    description: 'demo repo',
    kind: 'tool-use',
    status: 'candidate',
    stars: 100,
    forks: 10,
    openIssues: 5,
    language: 'TypeScript',
    license: 'MIT',
    topics: ['agent'],
    pushedAt: '2026-07-01T00:00:00.000Z',
    discoveredAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    score: 80,
    scoreReasons: ['与 agent/skill/tool-use 目标高度匹配'],
    summary: 'Tool-use候选：demo repo',
    reusableIdeas: ['已有可迁移点'],
    risks: [],
    validity: 'high',
    action: 'research',
    usefulness: '已生成的研究结论',
    evidence: ['已读取 README 做轻量分析'],
    readmeSignals: ['有安装或快速开始说明'],
    source: 'github-search',
    ...overrides,
  }
}

function buildRepo(overrides: Partial<GitHubRepo> = {}): GitHubRepo {
  return {
    id: 1,
    name: 'demo',
    full_name: 'owner/demo',
    html_url: 'https://github.com/owner/demo',
    description: 'demo repo updated',
    stargazers_count: 999,
    forks_count: 88,
    open_issues_count: 7,
    language: 'Python',
    topics: ['agent', 'mcp'],
    pushed_at: '2026-07-03T00:00:00.000Z',
    license: { spdx_id: 'Apache-2.0' },
    ...overrides,
  }
}

describe('isStaleCandidate', () => {
  const discoveredAt = '2026-06-01T00:00:00.000Z'
  const base = new Date(discoveredAt).getTime()

  test('candidate exceeding the stale threshold is stale', () => {
    const item = buildItem({ discoveredAt })
    expect(isStaleCandidate(item, base + (CANDIDATE_STALE_DAYS + 1) * DAY_MS)).toBe(true)
  })

  test('candidate within the threshold stays active', () => {
    const item = buildItem({ discoveredAt })
    expect(isStaleCandidate(item, base + (CANDIDATE_STALE_DAYS - 1) * DAY_MS)).toBe(false)
  })

  test('non-candidate statuses never go stale', () => {
    const farFuture = base + 365 * DAY_MS
    expect(isStaleCandidate(buildItem({ discoveredAt, status: 'saved' }), farFuture)).toBe(false)
    expect(isStaleCandidate(buildItem({ discoveredAt, status: 'ignored' }), farFuture)).toBe(false)
  })
})

describe('isCuratedDiscovery', () => {
  test('saved / portable / absorbed belong to the curated pool', () => {
    expect(isCuratedDiscovery(buildItem({ status: 'saved' }))).toBe(true)
    expect(isCuratedDiscovery(buildItem({ status: 'portable' }))).toBe(true)
    expect(isCuratedDiscovery(buildItem({ status: 'absorbed' }))).toBe(true)
  })

  test('candidate / researching / ignored do not', () => {
    expect(isCuratedDiscovery(buildItem({ status: 'candidate' }))).toBe(false)
    expect(isCuratedDiscovery(buildItem({ status: 'researching' }))).toBe(false)
    expect(isCuratedDiscovery(buildItem({ status: 'ignored' }))).toBe(false)
  })
})

describe('mergeCuratedDiscovery', () => {
  test('updates repo metadata but keeps research judgments and status', () => {
    const existing = buildItem({ status: 'saved' })
    const merged = mergeCuratedDiscovery(existing, buildRepo(), '2026-07-04T00:00:00.000Z')

    expect(merged.stars).toBe(999)
    expect(merged.forks).toBe(88)
    expect(merged.openIssues).toBe(7)
    expect(merged.language).toBe('Python')
    expect(merged.license).toBe('Apache-2.0')
    expect(merged.pushedAt).toBe('2026-07-03T00:00:00.000Z')
    expect(merged.updatedAt).toBe('2026-07-04T00:00:00.000Z')

    expect(merged.status).toBe('saved')
    expect(merged.discoveredAt).toBe(existing.discoveredAt)
    expect(merged.usefulness).toBe(existing.usefulness)
    expect(merged.summary).toBe(existing.summary)
    expect(merged.score).toBe(existing.score)
    expect(merged.validity).toBe(existing.validity)
    expect(merged.evidence).toEqual(existing.evidence)
    expect(merged.reusableIdeas).toEqual(existing.reusableIdeas)
  })

  test('keeps existing metadata when repo fields are missing', () => {
    const existing = buildItem({ status: 'portable' })
    const merged = mergeCuratedDiscovery(
      existing,
      buildRepo({ language: null, license: null, pushed_at: null, topics: undefined }),
      '2026-07-04T00:00:00.000Z',
    )

    expect(merged.language).toBe('TypeScript')
    expect(merged.license).toBe('MIT')
    expect(merged.pushedAt).toBe(existing.pushedAt)
    expect(merged.topics).toEqual(existing.topics)
  })
})
