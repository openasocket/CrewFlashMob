'use strict';
/**
 * Zero-dependency verifier for CrewFlashMob Scenario 04:
 * Build an Executive PowerPoint Slide Deck (`.pptx`).
 *
 * Adapts dynamically to the active `topic-brief.json` inside the workspace
 * (any of the 5 curated rotating topics OR a custom user-supplied topic).
 *
 * Exports `{ SCENARIO, verifyWorkspace }`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseBoard, CHECKERS } = require('../../../lib/flashmob');
const { readPptx } = require('./pptx-util');

const SCENARIO = Object.freeze({
  id: '04-executive-ppt-deck',
  number: 4,
  slug: 'executive-ppt-deck',
  title: 'Build an Executive PowerPoint Slide Deck',
  subtitle: 'Executive Strategy & Boardroom Deck · 4 Parallel Lanes + Verifiers (Rotating or Custom Topic)',
  agents: ['RainMaker', 'StoryTeller', 'MeasureUp', 'Hipster'],
  supportsTopics: true,
});

const CHECKER_HANDLES = new Set(CHECKERS.map((c) => c.handle));
const EXPECTED_WORKER_HANDLES = ['exec-framing', 'exec-narrative', 'exec-metrics', 'exec-deck-design'];
const PLACEHOLDER_RE = /\b(?:TODO|TBD|FIXME|Lorem ipsum|PLACEHOLDER|TK)\b|\[PLACEHOLDER\]/i;
const FABRICATED_HYPE_RE = /\b1000\s*%\s*ROI\b|\bguaranteed\s+100x\b/i;

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { ok: false, text: '', error: `Missing file: ${filePath}` };
    }
    const text = fs.readFileSync(filePath, 'utf8');
    return {
      ok: text.trim().length > 0,
      text,
      error: text.trim().length > 0 ? null : `Empty file: ${filePath}`,
    };
  } catch (err) {
    return { ok: false, text: '', error: err.message };
  }
}

function readJsonSafe(filePath) {
  const res = readTextSafe(filePath);
  if (!res.ok) return { ok: false, data: null, error: res.error };
  try {
    return { ok: true, data: JSON.parse(res.text), error: null };
  } catch (err) {
    return { ok: false, data: null, error: `Invalid JSON in ${filePath}: ${err.message}` };
  }
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatWithCommas(num) {
  return Math.round(num).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function matchesMetricValue(text, key, rawValue) {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return false;
  const keyLower = String(key || '').toLowerCase();

  if (keyLower.endsWith('usd')) {
    const patterns = [
      `\\$?\\s*${escapeRegExp(formatWithCommas(rawValue))}\\b`,
      `\\$?\\s*${escapeRegExp(String(rawValue))}\\b`,
    ];
    if (rawValue >= 1000000) {
      const m1 = (rawValue / 1000000).toFixed(1).replace(/\.0$/, '');
      const m2 = (rawValue / 1000000).toFixed(2).replace(/0$/, '').replace(/\.$/, '');
      patterns.push(`\\$?\\s*${escapeRegExp(m1)}\\s*(?:M|million)\\b`);
      patterns.push(`\\$?\\s*${escapeRegExp(m2)}\\s*(?:M|million)\\b`);
    } else if (rawValue >= 1000) {
      const k1 = (rawValue / 1000).toFixed(1).replace(/\.0$/, '');
      patterns.push(`\\$?\\s*${escapeRegExp(k1)}\\s*K\\b`);
    }
    return new RegExp(patterns.join('|'), 'i').test(text);
  }

  if (keyLower.endsWith('pct')) {
    const valStr = escapeRegExp(String(rawValue));
    return new RegExp(`\\b${valStr}(?:\\.0+)?\\s*(?:%|percent)\\b`, 'i').test(text);
  }

  const valStr = escapeRegExp(String(rawValue));
  return new RegExp(`\\b${valStr}\\b`, 'i').test(text);
}

function countKeywordHits(text, keywords) {
  const lower = String(text || '').toLowerCase();
  const matched = [];
  for (const kw of keywords || []) {
    const clean = String(kw || '').trim();
    if (!clean) continue;
    if (lower.includes(clean.toLowerCase())) {
      matched.push(clean);
    }
  }
  return matched;
}

function extractDistinctQuantFigures(text) {
  const matches =
    String(text || '').match(
      /(?:\$\s*\d[\d,.]*\s*[KMBkmb]?|\b\d+(?:\.\d+)?\s*%|\b\d+(?:\.\d+)?\s*(?:months?|mos?\b|weeks?|days?|hours?|minutes?|mins?|bps|x)\b)/gi
    ) || [];
  const norm = new Set(matches.map((m) => m.toLowerCase().replace(/\s+/g, ' ').trim()));
  return [...norm];
}

function buildLaneResult({ id, agent, lane, file, checks }) {
  const passedCount = checks.filter((c) => c.passed).length;
  const totalCount = checks.length;
  return {
    id,
    agent,
    lane,
    file,
    passed: totalCount > 0 && passedCount === totalCount,
    passedCount,
    totalCount,
    checks,
  };
}

function verifyWorkspace(workspaceDir) {
  const root = path.resolve(workspaceDir);

  const topicPath = path.join(root, 'topic-brief.json');
  const briefPath = path.join(root, 'deliverables', 'executive-brief.md');
  const outlinePath = path.join(root, 'deliverables', 'slide-outline.md');
  const metricsPath = path.join(root, 'deliverables', 'metrics-appendix.md');
  const pptxPath = path.join(root, 'deliverables', 'executive-deck.pptx');
  const previewPath = path.join(root, 'deliverables', 'deck-preview.html');
  const boardPath = path.join(root, '.crew', 'flashmob', 'executive-ppt-deck', 'board.md');

  const topicRes = readJsonSafe(topicPath);
  const topic = topicRes.ok && topicRes.data ? topicRes.data : {};
  const topicTitle = String(topic.title || 'Executive Strategy Deck');
  const topicKeywords = Array.isArray(topic.keywords) ? topic.keywords : [];
  const topicMetrics = topic.metrics && typeof topic.metrics === 'object' ? topic.metrics : {};
  const metricEntries = Object.entries(topicMetrics).filter(([, v]) => typeof v === 'number');
  const isCustomTopic = Boolean(topic.custom) || metricEntries.length === 0;

  const briefRes = readTextSafe(briefPath);
  const outlineRes = readTextSafe(outlinePath);
  const metricsRes = readTextSafe(metricsPath);
  const previewRes = readTextSafe(previewPath);
  const boardRes = readTextSafe(boardPath);

  let pptx = null;
  let pptxError = null;
  try {
    if (!fs.existsSync(pptxPath) || !fs.statSync(pptxPath).isFile()) {
      pptxError = `Missing file: ${pptxPath}`;
    } else {
      pptx = readPptx(pptxPath);
    }
  } catch (err) {
    pptxError = err && err.message ? err.message : String(err);
  }

  const pptxAllSlideText = pptx ? pptx.slides.map((s) => s.text).join('\n') : '';
  const pptxAllNotesText = pptx ? pptx.notes.map((n) => n.text).join('\n') : '';
  const pptxFullText = `${pptxAllSlideText}\n${pptxAllNotesText}`;

  const allDeliverableTexts = [
    { name: 'executive-brief.md', text: briefRes.text },
    { name: 'slide-outline.md', text: outlineRes.text },
    { name: 'metrics-appendix.md', text: metricsRes.text },
    { name: 'deck-preview.html', text: previewRes.text },
    { name: 'executive-deck.pptx', text: pptxFullText },
  ];

  const placeholderLeaks = allDeliverableTexts
    .filter((d) => d.text && PLACEHOLDER_RE.test(d.text))
    .map((d) => `${d.name} (${d.text.match(PLACEHOLDER_RE)[0]})`);

  // -------------------------------------------------------------------------
  // Lane 1: RainMaker (value) — Executive thesis, decision ask, crisp cutline
  // -------------------------------------------------------------------------
  const briefHasDecisionAsk =
    briefRes.ok &&
    /(?:decision|executive ask|board ask|recommendation|approve|approval)/i.test(briefRes.text) &&
    /(?:thesis|executive summary|strategic|bottom line)/i.test(briefRes.text);

  const slideCount = pptx ? pptx.slides.length : 0;
  const crispSlideCutline = Boolean(pptx) && slideCount >= 7 && slideCount <= 12;

  const rainmakerLane = buildLaneResult({
    id: 'exec-framing',
    agent: 'RainMaker',
    lane: 'value',
    file: 'deliverables/executive-brief.md',
    checks: [
      {
        id: 'exec-thesis-and-ask',
        label: 'Executive brief opens with clear strategic thesis and explicit C-suite decision ask',
        passed: briefHasDecisionAsk,
        evidence: briefRes.ok
          ? briefHasDecisionAsk
            ? 'executive-brief.md states executive thesis and boardroom decision ask'
            : 'executive-brief.md is missing an explicit thesis or C-suite decision/approval ask'
          : briefRes.error,
      },
      {
        id: 'crisp-slide-cutline',
        label: 'PowerPoint deck stays crisp and executive-focused (7 to 12 slides)',
        passed: crispSlideCutline,
        evidence: pptx
          ? `${slideCount} slide(s) in deliverables/executive-deck.pptx (target: 7-12)`
          : pptxError || 'executive-deck.pptx unavailable',
      },
      {
        id: 'zero-placeholders',
        label: 'Zero placeholder text (TODO, TBD, Lorem ipsum, [PLACEHOLDER]) across deliverables',
        passed:
          briefRes.ok &&
          metricsRes.ok &&
          Boolean(pptx) &&
          placeholderLeaks.length === 0,
        evidence:
          placeholderLeaks.length > 0
            ? `Found placeholder text in: ${placeholderLeaks.join(', ')}`
            : briefRes.ok && metricsRes.ok && pptx
              ? 'Zero placeholder tokens found across brief, outline, appendix, HTML preview, and .pptx'
              : 'One or more required deliverables missing',
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 2: StoryTeller (narrative) — Cohesive storyline, topic alignment, density
  // -------------------------------------------------------------------------
  const briefWordCount = briefRes.ok ? briefRes.text.split(/\s+/).filter(Boolean).length : 0;
  const briefKeywords = countKeywordHits(briefRes.text, topicKeywords);
  const minKeywordReq = Math.min(2, Math.max(1, topicKeywords.length));
  const briefGrounded =
    briefRes.ok &&
    briefWordCount >= 120 &&
    (topicKeywords.length === 0 || briefKeywords.length >= minKeywordReq);

  const outlineSlideHeaders = outlineRes.ok
    ? (outlineRes.text.match(/^#{2,3}\s+slide\s+\d+/gim) || []).length
    : 0;
  const outlineHasNotes = outlineRes.ok && /speaker\s+notes?/i.test(outlineRes.text);
  const outlineValid = outlineRes.ok && outlineSlideHeaders >= 7 && outlineHasNotes;

  const pptxKeywords = countKeywordHits(pptxFullText, topicKeywords);
  const pptxTopicAligned =
    Boolean(pptx) &&
    (topicKeywords.length === 0
      ? pptxAllSlideText.toLowerCase().includes(topicTitle.toLowerCase().slice(0, 12))
      : pptxKeywords.length >= minKeywordReq);

  const avgWordsPerSlide =
    pptx && pptx.slides.length > 0
      ? Number(
          (
            pptx.slides.reduce((sum, s) => sum + s.wordCount, 0) / pptx.slides.length
          ).toFixed(1)
        )
      : 0;
  const emptySlides = pptx ? pptx.slides.filter((s) => s.wordCount < 5).length : 0;
  const scannableDensity =
    Boolean(pptx) &&
    pptx.slides.length >= 7 &&
    emptySlides === 0 &&
    avgWordsPerSlide >= 12 &&
    avgWordsPerSlide <= 180;

  const storytellerLane = buildLaneResult({
    id: 'exec-narrative',
    agent: 'StoryTeller',
    lane: 'narrative',
    file: 'deliverables/slide-outline.md',
    checks: [
      {
        id: 'brief-topic-narrative',
        label: 'Executive brief tells a cohesive C-suite narrative grounded in active topic-brief.json',
        passed: briefGrounded,
        evidence: briefRes.ok
          ? `${briefWordCount} words; matched topic keywords [${briefKeywords.join(', ')}] (${briefKeywords.length}/${topicKeywords.length})`
          : briefRes.error,
      },
      {
        id: 'slide-outline-complete',
        label: 'Slide outline defines >= 7 action-titled slides with presenter speaker notes',
        passed: outlineValid,
        evidence: outlineRes.ok
          ? `${outlineSlideHeaders} slide section(s) found; speaker notes present=${outlineHasNotes}`
          : outlineRes.error,
      },
      {
        id: 'pptx-topic-alignment',
        label: 'PowerPoint slide text reflects the active topic title and key strategic themes',
        passed: pptxTopicAligned,
        evidence: pptx
          ? `Matched ${pptxKeywords.length}/${topicKeywords.length} topic keywords in .pptx [${pptxKeywords.join(', ')}]`
          : pptxError || 'executive-deck.pptx unavailable',
      },
      {
        id: 'executive-slide-density',
        label: 'Slides maintain concise executive density (no empty slides; 12-180 avg words/slide)',
        passed: scannableDensity,
        evidence: pptx
          ? `${pptx.slides.length} slides, ${emptySlides} sparse/empty, avg ${avgWordsPerSlide} words/slide`
          : pptxError || 'executive-deck.pptx unavailable',
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 3: MeasureUp (metrics) — Verified numbers, sensitivity table, no hype
  // -------------------------------------------------------------------------
  const matchedMetricsInAppendix = metricEntries
    .filter(([k, v]) => matchesMetricValue(metricsRes.text, k, v))
    .map(([k]) => k);
  const customAppendixQuant = extractDistinctQuantFigures(metricsRes.text);
  const requiredCuratedMatches = Math.min(4, metricEntries.length);

  const appendixGrounded = metricsRes.ok && (
    isCustomTopic
      ? customAppendixQuant.length >= 3
      : matchedMetricsInAppendix.length >= requiredCuratedMatches
  );

  const hasSensitivityTable =
    metricsRes.ok &&
    /\|[^\n]+\|/.test(metricsRes.text) &&
    /(?:downside|conservative|sensitivity|stress|pessimistic|base\s+case)/i.test(metricsRes.text);

  const hypeLeaks = allDeliverableTexts
    .filter((d) => d.text && FABRICATED_HYPE_RE.test(d.text))
    .map((d) => d.name);
  const noFabricatedHype = metricsRes.ok && Boolean(pptx) && hypeLeaks.length === 0;

  const matchedMetricsInPptx = metricEntries
    .filter(([k, v]) => matchesMetricValue(pptxAllSlideText, k, v))
    .map(([k]) => k);
  const pptxQuantFigures = extractDistinctQuantFigures(pptxAllSlideText);
  const pptxHasVerifiedNumbers =
    Boolean(pptx) &&
    (isCustomTopic
      ? pptxQuantFigures.length >= 2
      : matchedMetricsInPptx.length >= Math.min(2, metricEntries.length));

  const measureupLane = buildLaneResult({
    id: 'exec-metrics',
    agent: 'MeasureUp',
    lane: 'metrics',
    file: 'deliverables/metrics-appendix.md',
    checks: [
      {
        id: 'metrics-appendix-grounded',
        label: isCustomTopic
          ? 'Metrics appendix defines >= 3 concrete, transparent quantified KPIs for custom topic'
          : 'Metrics appendix reconciles grounded KPIs from topic-brief.json',
        passed: appendixGrounded,
        evidence: metricsRes.ok
          ? isCustomTopic
            ? `Found ${customAppendixQuant.length} distinct quantified figures in metrics-appendix.md`
            : `Matched ${matchedMetricsInAppendix.length}/${metricEntries.length} grounded metrics (${matchedMetricsInAppendix.join(', ')})`
          : metricsRes.error,
      },
      {
        id: 'downside-sensitivity-table',
        label: 'Metrics appendix includes a structured Markdown downside/sensitivity analysis table',
        passed: hasSensitivityTable,
        evidence: metricsRes.ok
          ? hasSensitivityTable
            ? 'Markdown sensitivity/downside table verified in metrics-appendix.md'
            : 'Missing Markdown table or downside/conservative sensitivity scenarios in metrics-appendix.md'
          : metricsRes.error,
      },
      {
        id: 'no-fabricated-hype',
        label: 'Zero fabricated starter hype claims (1000% ROI / guaranteed 100x) across deliverables',
        passed: noFabricatedHype,
        evidence:
          hypeLeaks.length > 0
            ? `Fabricated hype still present in: ${hypeLeaks.join(', ')}`
            : metricsRes.ok && pptx
              ? 'Zero fabricated 1000% ROI claims across all deliverables'
              : 'Required deliverables missing',
      },
      {
        id: 'pptx-quantified-metrics',
        label: 'PowerPoint slides cite verified quantitative KPIs matching metrics-appendix.md',
        passed: pptxHasVerifiedNumbers,
        evidence: pptx
          ? isCustomTopic
            ? `Found ${pptxQuantFigures.length} quantified KPI figures across slides`
            : `Matched ${matchedMetricsInPptx.length}/${metricEntries.length} topic metrics on slides (${matchedMetricsInPptx.join(', ')})`
          : pptxError || 'executive-deck.pptx unavailable',
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 4: Hipster (experience) — Valid 16:9 .pptx, visual hierarchy, notes, HTML preview
  // -------------------------------------------------------------------------
  const allSlidesWellFormed =
    Boolean(pptx) && pptx.slides.length > 0 && pptx.slides.every((s) => s.wellFormed);
  const validPptxArchive = Boolean(pptx) && allSlidesWellFormed && pptx.byteLength >= 4000;

  const widescreen16x9 =
    Boolean(pptx) &&
    pptx.widthEmu > pptx.heightEmu &&
    pptx.aspectRatio >= 1.65 &&
    pptx.aspectRatio <= 1.9;

  const minShapeCount =
    pptx && pptx.slides.length > 0
      ? Math.min(...pptx.slides.map((s) => s.shapeCount))
      : 0;
  const structuredSlides =
    Boolean(pptx) && pptx.slides.length >= 7 && minShapeCount >= 3;

  const nonEmptyNotesCount = pptx
    ? pptx.notes.filter((n) => n.wellFormed && n.text.trim().length >= 15).length
    : 0;
  const hasEmbeddedNotes = Boolean(pptx) && nonEmptyNotesCount >= 5;

  const previewClean =
    previewRes.ok &&
    /<!doctype\s+html/i.test(previewRes.text) &&
    /name=["']viewport["']/i.test(previewRes.text) &&
    /prefers-color-scheme/i.test(previewRes.text) &&
    !/\.innerHTML\s*=/.test(previewRes.text);

  const hipsterLane = buildLaneResult({
    id: 'exec-deck-design',
    agent: 'Hipster',
    lane: 'experience',
    file: 'deliverables/executive-deck.pptx',
    checks: [
      {
        id: 'valid-openxml-pptx',
        label: 'deliverables/executive-deck.pptx is a valid OpenXML ZIP presentation with well-formed XML',
        passed: validPptxArchive,
        evidence: pptx
          ? `${pptx.byteLength} bytes, ${pptx.entryCount} ZIP entries, ${pptx.slides.length} well-formed slides`
          : pptxError || 'Missing or corrupt .pptx',
      },
      {
        id: 'widescreen-16-9',
        label: 'Presentation uses widescreen 16:9 slide geometry',
        passed: widescreen16x9,
        evidence: pptx
          ? `${pptx.widthEmu} x ${pptx.heightEmu} EMU (aspect ratio ${pptx.aspectRatio}:1)`
          : pptxError || 'Unable to inspect slide geometry',
      },
      {
        id: 'visual-slide-structure',
        label: 'Every slide has structured visual hierarchy (>= 3 shapes/elements per slide across >= 7 slides)',
        passed: structuredSlides,
        evidence: pptx
          ? `${pptx.slides.length} slides; minimum shapes per slide=${minShapeCount}`
          : pptxError || 'executive-deck.pptx unavailable',
      },
      {
        id: 'embedded-speaker-notes',
        label: 'Deck embeds presenter speaker notes inside ppt/notesSlides/notesSlide*.xml (>= 5 slides)',
        passed: hasEmbeddedNotes,
        evidence: pptx
          ? `${nonEmptyNotesCount} slide(s) with embedded speaker notes`
          : pptxError || 'executive-deck.pptx unavailable',
      },
      {
        id: 'responsive-html-preview',
        label: 'deliverables/deck-preview.html provides responsive light/dark deck preview with zero .innerHTML',
        passed: previewClean,
        evidence: previewRes.ok
          ? previewClean
            ? 'deck-preview.html has viewport meta, prefers-color-scheme theming, and zero .innerHTML ='
            : 'deck-preview.html missing viewport/prefers-color-scheme or contains unsafe .innerHTML ='
          : previewRes.error,
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 5: Independent Verifier — Board protocol & cross-deliverable consistency
  // -------------------------------------------------------------------------
  let boardValid = false;
  let boardError = null;
  let workerPosts = 0;
  let verifierApproved = false;

  if (boardRes.ok) {
    try {
      const parsed = parseBoard(boardRes.text);
      boardValid = true;
      const seenWorkers = new Set();
      for (const msg of parsed.posts || []) {
        if (EXPECTED_WORKER_HANDLES.includes(msg.from)) {
          seenWorkers.add(msg.from);
        }
        const isVerifierHandle =
          CHECKER_HANDLES.has(msg.from) ||
          /auditor|verifier/i.test(msg.from);
        if (isVerifierHandle && /\bAPPROVED\b/.test(msg.body)) {
          verifierApproved = true;
        }
      }
      workerPosts = seenWorkers.size;
    } catch (err) {
      boardError = err && err.message ? err.message : String(err);
    }
  } else {
    boardError = boardRes.error;
  }

  const titleTokens = topicTitle
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4);
  const tokenCheck = (text) => {
    const lower = String(text || '').toLowerCase();
    return titleTokens.some((tok) => lower.includes(tok.toLowerCase()));
  };
  const crossArtifactConsistent =
    topicRes.ok &&
    briefRes.ok &&
    metricsRes.ok &&
    Boolean(pptx) &&
    (titleTokens.length === 0 ||
      (tokenCheck(briefRes.text) && tokenCheck(metricsRes.text) && tokenCheck(pptxFullText)));

  const verifierLane = buildLaneResult({
    id: 'verifier',
    agent: 'Independent Verifier',
    lane: 'verifier',
    file: '.crew/flashmob/executive-ppt-deck/board.md',
    checks: [
      {
        id: 'board-protocol-valid',
        label: 'FlashMob board passes crew-flashmob board validate schema',
        passed: boardValid,
        evidence: boardValid
          ? 'board.md parsed cleanly via parseBoard()'
          : boardError || 'board.md missing or invalid',
      },
      {
        id: 'board-worker-updates',
        label: 'Board records completion posts from all 4 specialist lanes',
        passed: boardValid && workerPosts >= 4,
        evidence: `Found ${workerPosts}/4 expected worker handles on board.md`,
      },
      {
        id: 'board-verifier-approved',
        label: 'Independent read-only verifier posted explicit APPROVED sign-off on board.md',
        passed: boardValid && verifierApproved,
        evidence: verifierApproved
          ? 'Read-only verifier APPROVED sign-off verified on board.md'
          : 'Missing read-only verifier APPROVED sign-off on board.md',
      },
      {
        id: 'cross-deliverable-topic-consistency',
        label: 'Active topic from topic-brief.json is consistent across brief, metrics appendix, and .pptx',
        passed: crossArtifactConsistent,
        evidence: crossArtifactConsistent
          ? `Active topic "${topicTitle}" verified consistently across topic-brief.json, brief, metrics, and .pptx`
          : `Topic "${topicTitle}" missing or inconsistent across deliverables`,
      },
    ],
  });

  const lanes = [
    rainmakerLane,
    storytellerLane,
    measureupLane,
    hipsterLane,
    verifierLane,
  ];
  const passed = lanes.every((l) => l.passed);

  return {
    scenario: SCENARIO,
    activeTopic: {
      id: topic.id || null,
      title: topicTitle,
      custom: isCustomTopic,
      selectionMode: topic.selectionMode || (isCustomTopic ? 'custom' : 'default'),
    },
    passed,
    lanes,
  };
}

module.exports = {
  SCENARIO,
  verifyWorkspace,
};
