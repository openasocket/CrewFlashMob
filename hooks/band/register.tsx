// CrewFlashMob Interactive Claude Code AbovePrompt HUD & Crew HQ Command Bar.
//
// Features:
// - Compact single-line status bar above the Claude Code prompt showing live cost,
//   duration, token/cache stats, LOC delta, Crew HQ verified VVUs & wins, and
//   compact 2-letter shorthand for the engaged Crew roster (e.g. `[PH NB HP EL]`).
// - Expandable interactive drawer with live settings controls (promptWeight:
//   lean / guided / strict persisted to $CREW_CONFIG_DIR/model-profiles.json,
//   opt-in Full-Auto Pushback toggle), quick actions (Plan, Mob, Audit, Refresh,
//   Copy Report, Dashboard), and full engaged roster breakdown.
// - Zero LLM token overhead. Strictly local filesystem & Crew HQ SQLite/cache reads.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { HudMetricCard } from './analyzer'
import {
  EMPTY_TOKEN_BUCKETS,
  accumulateTokenBuckets,
  computeCacheHitPercent,
  countLines,
  detectRosterMentionsInText,
  evaluateTestOutput,
  formatDurationMs,
  formatRosterCompact,
  formatTestStatusBadge,
  formatTokenCount,
  isTestRunnerCommand,
  mergeEngagedRoster,
  parseRosterFromBoardText,
  parseRosterFromPlanText,
  renderDesktopHudSvg,
  renderMarkdownSummary,
  resolveRosterMember,
  sumTokenBuckets,
} from './analyzer'
import {
  DEFAULT_AUTO_UPDATE_INTERVAL_HOURS,
  DEFAULT_STATUS_CACHE_REFRESH_MS,
  SUPPORTED_PROMPT_WEIGHTS,
  formatCompactVvuBadge,
  hasStatusCacheChanged,
  isCrewValueToolCall,
  isHudHidden,
  launchDashboardInBrowser,
  maybeTriggerBandAutoUpdate,
  persistAutoUpdateSetting,
  persistPromptWeightSetting,
  readAutoUpdateSetting,
  readSavedPromptWeight,
  readStatusCache,
  refreshBandCrewValue,
  runManualBandUpdateCheck,
  scanWorkspaceRoster as scanWorkspaceRosterWithParsers,
} from './actions.mjs'
import type { CrewHudState, EngagedMember, GateTestStatus, PromptWeight } from './types'

const INITIAL_HUD_STATE: CrewHudState = {
  promptWeight: 'lean',
  fullAuto: false,
  autoUpdateEnabled: true,
  autoUpdateIntervalHours: DEFAULT_AUTO_UPDATE_INTERVAL_HOURS,
  autoUpdateStatus: 'idle',
  installedVersion: null,
  latestVersion: null,
  lastCheckedAt: null,
  modelId: '',
  baselineCostUsd: 0,
  taskCostUsd: 0,
  turnCount: 0,
  recentTurnCosts: [],
  tokenBuckets: EMPTY_TOKEN_BUCKETS,
  activeDurationMs: 0,
  taskTitle: '',
  projectName: '',
  sessionId: '',
  installedAgents: 0,
  totalVerifiedVvu: 0,
  verifiedWins: 0,
  readinessGrade: null,
  vibesActive: false,
  activeBoards: 0,
  activeSlug: null,
  engagedRoster: [],
  linesInserted: 0,
  linesDeleted: 0,
  guardBlockCount: 0,
  testStatus: { verdict: 'untested' },
  expandedDrawer: false,
}

const hudAtom = atom({ plugin: 'crew-flashmob', key: 'hud' } as const, INITIAL_HUD_STATE)
let lastStatusCachePollMs = 0
const readHud = async ($: EngineInterface): Promise<CrewHudState> => ({
  ...INITIAL_HUD_STATE,
  ...(await read($, hudAtom)),
})

const applyStatusCachePatch = (
  s: CrewHudState,
  cache: {
    installedAgents: number
    totalVerifiedVvu: number
    verifiedWins: number
    readinessGrade: string | null
    vibesActive: boolean
  }
): CrewHudState => ({
  ...s,
  installedAgents: cache.installedAgents || s.installedAgents,
  totalVerifiedVvu: cache.totalVerifiedVvu,
  verifiedWins: cache.verifiedWins,
  readinessGrade: cache.readinessGrade,
  vibesActive: cache.vibesActive,
})

const basenameOf = (p: string) => {
  let end = p.length
  while (end > 0 && p[end - 1] === '/') end -= 1
  return (end === p.length ? p : p.slice(0, end)).split('/').pop() ?? p
}

const scanWorkspaceRoster = ($: EngineInterface, rootDir: string) =>
  scanWorkspaceRosterWithParsers($, rootDir, {
    parseRosterFromBoardText,
    parseRosterFromPlanText,
    mergeEngagedRoster,
  })

async function initializeHudSession($: EngineInterface) {
  const expandedDrawer = (await $.store.get('expandedDrawer')) === true
  const storedFullAuto = (await $.store.get('fullAuto')) === true
  const storedWeight = await $.store.get('promptWeight')
  const repo = await $.session.repo().catch(() => null)
  const rootDir = repo?.root ?? (await $.session.cwd())
  const projectName = basenameOf(rootDir)
  const sessionId = await $.session.id().catch(() => '')
  const usage = await $.session.usage().catch(() => undefined)
  const cache = await readStatusCache($)
  const autoUpd = await readAutoUpdateSetting($)
  const wsRoster = await scanWorkspaceRoster($, rootDir)

  const savedWeight = await readSavedPromptWeight($, '')
  const promptWeight: PromptWeight =
    savedWeight ??
    (storedWeight === 'lean' || storedWeight === 'guided' || storedWeight === 'strict' ? storedWeight : 'lean')

  await update($, hudAtom, (prev) => ({
    ...INITIAL_HUD_STATE,
    ...prev,
    promptWeight,
    fullAuto: storedFullAuto,
    autoUpdateEnabled: autoUpd.enabled,
    autoUpdateIntervalHours: autoUpd.intervalHours,
    autoUpdateStatus: autoUpd.status,
    installedVersion: autoUpd.installedVersion,
    latestVersion: autoUpd.latestVersion,
    lastCheckedAt: autoUpd.lastCheckedAt,
    expandedDrawer,
    projectName,
    sessionId,
    installedAgents: cache.installedAgents,
    totalVerifiedVvu: cache.totalVerifiedVvu,
    verifiedWins: cache.verifiedWins,
    readinessGrade: cache.readinessGrade,
    vibesActive: cache.vibesActive,
    activeBoards: wsRoster.activeBoards,
    activeSlug: wsRoster.activeSlug,
    engagedRoster: mergeEngagedRoster(prev.engagedRoster, wsRoster.roster),
    baselineCostUsd: usage?.cost?.usd ?? prev.baselineCostUsd,
  }))

  void maybeTriggerBandAutoUpdate($, autoUpd).catch(() => {})
}

export const register: Register = (on) => {
  on('session.start', async ($, evt, next) => {
    await initializeHudSession($)
    return next(evt)
  }).catch(($, evt, next) => next(evt))

  on('command.run', { command: ['clear', 'resume', 'branch'] }, async ($, evt, next) => {
    const prevId = await $.session.id().catch(() => '')
    const res = await next(evt)
    if ((await $.session.id().catch(() => '')) !== prevId) {
      await initializeHudSession($).catch(() => {})
    }
    return res
  }).catch(($, evt, next) => next(evt))

  on('prompt.submit', async ($, evt, next) => {
    const clean = evt.text.trim()
    const cache = await readStatusCache($)
    lastStatusCachePollMs = Date.now()
    if (evt.origin.kind !== 'plugin' && clean !== '') {
      const mentions = detectRosterMentionsInText(clean)
      const firstLine = clean.split(/\r?\n/)[0]?.slice(0, 120) ?? ''
      await update($, hudAtom, (s) => ({
        ...applyStatusCachePatch(s, cache),
        taskTitle: s.taskTitle === '' && !clean.startsWith('/') ? firstLine : s.taskTitle,
        engagedRoster: mentions.length > 0 ? mergeEngagedRoster(s.engagedRoster, mentions) : s.engagedRoster,
      }))
    } else {
      await update($, hudAtom, (s) => (hasStatusCacheChanged(s, cache) ? applyStatusCachePatch(s, cache) : s))
    }
    return next(evt)
  }).catch(($, evt, next) => next(evt))

  on('tool.call', async ($, evt, next) => {
    // Detect engaged personas from Skill, Agent/Task, or SKILL.md Read calls
    const liveMentions: (EngagedMember | null)[] = []
    if (evt.tool === 'Read' && typeof evt.file_path === 'string' && evt.file_path.includes('SKILL.md')) {
      liveMentions.push(resolveRosterMember(evt.file_path))
    } else if (evt.tool === 'Skill') {
      const skillEvt = evt as Record<string, unknown>
      liveMentions.push(resolveRosterMember(skillEvt.skill ?? skillEvt.name))
    } else if (evt.tool === 'Agent' || String(evt.tool) === 'Task') {
      const agentEvt = evt as Record<string, unknown>
      const rawDesc = String(agentEvt.subagent_type ?? agentEvt.description ?? agentEvt.prompt ?? '')
      liveMentions.push(resolveRosterMember(rawDesc), ...detectRosterMentionsInText(rawDesc))
    }

    if (liveMentions.some(Boolean)) {
      await update($, hudAtom, (s) => ({
        ...s,
        engagedRoster: mergeEngagedRoster(s.engagedRoster, liveMentions),
      }))
    }

    if (evt.tool === 'Bash') {
      const outcome = await next(evt)
      if (outcome.deny !== undefined) {
        await update($, hudAtom, (s) => ({ ...s, guardBlockCount: s.guardBlockCount + 1 }))
        return outcome
      }
      if (isTestRunnerCommand(evt.command)) {
        const testStatus = evaluateTestOutput(outcome.text ?? '', Boolean(outcome.isError))
        await update($, hudAtom, (s) => ({ ...s, testStatus }))
      }
      if (isCrewValueToolCall('Bash', evt as Record<string, unknown>)) {
        const cache = await readStatusCache($)
        lastStatusCachePollMs = Date.now()
        await update($, hudAtom, (s) => (hasStatusCacheChanged(s, cache) ? applyStatusCachePatch(s, cache) : s))
      }
      return outcome
    }

    if (evt.tool === 'Agent' || String(evt.tool) === 'Task') {
      const outcome = await next(evt)
      const cache = await readStatusCache($)
      lastStatusCachePollMs = Date.now()
      await update($, hudAtom, (s) => (hasStatusCacheChanged(s, cache) ? applyStatusCachePatch(s, cache) : s))
      return outcome
    }

    if (evt.tool !== 'Edit' && evt.tool !== 'Write') return next(evt)

    const targetPath = evt.file_path
    const beforeText = evt.tool === 'Write' ? await $.fs.read(targetPath).catch(() => '') : evt.old_string ?? ''
    const afterText = evt.tool === 'Write' ? evt.content ?? '' : evt.new_string ?? ''
    const outcome = await next(evt)

    if (outcome.deny !== undefined) {
      await update($, hudAtom, (s) => ({ ...s, guardBlockCount: s.guardBlockCount + 1 }))
      return outcome
    }
    if (outcome.isError) return outcome

    const beforeLines = countLines(beforeText)
    const afterLines = countLines(afterText)
    const inserted = Math.max(0, afterLines - beforeLines)
    const deleted = Math.max(0, beforeLines - afterLines)

    await update($, hudAtom, (s): CrewHudState => {
      const nextTestStatus: GateTestStatus =
        s.testStatus.verdict !== 'untested' ? { ...s.testStatus, verdict: 'outdated' } : s.testStatus
      return {
        ...s,
        linesInserted: s.linesInserted + inserted,
        linesDeleted: s.linesDeleted + deleted,
        testStatus: nextTestStatus,
      }
    })
    if (isCrewValueToolCall(evt.tool, evt as Record<string, unknown>)) {
      const repo = await $.session.repo().catch(() => null)
      const rootDir = repo?.root ?? (await $.session.cwd())
      void refreshBandCrewValue($, rootDir, { harvest: true })
        .then((cache) => {
          lastStatusCachePollMs = Date.now()
          return update($, hudAtom, (s) => (hasStatusCacheChanged(s, cache) ? applyStatusCachePatch(s, cache) : s))
        })
        .catch(() => {})
    }
    return outcome
  }).catch(($, evt, next) => next(evt))

  on('turn.complete', async ($, evt, next) => {
    const turnUsage = evt.usage
    if (evt.agentId !== undefined) {
      const subCache = await readStatusCache($)
      lastStatusCachePollMs = Date.now()
      await update($, hudAtom, (s) => ({
        ...(hasStatusCacheChanged(s, subCache) ? applyStatusCachePatch(s, subCache) : s),
        tokenBuckets: turnUsage ? accumulateTokenBuckets(s.tokenBuckets, turnUsage) : s.tokenBuckets,
      }))
      return next(evt)
    }

    const sessionUsage = await $.session.usage().catch(() => undefined)
    const totalTurns = await $.session.turns().catch(() => 0)
    const repo = await $.session.repo().catch(() => null)
    const rootDir = repo?.root ?? (await $.session.cwd())
    const cache = await readStatusCache($)
    const autoUpd = await readAutoUpdateSetting($)
    const wsRoster = await scanWorkspaceRoster($, rootDir)

    await update($, hudAtom, (s) => {
      const currentTotalCost = sessionUsage?.cost?.usd ?? s.baselineCostUsd
      const turnDeltaCost = currentTotalCost >= s.baselineCostUsd ? currentTotalCost - s.baselineCostUsd : currentTotalCost
      return {
        ...applyStatusCachePatch(s, cache),
        baselineCostUsd: currentTotalCost,
        taskCostUsd: sessionUsage?.cost?.usd ?? s.taskCostUsd + turnDeltaCost,
        turnCount: totalTurns || s.turnCount + 1,
        recentTurnCosts: [...s.recentTurnCosts, turnDeltaCost].slice(-16),
        tokenBuckets: turnUsage ? accumulateTokenBuckets(s.tokenBuckets, turnUsage) : s.tokenBuckets,
        activeDurationMs: s.activeDurationMs + (evt.durationMs ?? 0),
        autoUpdateEnabled: autoUpd.enabled,
        autoUpdateIntervalHours: autoUpd.intervalHours,
        autoUpdateStatus: autoUpd.status,
        installedVersion: autoUpd.installedVersion,
        latestVersion: autoUpd.latestVersion,
        lastCheckedAt: autoUpd.lastCheckedAt,
        activeBoards: wsRoster.activeBoards,
        activeSlug: wsRoster.activeSlug,
        engagedRoster: mergeEngagedRoster(s.engagedRoster, wsRoster.roster),
      }
    })

    // Reset cache poll timer so the immediate post-Stop ui.render picks up
    // newly harvested wins written asynchronously by Claude's Stop hook.
    lastStatusCachePollMs = 0

    void maybeTriggerBandAutoUpdate($, autoUpd).catch(() => {})

    return next(evt)
  }).catch(($, evt, next) => next(evt))

  on('ui.render', { component: 'AbovePrompt' }, async ($, evt, next) => {
    if (evt.props.hasSurvey || (await isHudHidden($))) return next(evt)
    const downstream = await next(evt).catch(() => undefined)
    let state = await readHud($)
    const nowMs = Date.now()
    if (nowMs - lastStatusCachePollMs >= DEFAULT_STATUS_CACHE_REFRESH_MS) {
      lastStatusCachePollMs = nowMs
      const freshCache = await readStatusCache($)
      if (hasStatusCacheChanged(state, freshCache)) {
        state = applyStatusCachePatch(state, freshCache)
        void update($, hudAtom, (s) => (hasStatusCacheChanged(s, freshCache) ? applyStatusCachePatch(s, freshCache) : s)).catch(() => {})
      }
    }
    const rosterCompact = formatRosterCompact(state.engagedRoster, 6)
    const cachePct = computeCacheHitPercent(state.tokenBuckets)
    const vvuBadge = formatCompactVvuBadge(state.totalVerifiedVvu, state.verifiedWins)
    const latestTurnCost = state.recentTurnCosts[state.recentTurnCosts.length - 1]
    const avgTurnCost = state.turnCount > 0 ? state.taskCostUsd / state.turnCount : 0

    const toggleDrawer = async () => {
      const nextExpanded = !state.expandedDrawer
      await update($, hudAtom, (s) => ({ ...s, expandedDrawer: nextExpanded }))
      await $.store.set('expandedDrawer', nextExpanded)
    }

    const switchPromptWeight = async (w: PromptWeight) => {
      await update($, hudAtom, (s) => ({ ...s, promptWeight: w }))
      await $.store.set('promptWeight', w)
      const ok = await persistPromptWeightSetting($, state.modelId, w)
      $.ui.toast(ok ? `Crew profile promptWeight -> ${w}` : `Crew HUD promptWeight -> ${w} (session only)`)
    }

    const toggleFullAuto = async () => {
      const nextAuto = !state.fullAuto
      await update($, hudAtom, (s) => ({ ...s, fullAuto: nextAuto }))
      await $.store.set('fullAuto', nextAuto)
      $.ui.toast(`Crew Full-Auto Pushback -> ${nextAuto ? 'ON' : 'OFF'}`)
    }

    const toggleAutoUpdate = async () => {
      const nextEnabled = !state.autoUpdateEnabled
      await update($, hudAtom, (s) => ({ ...s, autoUpdateEnabled: nextEnabled }))
      const ok = await persistAutoUpdateSetting($, {
        enabled: nextEnabled,
        intervalHours: state.autoUpdateIntervalHours,
      })
      $.ui.toast(
        ok
          ? `Crew Auto-Update (${state.autoUpdateIntervalHours}h) -> ${nextEnabled ? 'ON' : 'OFF'}`
          : `Crew Auto-Update -> ${nextEnabled ? 'ON' : 'OFF'} (session only)`
      )
      if (nextEnabled) {
        const latest = await readAutoUpdateSetting($)
        void maybeTriggerBandAutoUpdate($, latest).catch(() => {})
      }
    }

    const runUpdateNow = async () => {
      $.ui.toast('Checking CrewFlashMob updates…')
      const res = await runManualBandUpdateCheck($)
      const latest = await readAutoUpdateSetting($)
      await update($, hudAtom, (s) => ({
        ...s,
        autoUpdateEnabled: latest.enabled,
        autoUpdateIntervalHours: latest.intervalHours,
        autoUpdateStatus: latest.status,
        installedVersion: latest.installedVersion,
        latestVersion: latest.latestVersion,
        lastCheckedAt: latest.lastCheckedAt,
      }))
      if (res.updated) {
        $.ui.toast(`Updated CrewFlashMob -> v${res.installedVersion ?? latest.latestVersion ?? ''}`)
      } else if (res.status === 'up_to_date') {
        $.ui.toast(`CrewFlashMob v${res.installedVersion ?? latest.installedVersion ?? ''} is up to date`)
      } else if (res.status === 'update_available') {
        $.ui.toast(`Update v${res.latestVersion ?? ''} available${res.error ? ` (${res.error})` : ''}`)
      } else {
        $.ui.toast(`Update check: ${res.error || res.status || 'done'}`)
      }
    }

    const refreshHud = async () => {
      const repo = await $.session.repo().catch(() => null)
      const rootDir = repo?.root ?? (await $.session.cwd())
      const cache = await refreshBandCrewValue($, rootDir, { harvest: true })
      lastStatusCachePollMs = Date.now()
      const autoUpd = await readAutoUpdateSetting($)
      const wsRoster = await scanWorkspaceRoster($, rootDir)
      await update($, hudAtom, (s) => ({
        ...applyStatusCachePatch(s, cache),
        autoUpdateEnabled: autoUpd.enabled,
        autoUpdateIntervalHours: autoUpd.intervalHours,
        autoUpdateStatus: autoUpd.status,
        installedVersion: autoUpd.installedVersion,
        latestVersion: autoUpd.latestVersion,
        lastCheckedAt: autoUpd.lastCheckedAt,
        activeBoards: wsRoster.activeBoards,
        activeSlug: wsRoster.activeSlug,
        engagedRoster: mergeEngagedRoster(s.engagedRoster, wsRoster.roster),
      }))
      $.ui.toast(`Crew HQ refreshed · ${cache.totalVerifiedVvu.toFixed(1)} VV (${cache.verifiedWins} wins)`)
    }

    const triggerPlan = () =>
      $.command.run({ command: 'crew-flashmob:crew-plan', args: '' }).catch((err) => {
        const detail = err instanceof Error && err.message ? err.message.slice(0, 100) : 'failed to run /crew-plan'
        $.ui.toast(`crew-flashmob: ${detail}`)
      })
    const triggerMob = () =>
      $.command.run({ command: 'crew-flashmob:crew-flashmob', args: '' }).catch((err) => {
        const detail = err instanceof Error && err.message ? err.message.slice(0, 100) : 'failed to run /crew-flashmob'
        $.ui.toast(`crew-flashmob: ${detail}`)
      })
    const triggerAudit = () =>
      $.command.run({ command: 'crew-flashmob:crew', args: 'audit' }).catch((err) => {
        const detail = err instanceof Error && err.message ? err.message.slice(0, 100) : 'failed to run /crew audit'
        $.ui.toast(`crew-flashmob: ${detail}`)
      })
    const openDashboard = () =>
      launchDashboardInBrowser($).catch((err) => {
        const detail = err instanceof Error && err.message ? err.message.slice(0, 120) : 'unable to launch dashboard.html'
        $.ui.toast(`crew-flashmob: ${detail}`)
      })
    const copyReport = async () => {
      const copied = await $.ui.copy({ text: renderMarkdownSummary(await readHud($)), surface: evt.surface })
      $.ui.toast(copied.isCopied ? 'Crew HQ session summary copied' : `Copy failed: ${copied.reason}`)
    }

    const { Box, Text, Button } = $.ui.resolve(evt)
    const termWidth = evt.surface === 'terminal' ? evt.props.bodyColumns : undefined
    const weightColor = (w: PromptWeight) =>
      w === 'strict' ? 'magenta' : w === 'guided' ? 'blue' : 'cyan'
    const compose = (hudNode: NonNullable<typeof downstream>) =>
      downstream ? (
        <Box flexDirection="column" marginBottom={0} paddingBottom={0}>
          {hudNode}
          {downstream}
        </Box>
      ) : (
        hudNode
      )

    if (!state.expandedDrawer) {
      return compose(
        <Box flexDirection="row" alignItems="center" gap={1} width={termWidth} marginBottom={0} paddingBottom={0}>
          <Button key="cfm-badge" plain onPress={toggleDrawer}>
            <Text color="success">●</Text>
            <Text bold color="cyan"> CREW </Text>
            <Text bold color={weightColor(state.promptWeight)}>
              [{state.promptWeight}]
            </Text>
            {state.fullAuto && (
              <Text bold color="warning">
                {' '}
                auto
              </Text>
            )}
          </Button>
          {rosterCompact !== '' && <Text color="cyan">[{rosterCompact}]</Text>}
          <Text color="yellow">${state.taskCostUsd.toFixed(2)}</Text>
          <Text dimColor>{formatDurationMs(state.activeDurationMs)}</Text>
          {cachePct !== null && <Text color="green">{cachePct}%c</Text>}
          {(state.linesInserted > 0 || state.linesDeleted > 0) && (
            <Text dimColor>
              +{state.linesInserted}/-{state.linesDeleted}
            </Text>
          )}
          {vvuBadge.active ? (
            <Text color="success">{vvuBadge.text}</Text>
          ) : (
            <Text dimColor>{vvuBadge.text}</Text>
          )}
          {state.guardBlockCount > 0 && <Text color="warning">🛡{state.guardBlockCount}</Text>}
          {state.autoUpdateStatus === 'updated' && state.latestVersion && (
            <Text color="success">↑v{state.latestVersion}</Text>
          )}
          {state.autoUpdateStatus === 'update_available' && state.latestVersion && (
            <Button key="cfm-upd-now" plain onPress={runUpdateNow}>
              <Text bold color="warning">
                ↑v{state.latestVersion}
              </Text>
            </Button>
          )}
          <Box flexGrow={1} />
          <Text dimColor>│</Text>
          <Button key="cfm-plan" plain onPress={triggerPlan}>
            <Text color="cyan">Plan</Text>
          </Button>
          <Button key="cfm-mob" plain onPress={triggerMob}>
            <Text color="magenta">Mob</Text>
          </Button>
          <Button key="cfm-aud" plain onPress={triggerAudit}>
            <Text color="yellow">Audit</Text>
          </Button>
          <Button key="cfm-dash" plain onPress={openDashboard}>
            <Text color="blue">Dashboard</Text>
          </Button>
          <Button key="cfm-exp" plain onPress={toggleDrawer}>
            <Text dimColor>HUD</Text>
          </Button>
        </Box>
      )
    }

    const cards: HudMetricCard[] = [
      {
        id: 'cost',
        heading: 'cost & turns',
        primaryValue: `$${state.taskCostUsd.toFixed(2)}`,
        secondaryNote:
          latestTurnCost === undefined
            ? `${state.turnCount} turns`
            : `last $${latestTurnCost.toFixed(2)} · ⌀ $${avgTurnCost.toFixed(2)}`,
      },
      {
        id: 'tokens',
        heading: 'tokens & cache',
        primaryValue: formatTokenCount(sumTokenBuckets(state.tokenBuckets)),
        secondaryNote: `${cachePct !== null ? `${cachePct}% cache · ` : ''}${formatDurationMs(state.activeDurationMs)}`,
      },
      {
        id: 'roster',
        heading: `roster (${state.engagedRoster.length})`,
        primaryValue: rosterCompact || 'standby',
        secondaryNote:
          state.engagedRoster.length > 0
            ? state.engagedRoster
                .slice(0, 3)
                .map((m) => `${m.code}:${m.handle}`)
                .join(' ')
            : state.activeSlug
              ? `mob: ${state.activeSlug}`
              : `${state.installedAgents} installed`,
        statusTone: state.engagedRoster.length > 0 ? 'success' : undefined,
      },
      {
        id: 'value',
        heading: 'crew hq value',
        primaryValue: `${state.totalVerifiedVvu.toFixed(1)} VV (${state.verifiedWins} wins)`,
        secondaryNote: `${state.installedAgents} agents${state.readinessGrade ? ` · Grade ${state.readinessGrade}` : ''} · ${
          state.autoUpdateEnabled ? `upd:${state.autoUpdateIntervalHours}h` : 'upd:off'
        }`,
        statusTone: state.verifiedWins > 0 ? 'success' : undefined,
      },
    ]

    if (state.linesInserted > 0 || state.linesDeleted > 0 || state.testStatus.verdict !== 'untested') {
      cards.push({
        id: 'code',
        heading: 'diff & tests',
        primaryValue:
          state.testStatus.verdict !== 'untested'
            ? formatTestStatusBadge(state.testStatus)
            : `+${state.linesInserted}/-${state.linesDeleted} LOC`,
        secondaryNote: `+${state.linesInserted}/-${state.linesDeleted} LOC`,
        statusTone:
          state.testStatus.verdict === 'passing'
            ? 'success'
            : state.testStatus.verdict === 'failing'
              ? 'error'
              : undefined,
      })
    }

    const dividerWidth = Math.max(1, Math.floor(evt.props.bodyColumns ?? 40))
    let detailsNode = (
      <Box flexDirection="column" marginBottom={0} paddingBottom={0}>
        <Text dimColor wrap="truncate-end">
          {'─'.repeat(dividerWidth)}
        </Text>
        <Box flexDirection="row" gap={2} marginBottom={0} paddingBottom={0}>
          {cards.map((c) => (
            <Box
              key={c.id}
              flexDirection="column"
              marginBottom={0}
              paddingBottom={0}
              {...(termWidth === undefined
                ? { flexGrow: 1 }
                : { width: Math.max(12, Math.floor(termWidth / cards.length) - 2) })}
            >
              <Text dimColor>{c.heading}</Text>
              <Text bold color={c.statusTone}>
                {c.primaryValue}
              </Text>
              <Text dimColor wrap="truncate-end">
                {c.secondaryNote}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
    )

    if (evt.surface === 'desktop') {
      const { Svg } = $.ui.resolve(evt)
      detailsNode = (
        <Svg
          source={renderDesktopHudSvg(cards)}
          alt={cards.map((c) => `${c.heading}: ${c.primaryValue}`).join(', ')}
        />
      )
    }

    return compose(
      <Box flexDirection="column" width={termWidth} gap={0} marginBottom={0} paddingBottom={0}>
        <Box flexDirection="row" alignItems="center" gap={1} marginBottom={0} paddingBottom={0}>
          {SUPPORTED_PROMPT_WEIGHTS.map((w) => {
            const active = w === state.promptWeight
            return (
              <Button key={`cfm-w-${w}`} plain onPress={() => switchPromptWeight(w)}>
                {active ? (
                  <Text bold color={weightColor(w)}>
                    [{w}]
                  </Text>
                ) : (
                  <Text dimColor>{w}</Text>
                )}
              </Button>
            )
          })}
          <Text dimColor>│</Text>
          <Button key="cfm-auto" plain onPress={toggleFullAuto}>
            {state.fullAuto ? (
              <Text bold color="warning">
                auto:on
              </Text>
            ) : (
              <Text dimColor>auto:off</Text>
            )}
          </Button>
          <Button key="cfm-upd" plain onPress={toggleAutoUpdate}>
            {state.autoUpdateEnabled ? (
              <Text bold color="green">
                upd:{state.autoUpdateIntervalHours}h
              </Text>
            ) : (
              <Text dimColor>upd:off</Text>
            )}
          </Button>
          <Box flexGrow={1} />
          <Button key="cfm-copy" plain onPress={copyReport}>
            <Text dimColor>Copy</Text>
          </Button>
          <Button key="cfm-ref" plain onPress={refreshHud}>
            <Text dimColor>Refresh</Text>
          </Button>
          <Text dimColor>│</Text>
          <Button key="cfm-plan" plain onPress={triggerPlan}>
            <Text color="cyan">Plan</Text>
          </Button>
          <Button key="cfm-mob" plain onPress={triggerMob}>
            <Text color="magenta">Mob</Text>
          </Button>
          <Button key="cfm-dash" plain onPress={openDashboard}>
            <Text color="blue">Dashboard</Text>
          </Button>
          <Button key="cfm-fold" plain onPress={toggleDrawer}>
            <Text dimColor>Compact</Text>
          </Button>
        </Box>
        {detailsNode}
      </Box>
    )
  }).catch(($, evt, next) => next(evt))
}

export default register
