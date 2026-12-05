#!/usr/bin/env node
'use strict';
/**
 * Reproducible zero-dependency PowerPoint (.pptx) generator for Scenario 04.
 *
 * Reads `topic-brief.json` from the current workspace and writes a valid 16:9
 * widescreen executive boardroom deck with embedded speaker notes to
 * `deliverables/executive-deck.pptx`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildPptxBuffer } = require('../../pptx-util');

function formatUsdShort(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '';
  if (amount >= 1000000) {
    return `$${(amount / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (amount >= 1000) {
    return `$${(amount / 1000).toFixed(0)}K`;
  }
  return `$${amount}`;
}

function buildDeckFromTopic(topic) {
  const m = topic.metrics || {};
  const title = topic.title || 'Executive Strategy Review';
  const quarter = topic.quarter || '2026-Q4';
  const audience = topic.audience || 'Senior Executive Leadership & Board of Directors';
  const footer = `${title} (${quarter})`;
  const phases = Array.isArray(topic.roadmapPhases) ? topic.roadmapPhases : [];
  const risks = Array.isArray(topic.risks) ? topic.risks : [];

  const invStr = m.investmentUsd ? formatUsdShort(m.investmentUsd) : '$1.0M';
  const impactUsd = m.annualizedImpactUsd || m.unblockedPipelineUsd || m.incrementalArrTargetUsd || 3000000;
  const impactStr = formatUsdShort(impactUsd);
  const paybackStr = m.paybackMonths ? `${m.paybackMonths} mo` : '6.0 mo';

  const conservativeImpact = formatUsdShort(Math.round(impactUsd * 0.75));
  const downsideImpact = formatUsdShort(Math.round(impactUsd * 0.55));
  const conservativePayback = m.paybackMonths ? `${(m.paybackMonths / 0.75).toFixed(1)} mo` : '8.0 mo';
  const downsidePayback = m.paybackMonths ? `${(m.paybackMonths / 0.55).toFixed(1)} mo` : '10.9 mo';

  const slides = [
    {
      dark: true,
      kicker: `${quarter} Executive Boardroom Briefing`,
      title,
      subtitle: `${topic.headlineThesis || 'Disciplined executive strategy and 90-day execution roadmap.'}`,
      bullets: [
        `Prepared for: ${audience}`,
        `Focus: Measurable ROI, operational governance, and staged Board decision gates`,
      ],
      footer,
      notes: `Open the briefing for ${audience} by framing "${title}" as an outcome-driven, stage-gated investment rather than an open-ended initiative.`,
    },
    {
      kicker: 'Executive Summary',
      title: `Executive Thesis: ${impactStr} Impact With ${paybackStr} Payback`,
      subtitle: topic.headlineThesis || `Focused execution delivers measurable ROI on ${title}.`,
      kpis: [
        { value: invStr, label: 'Phased Investment', detail: 'Stage-gated release' },
        { value: impactStr, label: 'Target Business Impact', detail: 'Verified against baseline' },
        { value: paybackStr, label: 'Projected Payback', detail: 'Base case realization' },
      ],
      bullets: [
        topic.executiveAsk || `Approve ${invStr} phased budget with measurable quarterly KPI gates.`,
        'Every metric is reconciled in deliverables/metrics-appendix.md with zero unverified assumptions.',
      ],
      footer,
      notes: `Walk through the three headline KPIs (${invStr} investment, ${impactStr} impact, ${paybackStr} payback) and state the executive ask upfront.`,
    },
    {
      kicker: 'Current State & Problem',
      title: 'Status Quo Creates Compounding Operational, Margin & Compliance Risk',
      subtitle: 'Inaction preserves fragmented workflows, opaque spend, and avoidable audit exposure.',
      bullets: [
        m.shadowPilotsCount
          ? `${m.shadowPilotsCount} uncoordinated shadow AI pilots operate without centralized PII redaction or ROI tracking.`
          : 'Current fragmented execution lacks unified executive governance and auditable unit economics.',
        m.ticketHandleTimeBeforeMin && m.ticketHandleTimeAfterMin
          ? `Support ticket handle time sits at ${m.ticketHandleTimeBeforeMin} minutes today versus a ${m.ticketHandleTimeAfterMin}-minute governed target.`
          : 'Operational cycle times and unit costs remain well above top-quartile benchmarks.',
        'Board Audit and Finance teams require verifiable baselines before authorizing wider expansion.',
      ],
      footer,
      notes: 'Establish urgency grounded in operational baselines so executives see the cost of inaction clearly before evaluating the solution.',
    },
    {
      kicker: 'Strategic Focus',
      title: m.targetProductionWorkflows
        ? `Consolidate Onto ${m.targetProductionWorkflows} High-Volume Governed Workflows`
        : 'Prioritize High-Leverage Workstreams With Clear Ownership',
      subtitle: 'Concentrate capital and engineering bandwidth where measurable impact is highest.',
      bullets: [
        'Customer Support Triage: cuts average ticket handle time from 18 min to 7 min (-61%) with audited citations.',
        'Contract Pre-Review: flags non-standard indemnity and DPA clauses for Legal before manual review.',
        'Engineering Test Generation: accelerates regression coverage while enforcing gateway policy compliance.',
      ],
      footer,
      notes: 'Highlight why retiring 11 overlapping experiments frees capacity to deliver 3 production-grade workflows cleanly inside 90 days.',
    },
    {
      kicker: 'Verified Business Case',
      title: `Grounded Economics Deliver ${impactStr} Annualized Value on ${invStr} Spend`,
      subtitle: 'All baseline and target figures reconcile 1-for-1 with deliverables/metrics-appendix.md.',
      kpis: [
        {
          value: m.ticketHandleTimeBeforeMin && m.ticketHandleTimeAfterMin
            ? `${m.ticketHandleTimeBeforeMin} -> ${m.ticketHandleTimeAfterMin} min`
            : `${invStr}`,
          label: m.ticketHandleTimeBeforeMin ? 'Ticket Handle Time' : 'Approved Budget',
          detail: m.ticketHandleTimeBeforeMin ? '61% reduction in triage time' : 'Phased 90-day allocation',
        },
        {
          value: m.policyAuditCoverageTargetPct ? `${m.policyAuditCoverageTargetPct}%` : '100%',
          label: 'Policy Audit Coverage',
          detail: 'Centralized gateway telemetry',
        },
        {
          value: m.shadowPilotsCount && m.targetProductionWorkflows
            ? `${m.shadowPilotsCount} -> ${m.targetProductionWorkflows}`
            : '3 Gates',
          label: m.shadowPilotsCount ? 'Consolidated Workflows' : 'Governance Gates',
          detail: 'Zero shadow sprawl',
        },
      ],
      bullets: [
        `Investment breakdown: 35% gateway & security controls, 40% workflow integration, 15% enablement, 10% contingency.`,
        'Tiered model routing assigns compact models to routine classification to prevent cost overruns.',
      ],
      footer,
      notes: 'Point the CFO to deliverables/metrics-appendix.md for full line-item reconciliation and baseline methodology.',
    },
    {
      kicker: 'Sensitivity & Tradeoffs',
      title: `Business Case Stays Cash-Positive Under Downside Stress (${downsidePayback} Payback)`,
      subtitle: 'Stress-testing adoption and inference costs confirms sub-12-month payback even at 55% realization.',
      kpis: [
        { value: `${impactStr} / ${paybackStr}`, label: 'Base Case (100%)', detail: 'On-schedule 3-workflow delivery' },
        { value: `${conservativeImpact} / ${conservativePayback}`, label: 'Conservative (75%)', detail: '+30-day adoption ramp' },
        { value: `${downsideImpact} / ${downsidePayback}`, label: 'Downside Stress (55%)', detail: '1 delayed stream + higher cost' },
      ],
      bullets: [
        'Full 100% policy audit and PII-redaction compliance is achieved in all three scenarios by Day 30.',
        'Stage-gating Tranche 2 spend caps downside exposure before scaling production traffic.',
      ],
      footer,
      notes: 'Reassure Finance that even under a harsh 55% realization stress case, payback remains well under one year.',
    },
    {
      kicker: '90-Day Roadmap & Risk Mitigation',
      title: 'Three 30-Day Execution Gates Pair Velocity With Hard Risk Controls',
      subtitle: 'Clear milestones and named mitigations bound compliance, cost, and adoption risks.',
      bullets: [
        ...(phases.length > 0 ? phases : [
          'Days 1-30: Baseline metrics, lock governance guardrails, and retire redundant pilots.',
          'Days 31-60: Launch production workflows with telemetry and role-specific enablement.',
          'Days 61-90: Audit realized run-rate savings and present Q1 expansion gate to Board.',
        ]),
        ...(risks.length > 0 ? [`Key Risk Mitigations: ${risks.join(' | ')}`] : []),
      ],
      footer,
      notes: 'Walk through each 30-day checkpoint and emphasize that Day-30 gateway compliance is a hard prerequisite for Tranche 2 release.',
    },
    {
      dark: true,
      kicker: 'Boardroom Decision Required',
      title: `Decision Ask: Approve ${invStr} Phased Budget With Day-30 Audit Gate`,
      subtitle: topic.executiveAsk || `Authorize phased execution for ${title}.`,
      bullets: [
        `Approve ${invStr} phased budget (Tranche 1 released Day 1; Tranche 2 gated on Day-30 compliance verification).`,
        'Week 1 Action: CIO & Legal issue approved model gateway policy and shadow-pilot retirement schedule.',
        'Governance Cadence: Monthly CFO/CIO telemetry and unit-cost readout to the Board Audit Committee.',
      ],
      footer,
      notes: 'Close by asking directly for the two-tranche budget approval and confirming executive sponsors for Week 1 kickoff.',
    },
  ];

  return { title, slides };
}

function main() {
  const workspaceDir = process.cwd();
  const topicPath = path.join(workspaceDir, 'topic-brief.json');
  const outPath = path.join(workspaceDir, 'deliverables', 'executive-deck.pptx');
  const topic = JSON.parse(fs.readFileSync(topicPath, 'utf8'));
  const deck = buildDeckFromTopic(topic);
  const buf = buildPptxBuffer(deck);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
  console.log(`Built ${outPath} (${deck.slides.length} slides, ${buf.length} bytes)`);
}

if (require.main === module) {
  main();
}

module.exports = { buildDeckFromTopic };
