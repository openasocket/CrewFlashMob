import type { EngineInterface } from 'claude-code'
import type { EngagedMember, PromptWeight } from './types'

export const SUPPORTED_PROMPT_WEIGHTS: readonly PromptWeight[]

export function isProcessOk(res: unknown): boolean
export function normalizeProcessResult(res: unknown): {
  exitCode: number
  stdout: string
  stderr: string
}
export function resolveHomeDir($: EngineInterface): Promise<string>
export function resolveCrewConfigDir($: EngineInterface): Promise<string>
export function isHudHidden($: EngineInterface): Promise<boolean>
export function readStatusCache($: EngineInterface): Promise<{
  installedAgents: number
  totalVerifiedVvu: number
  verifiedWins: number
  readinessGrade: string | null
  vibesActive: boolean
  cacheHitPct: number
}>
export function readSavedPromptWeight($: EngineInterface, modelId: string): Promise<PromptWeight | null>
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
