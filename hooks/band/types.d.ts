export type PromptWeight = 'lean' | 'guided' | 'strict'

export type GateTestStatus = {
  verdict: 'untested' | 'passing' | 'failing' | 'outdated'
  passCount?: number
  failCount?: number
}

export type TokenBuckets = {
  promptTokens: number
  completionTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
}

export type EngagedMember = {
  id: string
  code: string
  handle: string
}

export type CrewHudState = {
  promptWeight: PromptWeight
  fullAuto: boolean
  autoUpdateEnabled: boolean
  autoUpdateIntervalHours: number
  autoUpdateStatus: string
  installedVersion: string | null
  latestVersion: string | null
  lastCheckedAt: string | null
  modelId: string
  baselineCostUsd: number
  taskCostUsd: number
  turnCount: number
  recentTurnCosts: number[]
  tokenBuckets: TokenBuckets
  activeDurationMs: number
  taskTitle: string
  projectName: string
  sessionId: string
  installedAgents: number
  totalVerifiedVvu: number
  verifiedWins: number
  readinessGrade: string | null
  vibesActive: boolean
  activeBoards: number
  activeSlug: string | null
  engagedRoster: EngagedMember[]
  linesInserted: number
  linesDeleted: number
  guardBlockCount: number
  testStatus: GateTestStatus
  expandedDrawer: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'crew-flashmob': { hud: CrewHudState }
  }
}
