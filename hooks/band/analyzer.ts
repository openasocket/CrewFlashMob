// CrewFlashMob Claude Code AbovePrompt HUD analyzer & roster shorthand helpers.
// Zero external dependencies; strictly O(N) string/line parsing (ReDoS-safe).

import type { CrewHudState, EngagedMember, GateTestStatus, TokenBuckets } from './types'

export type HudMetricCard = {
  id: string
  heading: string
  primaryValue: string
  secondaryNote: string
  statusTone?: 'success' | 'warning' | 'error'
}

export const EMPTY_TOKEN_BUCKETS: TokenBuckets = {
  promptTokens: 0,
  completionTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
}

export const ROSTER_DIRECTORY: readonly EngagedMember[] = [
  { id: 'headhoncho', code: 'HH', handle: 'HeadHoncho' },
  { id: 'rainmaker', code: 'RM', handle: 'RainMaker' },
  { id: 'propellerhead', code: 'PH', handle: 'PropellerHead' },
  { id: 'neckbeard', code: 'NB', handle: 'NeckBeard' },
  { id: 'hipster', code: 'HP', handle: 'Hipster' },
  { id: 'edgelord', code: 'EL', handle: 'EdgeLord' },
  { id: 'tinfoil', code: 'TF', handle: 'TinFoil' },
  { id: 'cipherpunk', code: 'CP', handle: 'CipherPunk' },
  { id: 'infrasmith', code: 'IS', handle: 'InfraSmith' },
  { id: 'redline', code: 'RL', handle: 'RedLine' },
  { id: 'storyteller', code: 'ST', handle: 'StoryTeller' },
  { id: 'cloutchaser', code: 'CC', handle: 'CloutChaser' },
  { id: 'userchamp', code: 'UC', handle: 'UserChamp' },
  { id: 'measureup', code: 'MU', handle: 'MeasureUp' },
  { id: 'dealmaker', code: 'DM', handle: 'DealMaker' },
  { id: 'pacemaker', code: 'PM', handle: 'PaceMaker' },
  { id: 'flashmob', code: 'FM', handle: 'CrewFlashMob' },
]

const BY_ID = new Map<string, EngagedMember>(ROSTER_DIRECTORY.map((e) => [e.id, e]))
const BY_CODE = new Map<string, EngagedMember>(ROSTER_DIRECTORY.map((e) => [e.code, e]))

const LANE_TO_PERSONA: Record<string, string> = {
  value: 'rainmaker',
  decompose: 'propellerhead',
  implement: 'neckbeard',
  experience: 'hipster',
  audit: 'edgelord',
  infra: 'infrasmith',
  policy: 'redline',
  support: 'userchamp',
  narrative: 'storyteller',
  growth: 'cloutchaser',
  metrics: 'measureup',
  sales: 'dealmaker',
  progress: 'pacemaker',
  appsec: 'tinfoil',
  crypto: 'cipherpunk',
}

export function resolveRosterMember(raw: unknown): EngagedMember | null {
  if (typeof raw !== 'string') return null
  let token = raw.trim()
  if (!token) return null
  if (token.startsWith('@') || token.startsWith('/')) token = token.slice(1)
  if (token.includes(':')) {
    const parts = token.split(':')
    token = parts[0] || parts[1] || token
  }
  const upper = token.toUpperCase()
  const byCode = BY_CODE.get(upper)
  if (byCode) return byCode

  const lower = token.toLowerCase()
  const byId = BY_ID.get(lower)
  if (byId) return byId
  if (Object.prototype.hasOwnProperty.call(LANE_TO_PERSONA, lower)) {
    return BY_ID.get(LANE_TO_PERSONA[lower]!) ?? null
  }
  for (const entry of ROSTER_DIRECTORY) {
    if (lower.startsWith(`${entry.id}-`) || lower.startsWith(`${entry.id}_`) || lower.endsWith(`-${entry.id}`)) {
      return entry
    }
  }
  if (lower.includes('/')) {
    for (const seg of lower.split('/')) {
      const hit = resolveRosterMember(seg)
      if (hit) return hit
    }
  }
  return null
}

export function mergeEngagedRoster(
  existing: readonly EngagedMember[],
  additions: readonly (EngagedMember | string | null | undefined)[],
  includeCoordinator = false
): EngagedMember[] {
  const seen = new Set<string>()
  for (const item of existing) {
    if (item && BY_ID.has(item.id) && (includeCoordinator || item.id !== 'flashmob')) {
      seen.add(item.id)
    }
  }
  for (const raw of additions) {
    const m = raw && typeof raw === 'object' ? BY_ID.get(raw.id) ?? null : resolveRosterMember(raw)
    if (m && (includeCoordinator || m.id !== 'flashmob')) {
      seen.add(m.id)
    }
  }
  return ROSTER_DIRECTORY.filter((e) => seen.has(e.id))
}

export function formatRosterCompact(roster: readonly EngagedMember[], maxVisible = 6): string {
  if (!Array.isArray(roster) || roster.length === 0) return ''
  const codes = roster.map((m) => m.code)
  return codes.length <= maxVisible
    ? codes.join(' ')
    : `${codes.slice(0, maxVisible).join(' ')} +${codes.length - maxVisible}`
}

export function parseRosterFromBoardText(rawBoard: string): EngagedMember[] {
  const found: EngagedMember[] = []
  for (const rawLine of String(rawBoard || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('<!-- post ') && line.endsWith('-->')) {
      const fromIdx = line.indexOf('from=')
      if (fromIdx >= 0) {
        const rest = line.slice(fromIdx + 5)
        const endIdx = rest.indexOf(' ')
        const hit = resolveRosterMember(endIdx >= 0 ? rest.slice(0, endIdx) : rest)
        if (hit) found.push(hit)
      }
      continue
    }
    if (line.startsWith('Roster:')) {
      for (const tok of line.slice(7).split(/\s+/)) {
        const hit = resolveRosterMember(tok)
        if (hit) found.push(hit)
      }
      continue
    }
    if (line.startsWith('You are ')) {
      const rest = line.slice(8)
      const sp = rest.indexOf(' ')
      const who = (sp >= 0 ? rest.slice(0, sp) : rest).replace(/[^A-Za-z0-9-]/g, '')
      const hit = resolveRosterMember(who)
      if (hit) found.push(hit)
      continue
    }
    if (line.startsWith('[') && line.includes('-')) {
      const closeBracket = line.indexOf(']')
      if (closeBracket > 2 && closeBracket < 40) {
        const tag = line.slice(1, closeBracket)
        const dash = tag.indexOf('-')
        if (dash > 1) {
          const hit = resolveRosterMember(tag.slice(0, dash))
          if (hit) found.push(hit)
        }
      }
    }
  }
  return mergeEngagedRoster([], found)
}

export function parseRosterFromPlanText(rawJson: string): EngagedMember[] {
  try {
    const parsed = JSON.parse(rawJson) as {
      slices?: Array<{ id?: string; lane?: string; persona?: { basis?: string } }>
      members?: Array<{ persona?: string; lane?: string; skill?: string; handle?: string }>
    }
    const hits: (EngagedMember | null)[] = []
    if (Array.isArray(parsed.slices)) {
      for (const s of parsed.slices) {
        hits.push(resolveRosterMember(s?.lane), resolveRosterMember(s?.persona?.basis), resolveRosterMember(s?.id))
      }
    }
    if (Array.isArray(parsed.members)) {
      for (const m of parsed.members) {
        hits.push(
          resolveRosterMember(m?.persona),
          resolveRosterMember(m?.lane),
          resolveRosterMember(m?.skill),
          resolveRosterMember(m?.handle)
        )
      }
    }
    return mergeEngagedRoster([], hits)
  } catch {
    return []
  }
}

export function detectRosterMentionsInText(text: string): EngagedMember[] {
  const clean = String(text || '').slice(0, 4000)
  const found: EngagedMember[] = []
  for (const rawTok of clean.split(/[\s,;:()[\]{}"'`<>]+/)) {
    if (!rawTok || rawTok.length < 3) continue
    // Only match explicit slash/mention/persona/skill tokens (not random 2-letter English words)
    if (rawTok.startsWith('/') || rawTok.startsWith('@') || rawTok.includes('/') || rawTok.includes(':')) {
      const hit = resolveRosterMember(rawTok)
      if (hit) found.push(hit)
      continue
    }
    const lower = rawTok.toLowerCase()
    if (BY_ID.has(lower)) {
      const hit = BY_ID.get(lower)
      if (hit) found.push(hit)
    }
  }
  return mergeEngagedRoster([], found)
}

export function accumulateTokenBuckets(
  prev: TokenBuckets,
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cacheReadInputTokens?: number
    cacheCreationInputTokens?: number
    input_tokens?: number
    output_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  } | null
): TokenBuckets {
  if (!usage) return prev
  return {
    promptTokens: prev.promptTokens + Number(usage.inputTokens ?? usage.input_tokens ?? 0),
    completionTokens: prev.completionTokens + Number(usage.outputTokens ?? usage.output_tokens ?? 0),
    cachedReadTokens: prev.cachedReadTokens + Number(usage.cacheReadInputTokens ?? usage.cache_read_input_tokens ?? 0),
    cachedWriteTokens:
      prev.cachedWriteTokens + Number(usage.cacheCreationInputTokens ?? usage.cache_creation_input_tokens ?? 0),
  }
}

export function sumTokenBuckets(b: TokenBuckets): number {
  return b.promptTokens + b.completionTokens + b.cachedReadTokens + b.cachedWriteTokens
}

export function computeCacheHitPercent(b: TokenBuckets): number | null {
  const denom = b.promptTokens + b.cachedReadTokens + b.cachedWriteTokens
  if (denom <= 0 || b.cachedReadTokens <= 0) return null
  return Math.round((b.cachedReadTokens / denom) * 100)
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.max(0, Math.round(n)))
}

export function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return sec > 0 ? `${min}m ${sec}s` : `${min}m`
}

export function countLines(text: string): number {
  if (!text) return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

export function isTestRunnerCommand(command?: string): boolean {
  const cmd = String(command || '').trim()
  if (!cmd) return false
  return /\b(npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test|node\s+--test|pytest|vitest|jest|cargo\s+test|go\s+test)\b/i.test(
    cmd
  )
}

export function evaluateTestOutput(output: string, isError: boolean): GateTestStatus {
  const text = String(output || '')
  const passMatch = text.match(/\b(?:pass|passed)\s*[:=]?\s*(\d+)\b/i)
  const failMatch = text.match(/\b(?:fail|failed)\s*[:=]?\s*(\d+)\b/i)
  const passCount = passMatch ? Number.parseInt(passMatch[1]!, 10) : undefined
  const failCount = failMatch ? Number.parseInt(failMatch[1]!, 10) : undefined
  if (isError || (failCount !== undefined && failCount > 0)) {
    return { verdict: 'failing', passCount, failCount }
  }
  return { verdict: 'passing', passCount, failCount: 0 }
}

export function formatTestStatusBadge(status: GateTestStatus): string {
  if (status.verdict === 'passing') {
    return status.passCount !== undefined ? `PASS (${status.passCount})` : 'PASS'
  }
  if (status.verdict === 'failing') {
    return status.failCount !== undefined ? `FAIL (${status.failCount})` : 'FAIL'
  }
  if (status.verdict === 'outdated') return 'STALE'
  return 'UNTESTED'
}

export function renderMarkdownSummary(state: CrewHudState): string {
  const rosterCompact = formatRosterCompact(state.engagedRoster, 16)
  const rosterFull = state.engagedRoster.map((m) => `${m.code} (${m.handle})`).join(', ') || 'none'
  const cachePct = computeCacheHitPercent(state.tokenBuckets)
  return [
    `## CrewFlashMob Session Telemetry — ${state.projectName || 'workspace'}`,
    '',
    `- **Profile:** \`${state.promptWeight}\` · **Full-Auto Pushback:** \`${state.fullAuto ? 'on' : 'off'}\`${state.modelId ? ` · **Model:** \`${state.modelId}\`` : ''}`,
    `- **Engaged Roster:** ${rosterCompact ? `\`[${rosterCompact}]\` — ${rosterFull}` : 'none'}`,
    `- **Cost & Turns:** $${state.taskCostUsd.toFixed(2)} across ${state.turnCount} turns (${formatDurationMs(state.activeDurationMs)})`,
    `- **Tokens:** ${formatTokenCount(sumTokenBuckets(state.tokenBuckets))}${cachePct !== null ? ` (${cachePct}% cache hit)` : ''}`,
    `- **Crew HQ Value:** ${state.totalVerifiedVvu.toFixed(1)} VV (${state.verifiedWins} verified wins) · ${state.installedAgents} installed agents`,
    `- **Diff & Tests:** +${state.linesInserted}/-${state.linesDeleted} LOC · ${formatTestStatusBadge(state.testStatus)}`,
    '',
  ].join('\n')
}

function escapeXml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderDesktopHudSvg(cards: readonly HudMetricCard[]): string {
  const count = Math.max(1, cards.length)
  const cardW = 164
  const gap = 10
  const pad = 10
  const width = pad * 2 + count * cardW + (count - 1) * gap
  const height = 66
  const body = cards
    .map((c, idx) => {
      const x = pad + idx * (cardW + gap)
      const accent =
        c.statusTone === 'error'
          ? '#ff6b6b'
          : c.statusTone === 'warning'
            ? '#f5b942'
            : c.statusTone === 'success'
              ? '#50e3a4'
              : '#e6edf3'
      return [
        `<rect x="${x}" y="6" width="${cardW}" height="54" rx="8" fill="#101814" stroke="#1f3027" stroke-width="1"/>`,
        `<text x="${x + 10}" y="22" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10" fill="#8b9d93">${escapeXml(c.heading.slice(0, 22))}</text>`,
        `<text x="${x + 10}" y="40" font-family="ui-sans-serif,system-ui,sans-serif" font-size="13" font-weight="700" fill="${accent}">${escapeXml(c.primaryValue.slice(0, 22))}</text>`,
        `<text x="${x + 10}" y="53" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="9.5" fill="#9fb0a6">${escapeXml(c.secondaryNote.slice(0, 26))}</text>`,
      ].join('')
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`
}
