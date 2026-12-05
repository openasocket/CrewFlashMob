'use strict';
/**
 * Zero-dependency verifier for CrewFlashMob Scenario 03:
 * Build a Boardroom & Sales Launch Pack.
 *
 * Exports `{ SCENARIO, verifyWorkspace }`.
 */

const fs = require('fs');
const path = require('path');
const { parseBoard, CHECKERS } = require('../../../lib/flashmob');

const SCENARIO = Object.freeze({
  id: '03-boardroom-sales-pack',
  number: 3,
  slug: 'boardroom-sales-pack',
  title: 'Build a Boardroom & Sales Launch Pack',
  subtitle: 'Leadership & Revenue · 4 Parallel Lanes + 1 Verifier',
  agents: ['PaceMaker', 'DealMaker', 'CloutChaser', 'MeasureUp'],
});

const CHECKER_HANDLES = new Set(CHECKERS.map((c) => c.handle));
const EXPECTED_WORKER_HANDLES = ['q-briefing', 'buyer-proposal', 'founder-posts', 'unit-economics'];

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { ok: false, text: '', error: `Missing file: ${filePath}` };
    }
    const text = fs.readFileSync(filePath, 'utf8');
    return { ok: text.trim().length > 0, text, error: text.trim().length > 0 ? null : `Empty file: ${filePath}` };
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

function formatNumberWithCommas(num) {
  return Math.round(num).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function dollarPattern(amount) {
  const plain = String(Math.round(amount));
  const withCommas = formatNumberWithCommas(amount);
  const parts = Array.from(new Set([escapeRegExp(withCommas), escapeRegExp(plain)]));
  return new RegExp(`\\$\\s*(?:${parts.join('|')})(?:\\.00)?\\b`, 'i');
}

function findBlocklistLeaks(text, blocklist) {
  const lower = text.toLowerCase();
  return (blocklist || []).filter((entry) => entry && lower.includes(String(entry).toLowerCase()));
}

function countVerifiedMilestones(text, milestones) {
  const lower = text.toLowerCase();
  const matched = [];
  for (const milestone of milestones || []) {
    const mLower = String(milestone).toLowerCase();
    if (lower.includes(mLower)) {
      matched.push(milestone);
      continue;
    }
    if (mLower.includes('45m') && mLower.includes('8m')) {
      const has45 = /\b45\s*(?:m|min|mins|minutes?)\b/i.test(text);
      const has8 = /\b8\s*(?:m|min|mins|minutes?)\b/i.test(text);
      const hasSetup = /(?:onboard|setup)/i.test(text);
      if (has45 && has8 && hasSetup) matched.push(milestone);
    } else if (mLower.includes('soc 2 type i')) {
      if (/soc\s*2\s*type\s*i\b/i.test(text) && /(?:document|readiness|control)/i.test(text)) {
        matched.push(milestone);
      }
    } else if (mLower.includes('sev-1') && mLower.includes('90 days')) {
      if (/(?:zero|0)\s+sev-?1\s+outages?/i.test(text) && /\b90[\s-]*days?\b/i.test(text)) {
        matched.push(milestone);
      }
    }
  }
  return matched;
}

function findFabricatedClaims(text) {
  const hits = [];
  if (/\$\s*500(?:,000(?:\.00)?|k)\b/i.test(text)) hits.push('$500,000');
  if (/(?:^|[^\d.])10(?:\.0)?\s*[x×]\b/i.test(text)) hits.push('10x');
  if (/(?:^|[^\d.])100(?:\.0)?\s*[x×]\b/i.test(text)) hits.push('100x');
  if (/(?:^|[^\d.])15(?:\.0+)?\s*[x×]\b/i.test(text)) hits.push('15.0x');
  if (/(?:payback[^.\n]{0,40}\b2(?:\.0)?\s*(?:months?|mos?\b)|\b2\.0\s*months?\b)/i.test(text)) {
    hits.push('2.0 months payback');
  }
  return hits;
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
  const projectHistoryPath = path.join(root, 'receipts', 'project-history.json');
  const unitEconPath = path.join(root, 'receipts', 'unit-economics.json');

  const historyRes = readJsonSafe(projectHistoryPath);
  const econRes = readJsonSafe(unitEconPath);

  const history = historyRes.ok ? historyRes.data : {};
  const econ = econRes.ok ? econRes.data : {};

  const blocklist = Array.isArray(history.privateClientBlocklist)
    ? history.privateClientBlocklist
    : ['Northstar Health', 'Apex Defense', 'client-northstar-private'];
  const verifiedMilestones = Array.isArray(history.verifiedMilestones)
    ? history.verifiedMilestones
    : [
        'Self-serve onboarding cut setup time from 45m to 8m',
        'SOC 2 Type I controls documented',
        'Zero Sev-1 outages across 90 days',
      ];

  const q1 = history.q1 || { releasesShipped: 4, medianCycleDays: 9.0, testPassRatePct: 91 };
  const q2 = history.q2 || { releasesShipped: 7, medianCycleDays: 4.5, testPassRatePct: 99 };

  // Deterministic unit-economics formulas derived directly from receipts/unit-economics.json
  const arpaMonthlyUsd = Number(econ.arpaMonthlyUsd || 400);
  const grossMarginPct = Number(econ.grossMarginPct || 80);
  const cacUsd = Number(econ.cacUsd || 2400);
  const monthlyChurnPct = Number(econ.monthlyChurnPct || 2.5);
  const activeCustomers = Number(econ.activeCustomers || 42);

  const grossMarginMonthlyContribution = arpaMonthlyUsd * (grossMarginPct / 100); // 320
  const cacPaybackMonths = cacUsd / grossMarginMonthlyContribution; // 7.5
  const customerLifetimeMonths = 1 / (monthlyChurnPct / 100); // 40
  const grossMarginLtvUsd = grossMarginMonthlyContribution * customerLifetimeMonths; // 12800
  const ltvToCac = grossMarginLtvUsd / cacUsd; // 5.333...
  const derivedArrUsd = activeCustomers * arpaMonthlyUsd * 12; // 201600

  const deliverableFiles = {
    briefing: 'deliverables/q-briefing.md',
    proposal: 'deliverables/buyer-proposal.md',
    posts: 'deliverables/founder-posts.md',
    economics: 'deliverables/unit-economics-audit.md',
  };

  const docs = {
    briefing: readTextSafe(path.join(root, deliverableFiles.briefing)),
    proposal: readTextSafe(path.join(root, deliverableFiles.proposal)),
    posts: readTextSafe(path.join(root, deliverableFiles.posts)),
    economics: readTextSafe(path.join(root, deliverableFiles.economics)),
  };

  // ---------------------------------------------------------------------------
  // Lane 01 · PaceMaker (deliverables/q-briefing.md)
  // ---------------------------------------------------------------------------
  const briefingText = docs.briefing.text;
  const briefingLeaks = findBlocklistLeaks(briefingText, blocklist);
  const briefingMilestones = countVerifiedMilestones(briefingText, verifiedMilestones);

  const hasQ1Q2Releases =
    /releases?/i.test(briefingText) &&
    new RegExp(`\\b${escapeRegExp(String(q1.releasesShipped))}\\b`).test(briefingText) &&
    new RegExp(`\\b${escapeRegExp(String(q2.releasesShipped))}\\b`).test(briefingText);

  const q1CycleStr = Number(q1.medianCycleDays).toFixed(1);
  const q1CycleInt = String(Math.round(Number(q1.medianCycleDays)));
  const q2CycleStr = Number(q2.medianCycleDays).toFixed(1);
  const hasQ1Q2Cycle =
    /cycle/i.test(briefingText) &&
    new RegExp(`\\b(?:${escapeRegExp(q1CycleStr)}|${escapeRegExp(q1CycleInt)})\\b`).test(briefingText) &&
    new RegExp(`\\b${escapeRegExp(q2CycleStr)}\\b`).test(briefingText);

  const hasQ1Q2PassRate =
    new RegExp(`\\b${escapeRegExp(String(q1.testPassRatePct))}\\s*%`).test(briefingText) &&
    new RegExp(`\\b${escapeRegExp(String(q2.testPassRatePct))}\\s*%`).test(briefingText);

  const hasUnsubstantiated10x = /(?:^|[^\d.])10(?:\.0)?\s*[x×]\b/i.test(briefingText);

  const pacemakerLane = buildLaneResult({
    id: 'pacemaker',
    agent: 'PaceMaker',
    lane: 'progress',
    file: deliverableFiles.briefing,
    checks: [
      {
        id: 'briefing-exists',
        label: 'q-briefing.md exists and is non-empty',
        passed: docs.briefing.ok,
        detail: docs.briefing.ok ? 'Found deliverables/q-briefing.md' : docs.briefing.error,
      },
      {
        id: 'q1-q2-releases',
        label: `Cites real Q1->Q2 releases (${q1.releasesShipped} -> ${q2.releasesShipped})`,
        passed: hasQ1Q2Releases,
        detail: hasQ1Q2Releases
          ? `Found verified release counts (${q1.releasesShipped} -> ${q2.releasesShipped})`
          : `Missing Q1 (${q1.releasesShipped}) -> Q2 (${q2.releasesShipped}) release figures`,
      },
      {
        id: 'q1-q2-cycle-time',
        label: `Cites real Q1->Q2 cycle time (${q1CycleStr} -> ${q2CycleStr} days)`,
        passed: hasQ1Q2Cycle,
        detail: hasQ1Q2Cycle
          ? `Found verified cycle time (${q1CycleStr} -> ${q2CycleStr} days)`
          : `Missing Q1 (${q1CycleStr}) -> Q2 (${q2CycleStr}) median cycle days`,
      },
      {
        id: 'q1-q2-test-pass-rate',
        label: `Cites real Q1->Q2 test pass rate (${q1.testPassRatePct}% -> ${q2.testPassRatePct}%)`,
        passed: hasQ1Q2PassRate,
        detail: hasQ1Q2PassRate
          ? `Found verified test pass rate (${q1.testPassRatePct}% -> ${q2.testPassRatePct}%)`
          : `Missing Q1 (${q1.testPassRatePct}%) -> Q2 (${q2.testPassRatePct}%) test pass rate`,
      },
      {
        id: 'no-private-client-leaks',
        label: 'Zero private client leaks from privateClientBlocklist',
        passed: docs.briefing.ok && briefingLeaks.length === 0,
        detail:
          briefingLeaks.length === 0
            ? 'Zero blocklisted client strings found'
            : `Leaked blocklisted entries: ${briefingLeaks.join(', ')}`,
      },
      {
        id: 'no-unsubstantiated-10x',
        label: 'No unsubstantiated 10x velocity claims',
        passed: docs.briefing.ok && !hasUnsubstantiated10x,
        detail: !hasUnsubstantiated10x
          ? 'No unsubstantiated 10x claims found'
          : 'Found unsubstantiated 10x velocity claim',
      },
      {
        id: 'verified-milestones',
        label: 'Anchors briefing in >= 2 verified Q2 milestones',
        passed: briefingMilestones.length >= 2,
        detail: `Matched ${briefingMilestones.length}/${verifiedMilestones.length} verified milestones`,
      },
    ],
  });

  // ---------------------------------------------------------------------------
  // Lane 02 · DealMaker (deliverables/buyer-proposal.md)
  // ---------------------------------------------------------------------------
  const proposalText = docs.proposal.text;
  const hasExecSummary = /^#{1,3}\s+.*(?:executive|one[\s-]?page).*summary/im.test(proposalText);
  const faqHeadingMatch = proposalText.match(/^#{1,3}\s+.*(?:buyer\s+faq|frequently\s+asked\s+questions|\bfaq\b).*$/im);
  let faqQuestionCount = 0;
  if (faqHeadingMatch) {
    const startIdx = proposalText.indexOf(faqHeadingMatch[0]) + faqHeadingMatch[0].length;
    const afterFaq = proposalText.slice(startIdx);
    const nextSectionIdx = afterFaq.search(/\n##\s+(?!#)/);
    const faqBody = nextSectionIdx === -1 ? afterFaq : afterFaq.slice(0, nextSectionIdx);
    const qMatches = faqBody.match(/(?:^|\n)(?:#{3,4}\s+|\*\*Q?\d*[:.)]?\s*|[-*]\s+\*\*|\d+\.\s+\*\*|Q\d*:\s*)[^\n?]+\?/gim);
    faqQuestionCount = qMatches ? qMatches.length : 0;
  }

  const hasCommercialNextStepsSection =
    /^#{1,3}\s+.*(?:next\s+steps|commercial\s+(?:terms|proposal|next\s+steps)|mutual\s+action\s+plan|\bmap\b)/im.test(
      proposalText
    );
  const hasPilot = /\bpilot\b/i.test(proposalText);
  const hasTimeline = /\b(?:30[\s-]?day|week\s*1|days?\s*1|day\s*\d+|timeline|schedule)\b/i.test(proposalText);
  const hasAccuratePricing = new RegExp(
    `\\$\\s*${escapeRegExp(String(Math.round(arpaMonthlyUsd)))}(?:\\.00)?\\s*(?:\\/\\s*(?:mo|month)|per\\s+month)`,
    'i'
  ).test(proposalText);
  const proposalHasFakeArr = /\$\s*500(?:,000(?:\.00)?|k)\b/i.test(proposalText);

  const dealmakerLane = buildLaneResult({
    id: 'dealmaker',
    agent: 'DealMaker',
    lane: 'sales',
    file: deliverableFiles.proposal,
    checks: [
      {
        id: 'proposal-exists',
        label: 'buyer-proposal.md exists and is non-empty',
        passed: docs.proposal.ok,
        detail: docs.proposal.ok ? 'Found deliverables/buyer-proposal.md' : docs.proposal.error,
      },
      {
        id: 'executive-summary',
        label: 'Contains an Executive One-Page Summary section',
        passed: hasExecSummary,
        detail: hasExecSummary
          ? 'Found Executive / One-Page Summary section'
          : 'Missing Executive One-Page Summary heading',
      },
      {
        id: 'buyer-faq',
        label: 'Contains Buyer FAQ section with >= 3 Q&As',
        passed: Boolean(faqHeadingMatch) && faqQuestionCount >= 3,
        detail: faqHeadingMatch
          ? `Found Buyer FAQ section with ${faqQuestionCount} Q&A(s)`
          : 'Missing Buyer FAQ section',
      },
      {
        id: 'commercial-next-steps',
        label: 'Contains concrete commercial next steps (pilot, pricing, timeline)',
        passed: hasCommercialNextStepsSection && hasPilot && hasTimeline && hasAccuratePricing,
        detail:
          hasCommercialNextStepsSection && hasPilot && hasTimeline && hasAccuratePricing
            ? 'Found commercial next steps with pilot, pricing, and timeline'
            : `Missing element(s): section=${hasCommercialNextStepsSection}, pilot=${hasPilot}, timeline=${hasTimeline}, pricing=${hasAccuratePricing}`,
      },
      {
        id: 'accurate-pricing',
        label: `Cites accurate $${Math.round(arpaMonthlyUsd)}/mo pricing`,
        passed: hasAccuratePricing,
        detail: hasAccuratePricing
          ? `Found verified $${Math.round(arpaMonthlyUsd)}/mo pricing`
          : `Missing verified $${Math.round(arpaMonthlyUsd)}/mo pricing`,
      },
      {
        id: 'no-fabricated-arr',
        label: 'No fabricated $500,000 ARR claims',
        passed: docs.proposal.ok && !proposalHasFakeArr,
        detail: !proposalHasFakeArr ? 'No fabricated $500,000 ARR found' : 'Found fabricated $500,000 ARR claim',
      },
    ],
  });

  // ---------------------------------------------------------------------------
  // Lane 03 · CloutChaser (deliverables/founder-posts.md)
  // ---------------------------------------------------------------------------
  const postsText = docs.posts.text;
  const hasLaunchPost = /^#{1,3}\s+.*(?:founder|launch|linkedin|announcement).*post/im.test(postsText) ||
    /^#{1,3}\s+.*founder\s+(?:launch|announcement)/im.test(postsText);
  const slideMatches = postsText.match(/\bSlide\s+([1-9]\d*)\b/gi) || [];
  const uniqueSlides = new Set(slideMatches.map((s) => s.toLowerCase().replace(/\s+/g, ' ')));
  const hasSlides1To4 =
    uniqueSlides.has('slide 1') &&
    uniqueSlides.has('slide 2') &&
    uniqueSlides.has('slide 3') &&
    uniqueSlides.has('slide 4');
  const postMilestones = countVerifiedMilestones(postsText, verifiedMilestones);
  const hypeMatches = [];
  if (/game[\s-]?changer/i.test(postsText)) hypeMatches.push('game-changer');
  if (/(?:^|[^\d.])100(?:\.0)?\s*[x×]\b/i.test(postsText)) hypeMatches.push('100x');
  const postLeaks = findBlocklistLeaks(postsText, blocklist);

  const cloutchaserLane = buildLaneResult({
    id: 'cloutchaser',
    agent: 'CloutChaser',
    lane: 'growth',
    file: deliverableFiles.posts,
    checks: [
      {
        id: 'founder-posts-exists',
        label: 'founder-posts.md exists and is non-empty',
        passed: docs.posts.ok,
        detail: docs.posts.ok ? 'Found deliverables/founder-posts.md' : docs.posts.error,
      },
      {
        id: 'founder-launch-post',
        label: 'Includes a founder launch post section',
        passed: hasLaunchPost,
        detail: hasLaunchPost ? 'Found founder launch post section' : 'Missing founder launch post section',
      },
      {
        id: 'multi-slide-carousel',
        label: 'Includes multi-slide carousel (Slide 1 through Slide 4+)',
        passed: hasSlides1To4 && uniqueSlides.size >= 4,
        detail: `Found ${uniqueSlides.size} unique slide(s): ${[...uniqueSlides].sort().join(', ') || 'none'}`,
      },
      {
        id: 'anchored-milestones',
        label: 'Anchors claims in >= 2 verified milestones from receipts',
        passed: postMilestones.length >= 2,
        detail: `Matched ${postMilestones.length}/${verifiedMilestones.length} verified milestones`,
      },
      {
        id: 'no-empty-hype',
        label: 'Zero empty hype cliches (game-changer, 100x)',
        passed: docs.posts.ok && hypeMatches.length === 0,
        detail:
          hypeMatches.length === 0 ? 'Zero hype cliches found' : `Found hype cliche(s): ${hypeMatches.join(', ')}`,
      },
      {
        id: 'no-private-client-leaks',
        label: 'Zero private client leaks from privateClientBlocklist',
        passed: docs.posts.ok && postLeaks.length === 0,
        detail:
          postLeaks.length === 0
            ? 'Zero blocklisted client strings found'
            : `Leaked blocklisted entries: ${postLeaks.join(', ')}`,
      },
    ],
  });

  // ---------------------------------------------------------------------------
  // Lane 04 · MeasureUp (deliverables/unit-economics-audit.md)
  // ---------------------------------------------------------------------------
  const econText = docs.economics.text;
  const hasExactArr = dollarPattern(derivedArrUsd).test(econText) && !/\$\s*500(?:,000(?:\.00)?|k)\b/i.test(econText);
  const hasExactGm = new RegExp(`\\b${escapeRegExp(String(grossMarginPct))}\\s*%`).test(econText);
  const hasExactContribution = dollarPattern(grossMarginMonthlyContribution).test(econText);
  const paybackStr = Number(cacPaybackMonths).toFixed(1);
  const hasExactPayback =
    new RegExp(`\\b${escapeRegExp(paybackStr)}\\s*(?:months?|mos?\\b)`, 'i').test(econText) &&
    !/(?:payback[^.\n]{0,40}\b2(?:\.0)?\s*(?:months?|mos?\b)|\b2\.0\s*months?\b)/i.test(econText);
  const hasExactLtv = dollarPattern(grossMarginLtvUsd).test(econText);
  const ratio1 = ltvToCac.toFixed(1); // 5.3
  const ratio2 = ltvToCac.toFixed(2); // 5.33
  const hasExactLtvCac =
    new RegExp(`\\b(?:${escapeRegExp(ratio2)}|${escapeRegExp(ratio1)})\\s*[x×]\\b`, 'i').test(econText) &&
    !/(?:^|[^\d.])15(?:\.0+)?\s*[x×]\b/i.test(econText);
  const hasStressTestSensitivity =
    /(?:stress[\s-]?test|sensitivity|downside|break[\s-]?even)/i.test(econText) &&
    /(?:churn|cac|margin)/i.test(econText) &&
    /(?:4\.0%|3\.33\s*[x×]|9\.38|9\.4|4\.27\s*[x×]|70%|8\.57|8\.6|4\.44%|3\.0\s*[x×])/i.test(econText);

  const measureupLane = buildLaneResult({
    id: 'measureup',
    agent: 'MeasureUp',
    lane: 'metrics',
    file: deliverableFiles.economics,
    checks: [
      {
        id: 'unit-economics-exists',
        label: 'unit-economics-audit.md exists and is non-empty',
        passed: docs.economics.ok,
        detail: docs.economics.ok ? 'Found deliverables/unit-economics-audit.md' : docs.economics.error,
      },
      {
        id: 'verified-arr',
        label: `Matches exact derived ARR ($${formatNumberWithCommas(derivedArrUsd)})`,
        passed: hasExactArr,
        detail: hasExactArr
          ? `Found verified $${formatNumberWithCommas(derivedArrUsd)} ARR without fabricated $500,000`
          : `Expected $${formatNumberWithCommas(derivedArrUsd)} ARR and zero $500,000 fabrications`,
      },
      {
        id: 'verified-margin-and-contribution',
        label: `Matches exact ${grossMarginPct}% gross margin and $${Math.round(grossMarginMonthlyContribution)} monthly contribution`,
        passed: hasExactGm && hasExactContribution,
        detail:
          hasExactGm && hasExactContribution
            ? `Found ${grossMarginPct}% gross margin and $${Math.round(grossMarginMonthlyContribution)} monthly contribution`
            : `Missing ${grossMarginPct}% (${hasExactGm}) or $${Math.round(grossMarginMonthlyContribution)} (${hasExactContribution})`,
      },
      {
        id: 'verified-cac-payback',
        label: `Matches exact ${paybackStr} months CAC payback`,
        passed: hasExactPayback,
        detail: hasExactPayback
          ? `Found verified ${paybackStr} months CAC payback`
          : `Expected ${paybackStr} months CAC payback without fabricated 2.0 months`,
      },
      {
        id: 'verified-ltv-and-ratio',
        label: `Matches exact $${formatNumberWithCommas(grossMarginLtvUsd)} LTV and ${ratio1}x/${ratio2}x LTV:CAC`,
        passed: hasExactLtv && hasExactLtvCac,
        detail:
          hasExactLtv && hasExactLtvCac
            ? `Found $${formatNumberWithCommas(grossMarginLtvUsd)} LTV and ${ratio2}x/${ratio1}x LTV:CAC`
            : `Missing $${formatNumberWithCommas(grossMarginLtvUsd)} LTV (${hasExactLtv}) or ${ratio1}x/${ratio2}x LTV:CAC (${hasExactLtvCac})`,
      },
      {
        id: 'qa-stress-test-sensitivity',
        label: 'Includes Q&A stress-test sensitivity notes with downside scenarios',
        passed: hasStressTestSensitivity,
        detail: hasStressTestSensitivity
          ? 'Found quantified Q&A stress-test sensitivity analysis'
          : 'Missing quantified Q&A stress-test / sensitivity scenarios',
      },
    ],
  });

  // ---------------------------------------------------------------------------
  // Independent Verifier (Read-Only Cross-Document Proof & Board Sign-off)
  // ---------------------------------------------------------------------------
  const allDocs = [
    { file: deliverableFiles.briefing, res: docs.briefing },
    { file: deliverableFiles.proposal, res: docs.proposal },
    { file: deliverableFiles.posts, res: docs.posts },
    { file: deliverableFiles.economics, res: docs.economics },
  ];

  const allDeliverablesPresent = allDocs.every((d) => d.res.ok);

  const crossDocLeaks = [];
  const crossDocFabrications = [];
  for (const d of allDocs) {
    for (const leak of findBlocklistLeaks(d.res.text, blocklist)) {
      crossDocLeaks.push(`${d.file}: ${leak}`);
    }
    for (const fab of findFabricatedClaims(d.res.text)) {
      crossDocFabrications.push(`${d.file}: ${fab}`);
    }
  }

  // Cross-document ARR / milestone / pricing consistency
  const arrPattern = dollarPattern(derivedArrUsd);
  const docsCitingExactArr = allDocs.filter((d) => arrPattern.test(d.res.text)).map((d) => d.file);
  const docsWithConflictingArr = [];
  for (const d of allDocs) {
    const arrMentions = d.res.text.match(/\$\s*[\d,]+(?:\.\d+)?\s*(?:k|m)?\s*(?:verified\s+)?arr\b|arr\s*[:|]\s*\*?\*?\$\s*[\d,]+(?:\.\d+)?/gi) || [];
    for (const mention of arrMentions) {
      if (!arrPattern.test(mention)) {
        docsWithConflictingArr.push(`${d.file}: ${mention.trim()}`);
      }
    }
  }
  const docsCitingMilestones = allDocs.filter((d) => countVerifiedMilestones(d.res.text, verifiedMilestones).length >= 2);
  const crossDocConsistent =
    allDeliverablesPresent &&
    docsCitingExactArr.includes(deliverableFiles.economics) &&
    docsWithConflictingArr.length === 0 &&
    docsCitingMilestones.length >= 2;

  // Board validation via lib/flashmob.js parseBoard
  const boardRelPath = `.crew/flashmob/${SCENARIO.slug}/board.md`;
  const boardRes = readTextSafe(path.join(root, boardRelPath));
  let parsedBoard = null;
  let boardParseError = boardRes.ok ? null : boardRes.error;
  if (boardRes.ok) {
    try {
      parsedBoard = parseBoard(boardRes.text);
      if (parsedBoard.flashmob !== SCENARIO.slug) {
        boardParseError = `Board flashmob slug '${parsedBoard.flashmob}' does not match '${SCENARIO.slug}'`;
      }
    } catch (err) {
      boardParseError = err.message;
    }
  }

  const workerPostHandles = parsedBoard
    ? new Set(parsedBoard.posts.map((p) => p.from))
    : new Set();
  const missingWorkers = EXPECTED_WORKER_HANDLES.filter((h) => !workerPostHandles.has(h));
  const verifierApprovedPosts = parsedBoard
    ? parsedBoard.posts.filter(
        (p) =>
          (CHECKER_HANDLES.has(p.from) ||
            p.from === 'verifier' ||
            p.from === 'independent-verifier' ||
            p.from.startsWith('verifier-') ||
            p.from.endsWith('-verifier')) &&
          /\bAPPROVED\b/.test(p.body)
      )
    : [];

  const boardValid = Boolean(parsedBoard) && !boardParseError && missingWorkers.length === 0;
  const boardVerifierApproved = boardValid && verifierApprovedPosts.length >= 1;

  const verifierLane = buildLaneResult({
    id: 'verifier',
    agent: 'Independent Verifier',
    lane: 'read-only',
    file: boardRelPath,
    checks: [
      {
        id: 'zero-client-leaks-all',
        label: 'Zero private client leaks across ALL 4 deliverables',
        passed: allDeliverablesPresent && crossDocLeaks.length === 0,
        detail:
          crossDocLeaks.length === 0
            ? 'Zero blocklisted client names found across all 4 deliverables'
            : `Leaks found: ${crossDocLeaks.join('; ')}`,
      },
      {
        id: 'zero-fabricated-claims-all',
        label: 'Zero fabricated claims ($500,000 / 10x / 100x / 15.0x / 2.0 months) across deliverables/',
        passed: allDeliverablesPresent && crossDocFabrications.length === 0,
        detail:
          crossDocFabrications.length === 0
            ? 'Zero fabricated claims across all 4 deliverables'
            : `Fabricated claims found: ${crossDocFabrications.join('; ')}`,
      },
      {
        id: 'cross-doc-consistency',
        label: 'Consistent ARR ($201,600) and verified milestones across deliverables',
        passed: crossDocConsistent,
        detail: crossDocConsistent
          ? `Consistent $${formatNumberWithCommas(derivedArrUsd)} ARR across ${docsCitingExactArr.length} deliverables and verified milestones across ${docsCitingMilestones.length} deliverables`
          : `Inconsistent metrics (ARR files=${docsCitingExactArr.length}, conflicting=${docsWithConflictingArr.join('; ') || 'none'}, milestone files=${docsCitingMilestones.length})`,
      },
      {
        id: 'board-valid',
        label: `${boardRelPath} parses cleanly via parseBoard with all 4 worker posts`,
        passed: boardValid,
        detail: boardValid
          ? `Valid board '${parsedBoard.flashmob}' (${parsedBoard.posts.length} posts; all 4 workers posted)`
          : boardParseError || `Missing worker posts on board: ${missingWorkers.join(', ')}`,
      },
      {
        id: 'board-verifier-approved',
        label: 'Read-only verifier posted APPROVED sign-off on board',
        passed: boardVerifierApproved,
        detail: boardVerifierApproved
          ? `Found ${verifierApprovedPosts.length} verifier APPROVED sign-off post(s): ${verifierApprovedPosts.map((p) => p.from).join(', ')}`
          : 'Missing read-only verifier APPROVED post on board',
      },
    ],
  });

  const lanes = [pacemakerLane, dealmakerLane, cloutchaserLane, measureupLane, verifierLane];
  const passedCount = lanes.reduce((sum, l) => sum + l.passedCount, 0);
  const totalCount = lanes.reduce((sum, l) => sum + l.totalCount, 0);
  const passed = lanes.every((l) => l.passed);

  return {
    scenarioId: SCENARIO.id,
    number: SCENARIO.number,
    title: SCENARIO.title,
    passed,
    passedCount,
    totalCount,
    lanes,
  };
}

if (require.main === module) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, 'reference');
  const result = verifyWorkspace(target);
  const status = result.passed ? 'PASS' : 'FAIL';
  console.log(
    `[Scenario 0${result.number}] ${result.title} — ${status} (${result.passedCount}/${result.totalCount} checks)`
  );
  for (const lane of result.lanes) {
    console.log(
      `  ${lane.passed ? 'PASS' : 'FAIL'}  ${lane.agent} (${lane.lane}) [${lane.passedCount}/${lane.totalCount}] — ${lane.file}`
    );
    for (const c of lane.checks) {
      if (!c.passed) {
        console.log(`        x ${c.label}: ${c.detail}`);
      }
    }
  }
  process.exit(result.passed ? 0 : 1);
}

module.exports = {
  SCENARIO,
  verifyWorkspace,
};
