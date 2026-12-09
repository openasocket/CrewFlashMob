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
import type { CrewHudState, EngagedMember, GateTestStatus, PromptWeight } from './types'

const SUPPORTED_PROMPT_WEIGHTS: readonly PromptWeight[] = ['lean', 'guided', 'strict']

const INITIAL_HUD_STATE: CrewHudState = {
  promptWeight: 'lean',
  fullAuto: false,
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
const readHud = async ($: EngineInterface): Promise<CrewHudState> => ({
  ...INITIAL_HUD_STATE,
  ...(await read($, hudAtom)),
})

const basenameOf = (p: string) => {
  let end = p.length
  while (end > 0 && p[end - 1] === '/') end -= 1
  return (end === p.length ? p : p.slice(0, end)).split('/').pop() ?? p
}

async function resolveHomeDir($: EngineInterface): Promise<string> {
  return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
}

async function resolveCrewConfigDir($: EngineInterface): Promise<string> {
  const explicit = (await $.env.get('CREW_CONFIG_DIR'))?.trim()
  if (explicit) return explicit
  const xdg = (await $.env.get('XDG_CONFIG_HOME'))?.trim()
  const base = xdg || `${await resolveHomeDir($)}/.config`
  return `${base}/crew`
}

async function isHudHidden($: EngineInterface): Promise<boolean> {
  const claudeDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await resolveHomeDir($)}/.claude`
  try {
    return (await $.fs.read(`${claudeDir}/.crew-flashmob-band`)).trim() === 'off'
  } catch {
    return false
  }
}

async function readStatusCache($: EngineInterface) {
  const cfgDir = await resolveCrewConfigDir($)
  try {
    const raw = await $.fs.read(`${cfgDir}/telemetry/status-cache.json`)
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      installedAgents: Number(parsed.installedAgents ?? 0),
      totalVerifiedVvu: Number(parsed.totalVerifiedVvu ?? 0),
      verifiedWins: Number(parsed.verifiedWins ?? 0),
      readinessGrade: typeof parsed.readinessGrade === 'string' ? parsed.readinessGrade : null,
      vibesActive: Boolean(parsed.vibesActive),
      cacheHitPct: Number(parsed.cacheHitPct ?? 0),
    }
  } catch {
    return {
      installedAgents: 0,
      totalVerifiedVvu: 0,
      verifiedWins: 0,
      readinessGrade: null,
      vibesActive: false,
      cacheHitPct: 0,
    }
  }
}

async function readSavedPromptWeight($: EngineInterface, modelId: string): Promise<PromptWeight | null> {
  const cfgDir = await resolveCrewConfigDir($)
  try {
    const raw = await $.fs.read(`${cfgDir}/model-profiles.json`)
    const parsed = JSON.parse(raw) as { profiles?: Record<string, { promptWeight?: string }> }
    const profiles = parsed.profiles ?? {}
    const key = modelId && profiles[modelId] ? modelId : profiles.default ? 'default' : ''
    const w = key ? profiles[key]?.promptWeight : undefined
    if (w === 'lean' || w === 'guided' || w === 'strict') return w
  } catch {
    // ignore missing profile file
  }
  return null
}

async function persistPromptWeightSetting($: EngineInterface, modelId: string, nextWeight: PromptWeight) {
  const targetModel = modelId || 'default'
  // Prefer canonical CLI so atomic symlink-safe writes & validation stay centralized
  const cliRes = await $.process
    .run(['crew-flashmob', 'models', 'profile', 'set', '--model', targetModel, '--prompt-weight', nextWeight, '--json'])
    .catch(() => ({ exitCode: 1 }))
  if (cliRes.exitCode === 0) return true

  // Fallback: direct JSON update inside $CREW_CONFIG_DIR/model-profiles.json
  try {
    const cfgDir = await resolveCrewConfigDir($)
    const file = `${cfgDir}/model-profiles.json`
    let doc: { schemaVersion: number; profiles: Record<string, Record<string, unknown>> } = {
      schemaVersion: 1,
      profiles: {},
    }
    try {
      const parsed = JSON.parse(await $.fs.read(file)) as typeof doc
      if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
        doc = parsed
      }
    } catch {
      // start fresh
    }
    doc.profiles[targetModel] = {
      ...(doc.profiles[targetModel] ?? {}),
      promptWeight: nextWeight,
      updatedAt: new Date().toISOString(),
    }
    await $.fs.write(file, `${JSON.stringify(doc, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

async function scanWorkspaceRoster(
  $: EngineInterface,
  rootDir: string
): Promise<{ roster: EngagedMember[]; activeBoards: number; activeSlug: string | null }> {
  const collected: EngagedMember[] = []
  let activeBoards = 0
  let activeSlug: string | null = null

  // Discover active .crew/flashmob/<slug>/board.md and plan.json via lightweight ls/find
  const fmRoot = `${rootDir}/.crew/flashmob`
  if (await $.fs.exists(fmRoot).catch(() => false)) {
    const lsRes = await $.process.run(['ls', '-1t', fmRoot]).catch(() => ({ exitCode: 1, stdout: '' }))
    const slugs = (lsRes.exitCode === 0 ? lsRes.stdout : '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('.'))
      .slice(0, 12)
    for (const slug of slugs) {
      const boardFile = `${fmRoot}/${slug}/board.md`
      if (await $.fs.exists(boardFile).catch(() => false)) {
        activeBoards += 1
        if (!activeSlug) activeSlug = slug
        const rawBoard = await $.fs.read(boardFile).catch(() => '')
        collected.push(...parseRosterFromBoardText(rawBoard))
      }
      const planFile = `${fmRoot}/${slug}/plan.json`
      if (await $.fs.exists(planFile).catch(() => false)) {
        const rawPlan = await $.fs.read(planFile).catch(() => '')
        collected.push(...parseRosterFromPlanText(rawPlan))
      }
    }
  }

  // Fallback: check workspace-root plan.json if no board roster was found yet
  if (collected.length === 0) {
    const rootPlan = `${rootDir}/plan.json`
    if (await $.fs.exists(rootPlan).catch(() => false)) {
      const rawPlan = await $.fs.read(rootPlan).catch(() => '')
      collected.push(...parseRosterFromPlanText(rawPlan))
    }
  }

  return {
    roster: mergeEngagedRoster([], collected),
    activeBoards,
    activeSlug,
  }
}

async function launchDashboardInBrowser($: EngineInterface) {
  const cfgDir = await resolveCrewConfigDir($)
  const htmlFile = `${cfgDir}/telemetry/dashboard.html`
  const homeDir = await resolveHomeDir($)
  await $.process.run(['crew-flashmob', 'dashboard', '--no-open']).catch(() => {})
  const isWin = (await $.env.get('OS')) === 'Windows_NT'
  if (isWin) {
    await $.process.run(['cmd', '/c', 'start', '', htmlFile])
    return
  }
  const uname = await $.process.run(['uname']).catch(() => ({ stdout: homeDir.startsWith('/Users/') ? 'Darwin' : 'Linux' }))
  const isMac = uname.stdout.trim() === 'Darwin' || homeDir.startsWith('/Users/')
  if (isMac) {
    const res = await $.process.run(['open', htmlFile]).catch(() => ({ exitCode: 1 }))
    if (res.exitCode !== 0) {
      await $.process.run(['/usr/bin/open', htmlFile])
    }
  } else {
    await $.process.run(['xdg-open', htmlFile])
  }
}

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
    if (evt.origin.kind !== 'plugin' && clean !== '') {
      const mentions = detectRosterMentionsInText(clean)
      const firstLine = clean.split(/\r?\n/)[0]?.slice(0, 120) ?? ''
      await update($, hudAtom, (s) => ({
        ...s,
        taskTitle: s.taskTitle === '' && !clean.startsWith('/') ? firstLine : s.taskTitle,
        engagedRoster: mentions.length > 0 ? mergeEngagedRoster(s.engagedRoster, mentions) : s.engagedRoster,
      }))
    }
    return next(evt)
  }).catch(($, evt, next) => next(evt))

  on('tool.call', async ($, evt, next) => {
    // Detect engaged personas from Skill, Agent/Task, or SKILL.md Read calls
    const toolName = String(evt.tool ?? '')
    const liveMentions: (EngagedMember | null)[] = []
    if (toolName === 'Read' && typeof evt.file_path === 'string' && evt.file_path.includes('SKILL.md')) {
      liveMentions.push(resolveRosterMember(evt.file_path))
    } else if (toolName === 'Skill') {
      const skillArg = (evt as Record<string, unknown>).skill ?? (evt as Record<string, unknown>).name
      liveMentions.push(resolveRosterMember(skillArg))
    } else if (toolName === 'Agent' || toolName === 'Task') {
      const rawDesc = String(
        (evt as Record<string, unknown>).subagent_type ??
          (evt as Record<string, unknown>).description ??
          (evt as Record<string, unknown>).prompt ??
          ''
      )
      liveMentions.push(resolveRosterMember(rawDesc), ...detectRosterMentionsInText(rawDesc))
    }

    if (liveMentions.some(Boolean)) {
      await update($, hudAtom, (s) => ({
        ...s,
        engagedRoster: mergeEngagedRoster(s.engagedRoster, liveMentions),
      }))
    }

    if (toolName === 'Bash') {
      const outcome = await next(evt)
      if (outcome.deny !== undefined) {
        await update($, hudAtom, (s) => ({ ...s, guardBlockCount: s.guardBlockCount + 1 }))
        return outcome
      }
      if (isTestRunnerCommand(evt.command)) {
        const testStatus = evaluateTestOutput(outcome.text ?? '', Boolean(outcome.isError))
        await update($, hudAtom, (s) => ({ ...s, testStatus }))
      }
      return outcome
    }

    if (toolName !== 'Edit' && toolName !== 'Write') return next(evt)

    const targetPath = evt.file_path
    const beforeText = toolName === 'Write' ? await $.fs.read(targetPath).catch(() => '') : evt.old_string ?? ''
    const afterText = toolName === 'Write' ? evt.content ?? '' : evt.new_string ?? ''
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
    return outcome
  }).catch(($, evt, next) => next(evt))

  on('turn.complete', async ($, evt, next) => {
    const turnUsage = evt.usage
    if (evt.agentId !== undefined) {
      if (turnUsage) {
        await update($, hudAtom, (s) => ({
          ...s,
          tokenBuckets: accumulateTokenBuckets(s.tokenBuckets, turnUsage),
        }))
      }
      return next(evt)
    }

    const sessionUsage = await $.session.usage().catch(() => undefined)
    const totalTurns = await $.session.turns().catch(() => 0)
    const repo = await $.session.repo().catch(() => null)
    const rootDir = repo?.root ?? (await $.session.cwd())
    const cache = await readStatusCache($)
    const wsRoster = await scanWorkspaceRoster($, rootDir)

    await update($, hudAtom, (s) => {
      const currentTotalCost = sessionUsage?.cost?.usd ?? s.baselineCostUsd
      const turnDeltaCost = currentTotalCost >= s.baselineCostUsd ? currentTotalCost - s.baselineCostUsd : currentTotalCost
      return {
        ...s,
        baselineCostUsd: currentTotalCost,
        taskCostUsd: sessionUsage?.cost?.usd ?? s.taskCostUsd + turnDeltaCost,
        turnCount: totalTurns || s.turnCount + 1,
        recentTurnCosts: [...s.recentTurnCosts, turnDeltaCost].slice(-16),
        tokenBuckets: turnUsage ? accumulateTokenBuckets(s.tokenBuckets, turnUsage) : s.tokenBuckets,
        activeDurationMs: s.activeDurationMs + (evt.durationMs ?? 0),
        installedAgents: cache.installedAgents || s.installedAgents,
        totalVerifiedVvu: cache.totalVerifiedVvu,
        verifiedWins: cache.verifiedWins,
        readinessGrade: cache.readinessGrade,
        vibesActive: cache.vibesActive,
        activeBoards: wsRoster.activeBoards,
        activeSlug: wsRoster.activeSlug,
        engagedRoster: mergeEngagedRoster(s.engagedRoster, wsRoster.roster),
      }
    })

    return next(evt)
  }).catch(($, evt, next) => next(evt))

  on('ui.render', { component: 'AbovePrompt' }, async ($, evt, next) => {
    if (evt.props.hasSurvey || (await isHudHidden($))) return next(evt)
    const downstream = await next(evt).catch(() => undefined)
    const state = await readHud($)
    const rosterCompact = formatRosterCompact(state.engagedRoster, 6)
    const cachePct = computeCacheHitPercent(state.tokenBuckets)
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

    const refreshHud = async () => {
      const repo = await $.session.repo().catch(() => null)
      const rootDir = repo?.root ?? (await $.session.cwd())
      const cache = await readStatusCache($)
      const wsRoster = await scanWorkspaceRoster($, rootDir)
      await update($, hudAtom, (s) => ({
        ...s,
        installedAgents: cache.installedAgents,
        totalVerifiedVvu: cache.totalVerifiedVvu,
        verifiedWins: cache.verifiedWins,
        readinessGrade: cache.readinessGrade,
        vibesActive: cache.vibesActive,
        activeBoards: wsRoster.activeBoards,
        activeSlug: wsRoster.activeSlug,
        engagedRoster: mergeEngagedRoster(s.engagedRoster, wsRoster.roster),
      }))
      $.ui.toast('Crew HQ status & roster refreshed')
    }

    const triggerPlan = () => $.command.run({ command: 'crew-flashmob:crew-plan', args: '' })
    const triggerMob = () => $.command.run({ command: 'crew-flashmob:crew-flashmob', args: '' })
    const triggerAudit = () => $.command.run({ command: 'crew-flashmob:crew', args: 'audit' })
    const openDashboard = () =>
      launchDashboardInBrowser($).catch(() => $.ui.toast('crew-flashmob: unable to launch dashboard.html'))
    const copyReport = async () => {
      const copied = await $.ui.copy({ text: renderMarkdownSummary(await readHud($)), surface: evt.surface })
      $.ui.toast(copied.isCopied ? 'Crew HQ session summary copied' : `Copy failed: ${copied.reason}`)
    }

    const { Box, Text, Button } = $.ui.resolve(evt)
    const termWidth = evt.surface === 'terminal' ? evt.props.bodyColumns : undefined
    const compose = (hudNode: NonNullable<typeof downstream>) =>
      downstream ? (
        <Box flexDirection="column">
          {hudNode}
          {downstream}
        </Box>
      ) : (
        hudNode
      )

    if (!state.expandedDrawer) {
      return compose(
        <Box flexDirection="row" alignItems="center" gap={2} width={termWidth}>
          <Button key="cfm-badge" plain onPress={toggleDrawer}>
            <Text color="success">●</Text> ⚡ CREW [{state.promptWeight}
            {state.fullAuto ? '·auto' : ''}]
          </Button>
          {rosterCompact !== '' && <Text color="success">[{rosterCompact}]</Text>}
          <Text>${state.taskCostUsd.toFixed(2)}</Text>
          <Text dimColor>{formatDurationMs(state.activeDurationMs)}</Text>
          {cachePct !== null && <Text dimColor>{cachePct}% cache</Text>}
          {(state.linesInserted > 0 || state.linesDeleted > 0) && (
            <Text dimColor>
              +{state.linesInserted}/-{state.linesDeleted} LOC
            </Text>
          )}
          {(state.totalVerifiedVvu > 0 || state.verifiedWins > 0) && (
            <Text color="success">
              {state.totalVerifiedVvu.toFixed(1)} VV ({state.verifiedWins}w)
            </Text>
          )}
          {state.guardBlockCount > 0 && <Text color="warning">🛡️ {state.guardBlockCount}</Text>}
          <Box flexGrow={1} />
          <Button key="cfm-plan" plain label="Plan" onPress={triggerPlan} />
          <Button key="cfm-mob" plain label="Mob" onPress={triggerMob} />
          <Button key="cfm-aud" plain label="Audit" onPress={triggerAudit} />
          <Button key="cfm-dash" plain label="Dashboard" onPress={openDashboard} />
          <Button key="cfm-exp" plain label="HUD" onPress={toggleDrawer} />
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
        secondaryNote: `${state.installedAgents} agents${state.readinessGrade ? ` · Grade ${state.readinessGrade}` : ''}`,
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

    let detailsNode = (
      <Box flexDirection="column">
        <Text dimColor wrap="truncate-end">
          {'─'.repeat(evt.props.bodyColumns)}
        </Text>
        <Box flexDirection="row" gap={2}>
          {cards.map((c) => (
            <Box
              key={c.id}
              flexDirection="column"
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
      <Box flexDirection="column" width={termWidth} gap={evt.surface === 'desktop' ? 1 : 0}>
        <Box flexDirection="row" alignItems="center" gap={1}>
          {SUPPORTED_PROMPT_WEIGHTS.map((w) => (
            <Button
              key={`cfm-w-${w}`}
              label={w}
              {...(w === state.promptWeight
                ? { variant: 'primary' as const }
                : { plain: true as const, dimColor: true })}
              onPress={() => switchPromptWeight(w)}
            />
          ))}
          <Button
            key="cfm-auto"
            label={state.fullAuto ? 'auto:on' : 'auto:off'}
            {...(state.fullAuto ? { variant: 'primary' as const } : { plain: true as const, dimColor: true })}
            onPress={toggleFullAuto}
          />
          <Box flexGrow={1} />
          <Button key="cfm-copy" plain label="Copy" onPress={copyReport} />
          <Button key="cfm-ref" plain label="Refresh" onPress={refreshHud} />
          <Button key="cfm-plan" plain label="Plan" onPress={triggerPlan} />
          <Button key="cfm-mob" plain label="Mob" onPress={triggerMob} />
          <Button key="cfm-dash" plain label="Dashboard" onPress={openDashboard} />
          <Button key="cfm-fold" plain label="Compact" onPress={toggleDrawer} />
        </Box>
        {detailsNode}
      </Box>
    )
  }).catch(($, evt, next) => next(evt))
}

export default register
