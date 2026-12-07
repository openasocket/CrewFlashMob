'use strict';
/**
 * Topic catalog loader, automatic rotation, CLI selector, and interactive TTY
 * prompt for Scenario 04 (Build an Executive PowerPoint Slide Deck).
 *
 * Zero external dependencies (Node.js stdlib only).
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('./fs-safe');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_TOPICS_FILE = path.join(
  REPO_ROOT,
  'examples',
  'scenarios',
  '04-executive-ppt-deck',
  'topics.json'
);
const MAX_TOPICS_FILE_BYTES = 256 * 1024;
const MAX_STATE_FILE_BYTES = 16 * 1024;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'under',
  'without', 'about', 'through', 'between', 'across', 'your', 'our', 'their',
  'strategy', 'plan', 'roadmap', 'executive', 'deck', 'presentation', 'slides',
  'briefing', 'review', 'update', 'board', 'senior', 'leadership', 'q1', 'q2',
  'q3', 'q4', '2025', '2026', '2027', '2028',
]);

function loadExecutiveTopics(topicsFile = DEFAULT_TOPICS_FILE) {
  const raw = readRegularFileBounded(topicsFile, MAX_TOPICS_FILE_BYTES, 'topics catalog');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.topics) || parsed.topics.length === 0) {
    throw new Error(`Invalid executive topics catalog: expected non-empty topics[] in ${topicsFile}`);
  }
  return parsed.topics.map((t, idx) => ({
    ...t,
    number: Number.isInteger(t.number) ? t.number : idx + 1,
    custom: Boolean(t.custom),
  }));
}

function slugifyTopicTitle(title) {
  const base = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/(?<!-)-+$/, '')
    .slice(0, 48);
  return base || 'executive-topic';
}

function validateTopicTitle(rawTitle) {
  const cleaned = String(rawTitle || '').trim();
  if (cleaned.length < 3 || cleaned.length > 160) {
    throw new Error(
      `Invalid custom --topic: expected 3..160 characters (got ${cleaned.length})`
    );
  }
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error('Invalid custom --topic: control characters are not allowed');
    }
  }
  return cleaned;
}

function extractKeywordsFromTitle(title) {
  const tokens = String(title || '')
    .replace(/[^A-Za-z0-9+/\- ]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);

  const unique = [];
  const seen = new Set();
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (STOP_WORDS.has(lower)) continue;
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(tok);
    }
  }

  if (unique.length >= 2) return unique.slice(0, 6);

  // Fallback: keep all >=2-char tokens if title was mostly generic words
  const fallback = [];
  const seenFb = new Set();
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (!seenFb.has(lower)) {
      seenFb.add(lower);
      fallback.push(tok);
    }
  }
  return fallback.slice(0, 6);
}

function buildCustomTopicBrief(rawTitle, { quarter = '2026-Q4' } = {}) {
  const title = validateTopicTitle(rawTitle);
  const keywords = extractKeywordsFromTitle(title);
  return {
    number: null,
    id: `custom-${slugifyTopicTitle(title)}`,
    title,
    custom: true,
    audience: 'Senior Executive Leadership (CEO, CFO, COO, CTO) & Board of Directors',
    quarter,
    executiveAsk: `Approve a phased, ROI-backed 90-day executive execution plan for "${title}" with clear ownership, budget envelope, measurable KPIs, and board governance checkpoints.`,
    headlineThesis: `Focused execution on "${title}" unlocks measurable business impact inside 90 days while bounding financial, operational, and governance risk.`,
    keywords,
    metrics: {},
    assumptionsGuidance:
      'Custom user-supplied topic: establish explicit, realistic, internally consistent quantified KPIs (budget/investment, target financial or operational impact, payback or timeline, and downside sensitivity) in deliverables/metrics-appendix.md and cite those exact figures on the slides.',
    roadmapPhases: [
      `Days 1-30: Baseline current performance, lock executive sponsors and governance guardrails for "${title}".`,
      `Days 31-60: Execute high-leverage pilot workstreams with weekly KPI telemetry and risk checkpoints.`,
      `Days 61-90: Scale validated initiatives, audit realized ROI against baseline, and present Q+1 expansion gate.`,
    ],
    risks: [
      `Scope creep diluting executive focus and delaying measurable impact for "${title}"`,
      'Under-resourced operational adoption or unclear cross-functional ownership',
      'Financial or compliance downside if KPIs and guardrails are not audited monthly',
    ],
  };
}

function getDayOfYearIndex(len, now = new Date()) {
  if (!len || len <= 0) return 0;
  const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 0));
  const diff = now.getTime() - start.getTime();
  const day = Math.floor(diff / (24 * 60 * 60 * 1000));
  return Math.abs(day) % len;
}

function resolveDefaultRotationStatePath(cwd = process.cwd()) {
  return path.join(path.resolve(cwd), '.crew', 'scenario-04-rotation.json');
}

function readRotationIndex(topics, statePath) {
  if (!topics || topics.length === 0) return 0;
  if (statePath) {
    try {
      const st = assertNotSymlinkIfExists(statePath, 'topic rotation state');
      if (st && st.isFile()) {
        const raw = readRegularFileBounded(statePath, MAX_STATE_FILE_BYTES, 'topic rotation state');
        const parsed = JSON.parse(raw);
        if (parsed && Number.isInteger(parsed.nextIndex) && parsed.nextIndex >= 0) {
          return parsed.nextIndex % topics.length;
        }
      }
    } catch {
      // Fall through cleanly to deterministic fallback
    }
  }
  return getDayOfYearIndex(topics.length);
}

function writeRotationIndex(nextIndex, topicId, statePath) {
  if (!statePath) return false;
  try {
    assertNoAncestorSymlinks(statePath, 'topic rotation state');
    const payload = {
      schemaVersion: 1,
      nextIndex,
      lastTopicId: topicId,
      updatedAt: new Date().toISOString(),
    };
    writeAtomicNoFollow(statePath, `${JSON.stringify(payload, null, 2)}\n`, 'topic rotation state');
    return true;
  } catch {
    // Non-fatal on read-only workspaces
    return false;
  }
}

function getNextRotatedTopic(topics, { statePath = null, advanceRotation = true } = {}) {
  if (!Array.isArray(topics) || topics.length === 0) {
    throw new Error('Topics catalog is empty');
  }
  const idx = readRotationIndex(topics, statePath);
  const selected = topics[idx];
  const nextIndex = (idx + 1) % topics.length;
  if (advanceRotation && statePath) {
    writeRotationIndex(nextIndex, selected.id, statePath);
  }
  return {
    topic: { ...selected, custom: false, selectionMode: 'rotated' },
    index: idx,
    nextIndex,
  };
}

function matchCuratedTopic(topics, selector) {
  if (selector === undefined || selector === null) return null;
  const raw = String(selector).trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  return (
    topics.find(
      (t) =>
        String(t.number) === lower ||
        `0${t.number}` === lower ||
        String(t.id).toLowerCase() === lower ||
        String(t.title).toLowerCase() === lower
    ) || null
  );
}

/**
 * Resolve a topic selector string:
 * - empty / null / 'rotate' / 'auto' -> next topic in rotation
 * - '1'..'5' or curated slug/title -> matching curated topic
 * - any other 3..160 char string -> custom user-steered executive topic
 */
function resolveTopicSelection(
  topics,
  selector,
  { statePath = null, advanceRotation = true } = {}
) {
  const raw = selector === undefined || selector === null ? '' : String(selector).trim();
  const lower = raw.toLowerCase();

  if (!raw || lower === 'rotate' || lower === 'auto') {
    const rotated = getNextRotatedTopic(topics, { statePath, advanceRotation });
    return rotated.topic;
  }

  const matched = matchCuratedTopic(topics, raw);
  if (matched) {
    if (advanceRotation && statePath) {
      const idx = topics.indexOf(matched);
      if (idx >= 0) {
        writeRotationIndex((idx + 1) % topics.length, matched.id, statePath);
      }
    }
    return { ...matched, custom: false, selectionMode: 'selected' };
  }

  // Reject purely numeric out-of-range numbers like "99" or "0" so typos fail clearly
  if (/^\d+$/.test(raw)) {
    throw new Error(
      `Unknown curated topic number '${raw}'. Choose 1..${topics.length}, 'rotate', a topic slug, or enter a custom topic title.`
    );
  }

  return {
    ...buildCustomTopicBrief(raw),
    selectionMode: 'custom',
  };
}

function formatTopicBriefForWorkspace(topic) {
  return {
    schemaVersion: 1,
    scenarioId: '04-executive-ppt-deck',
    selectedAt: new Date().toISOString(),
    selectionMode: topic.selectionMode || (topic.custom ? 'custom' : 'selected'),
    number: topic.number ?? null,
    id: topic.id,
    title: topic.title,
    custom: Boolean(topic.custom),
    audience: topic.audience,
    quarter: topic.quarter || '2026-Q4',
    executiveAsk: topic.executiveAsk,
    headlineThesis: topic.headlineThesis,
    keywords: Array.isArray(topic.keywords) ? topic.keywords : [],
    metrics: topic.metrics && typeof topic.metrics === 'object' ? topic.metrics : {},
    ...(topic.assumptionsGuidance ? { assumptionsGuidance: topic.assumptionsGuidance } : {}),
    roadmapPhases: Array.isArray(topic.roadmapPhases) ? topic.roadmapPhases : [],
    risks: Array.isArray(topic.risks) ? topic.risks : [],
  };
}

function promptForTopicInteractive(
  topics,
  {
    statePath = null,
    advanceRotation = true,
    stdin = process.stdin,
    stdout = process.stdout,
  } = {}
) {
  const nextIndex = readRotationIndex(topics, statePath);
  const rotatedDefault = topics[nextIndex];

  stdout.write('\nSelect an Executive Deck Topic for Scenario 04 (or type your own custom topic):\n\n');
  for (let i = 0; i < topics.length; i += 1) {
    const t = topics[i];
    const badge = i === nextIndex ? '  [next in rotation]' : '';
    stdout.write(`  ${t.number}. ${t.title} (${t.id})${badge}\n`);
  }
  stdout.write(
    `\nEnter 1-${topics.length}, a slug, a custom executive topic, or press Enter for [${rotatedDefault.number}: ${rotatedDefault.title}]: `
  );

  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: stdin,
      output: stdout,
      terminal: Boolean(stdin && stdin.isTTY && stdout && stdout.isTTY),
    });

    let settled = false;
    rl.on('close', () => {
      if (!settled) {
        settled = true;
        try {
          resolve(resolveTopicSelection(topics, 'rotate', { statePath, advanceRotation }));
        } catch (err) {
          reject(err);
        }
      }
    });

    rl.question('', (answer) => {
      settled = true;
      rl.close();
      try {
        const trimmed = String(answer || '').trim();
        const chosen = resolveTopicSelection(topics, trimmed || 'rotate', {
          statePath,
          advanceRotation,
        });
        resolve(chosen);
      } catch (err) {
        reject(err);
      }
    });
  });
}

module.exports = {
  DEFAULT_TOPICS_FILE,
  loadExecutiveTopics,
  slugifyTopicTitle,
  validateTopicTitle,
  extractKeywordsFromTitle,
  buildCustomTopicBrief,
  resolveDefaultRotationStatePath,
  readRotationIndex,
  getNextRotatedTopic,
  matchCuratedTopic,
  resolveTopicSelection,
  formatTopicBriefForWorkspace,
  promptForTopicInteractive,
};
