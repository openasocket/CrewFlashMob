import type { EngineInterface } from 'claude-code'
import type { EngagedMember, PromptWeight } from './types'

export const SUPPORTED_PROMPT_WEIGHTS: readonly PromptWeight[]
export const DEFAULT_AUTO_UPDATE_INTERVAL_HOURS: number
export const DEFAULT_STATUS_CACHE_REFRESH_MS: number

export function isProcessOk(res: unknown): boolean
export function normalizeProcessResult(res: unknown): {
  exitCode: number
  stdout: string
  stderr: string
}
export function resolveHomeDir($: EngineInterface): Promise<string>
export function resolveCrewConfigDir($: EngineInterface): Promise<string>
export function isHudHidden($: EngineInterface): Promise<boolean>
export type BandStatusCache = {
  installedAgents: number
  totalVerifiedVvu: number
  verifiedWins: number
  readinessGrade: string | null
  vibesActive: boolean
  cacheHitPct: number
  updatedAtUtc: string | null
}
export function readStatusCache($: EngineInterface): Promise<BandStatusCache>
export function hasStatusCacheChanged(
  state: {
    installedAgents: number
    totalVerifiedVvu: number
    verifiedWins: number
    readinessGrade: string | null
    vibesActive: boolean
  },
  cache: BandStatusCache
): boolean
export function isCrewValueToolCall(toolName: string, evt?: Record<string, unknown>): boolean
export function refreshBandCrewValue(
  $: EngineInterface,
  rootDir?: string,
  options?: { harvest?: boolean }
): Promise<BandStatusCache>
export function formatCompactVvuBadge(
  totalVerifiedVvu: number,
  verifiedWins: number
): {
  text: string
  active: boolean
}
export function readSavedPromptWeight($: EngineInterface, modelId: string): Promise<PromptWeight | null>
export type BandAutoUpdateSetting = {
  enabled: boolean
  intervalHours: number
  status: string
  installedVersion: string | null
  latestVersion: string | null
  lastCheckedAt: string | null
}
export function readAutoUpdateSetting($: EngineInterface): Promise<BandAutoUpdateSetting>
export function isBandAutoUpdateDue(autoUpdate: BandAutoUpdateSetting, nowMs?: number): boolean
export function persistAutoUpdateSetting(
  $: EngineInterface,
  patch: { enabled?: boolean; intervalHours?: number }
): Promise<boolean>
export function maybeTriggerBandAutoUpdate(
  $: EngineInterface,
  autoUpdate: BandAutoUpdateSetting,
  nowMs?: number
): Promise<{ triggered: boolean; reason: string }>
export function runManualBandUpdateCheck($: EngineInterface): Promise<{
  ok?: boolean
  updated?: boolean
  status?: string
  previousVersion?: string
  installedVersion?: string
  latestVersion?: string
  error?: string
}>
export function runCrewFlashmobCli(
  $: EngineInterface,
  cliArgs: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }>
export function persistPromptWeightSetting(
  $: EngineInterface,
  modelId: string,
  nextWeight: PromptWeight
): Promise<boolean>
export function scanWorkspaceRoster(
  $: EngineInterface,
  rootDir: string,
  parsers: {
    parseRosterFromBoardText: (raw: string) => EngagedMember[]
    parseRosterFromPlanText: (raw: string) => EngagedMember[]
    mergeEngagedRoster: (base: EngagedMember[], additions: (EngagedMember | null)[]) => EngagedMember[]
  }
): Promise<{ roster: EngagedMember[]; activeBoards: number; activeSlug: string | null }>
export function launchDashboardInBrowser($: EngineInterface): Promise<{
  ok: true
  htmlFile: string
  fileUrl: string
  launcherUsed: string | null
  existedBefore: boolean
}>
