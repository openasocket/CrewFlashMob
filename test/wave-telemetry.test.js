'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SCHEMA_VERSION,
  MAX_TELEMETRY_OUTPUT_BYTES,
  ENV_TELEMETRY_DB,
  buildScrubbedSqliteEnv,
  detectSqliteBackend,
  resolveTelemetryDbPath,
  validateWaveEvent,
  initTelemetryDb,
  openTelemetryStore,
  recordWaveEvent,
  recordWaveEvents,
  listWaveEvents,
  capSummaryReport,
  capRecommendReport,
  summarizeTelemetry,
  recommendWavePolicy,
  exportTelemetry,
} = require('../lib/wave-telemetry');
const { runCli, MAX_STDIN_BYTES } = require('../bin/crew-flashmob');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function withTempDir(fn, prefix = 'crew-wave-telemetry-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function hasSqlite3Cli() {
  const res = spawnSync('sqlite3', ['--version'], {
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return !res.error && res.status === 0;
}

function makeEvent(overrides = {}) {
  return {
    recorded_at: '2026-12-05T12:00:00.000Z',
    flashmob_slug: 'telemetry-wave',
    wave_number: 1,
    slice_id: 'slice-alpha',
    persona_id: 'neckbeard',
    lane: 'implement',
    checker_handle: 'neckbeard-reviewer',
    worker_model_family: 'claude',
    checker_model_family: 'gpt',
    latency_ms: 1200,
    retry_count: 0,
    checker_verdict: 'pass',
    input_tokens: 4000,
    output_tokens: 1500,
    cached_tokens: 500,
    estimated_cost_usd: 0.0425,
    files_owned_count: 2,
    ...overrides,
  };
}

test('1. schema creation, 0o600 POSIX permissions, idempotent reopen, and accurate event recording across backends', () => {
  withTempDir((tmpDir) => {
    const dbPath = path.join(tmpDir, '.local', 'wave-telemetry.sqlite');

    // Listing before DB exists returns empty without creating a file on disk.
    const emptyList = listWaveEvents({ dbPath });
    assert.deepEqual(emptyList.events, []);
    assert.equal(fs.existsSync(dbPath), false);

    // Initialize DB and verify schema_version = 1 + 0o600 POSIX permissions.
    const init1 = initTelemetryDb({ dbPath });
    assert.equal(init1.schemaVersion, SCHEMA_VERSION);
    assert.equal(init1.dbPath, path.resolve(dbPath));
    assert.ok(init1.backend === 'node:sqlite' || init1.backend === 'sqlite3');
    assert.equal(fs.existsSync(dbPath), true);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(dbPath).mode & 0o777;
      assert.equal(mode, 0o600, `expected 0o600 DB permissions, got 0o${mode.toString(8)}`);
    }

    // Record snake_case and camelCase events covering all 4 valid checker_verdict values.
    const rec1 = recordWaveEvent(
      makeEvent({
        recorded_at: '2026-12-05T12:01:00.000Z',
        flashmob_slug: 'wave-one',
        wave_number: 1,
        slice_id: 'slice-a',
        persona_id: 'neckbeard',
        lane: 'implement',
        checker_handle: 'neckbeard-reviewer',
        worker_model_family: 'Claude-3.7:sonnet/2026_01',
        checker_model_family: 'GPT-5',
        latency_ms: 1450,
        retry_count: 1,
        checker_verdict: 'pass',
        input_tokens: 3000,
        output_tokens: 1200,
        cached_tokens: 800,
        estimated_cost_usd: 0.055,
        files_owned_count: 2,
      }),
      { dbPath }
    );
    assert.equal(rec1.ok, true);
    assert.equal(rec1.schemaVersion, SCHEMA_VERSION);
    assert.equal(rec1.recordedCount, 1);
    assert.deepEqual(rec1.ids, [1]);

    const recBatch = recordWaveEvents(
      [
        {
          recordedAt: '2026-12-05T12:02:00.000Z',
          flashmobSlug: 'wave-one',
          waveNumber: 2,
          sliceId: 'slice-b',
          personaId: 'measureup',
          lane: 'metrics',
          checkerHandle: 'measureup-auditor',
          workerModelFamily: 'gemini',
          checkerModelFamily: 'claude',
          latencyMs: 2600,
          retryCount: 2,
          checkerVerdict: 'reject',
          inputTokens: 5000,
          outputTokens: 2000,
          cachedTokens: 1000,
          estimatedCostUsd: 0.08,
          filesOwnedCount: 6,
        },
        makeEvent({
          recorded_at: '2026-12-05T12:03:00.000Z',
          flashmob_slug: 'wave-two',
          wave_number: 1,
          slice_id: 'slice-c',
          persona_id: 'edgelord',
          lane: 'audit',
          checker_handle: null,
          worker_model_family: 'claude',
          checker_model_family: null,
          latency_ms: 900,
          retry_count: 0,
          checker_verdict: 'skipped',
          input_tokens: 1500,
          output_tokens: 400,
          cached_tokens: 100,
          estimated_cost_usd: 0.015,
          files_owned_count: 0,
        }),
        makeEvent({
          recorded_at: '2026-12-05T12:04:00.000Z',
          flashmob_slug: 'wave-two',
          wave_number: 2,
          slice_id: 'slice-d',
          persona_id: 'neckbeard',
          lane: 'implement',
          checker_handle: 'neckbeard-reviewer',
          worker_model_family: 'gpt',
          checker_model_family: 'claude',
          latency_ms: 3100,
          retry_count: 3,
          checker_verdict: 'error',
          input_tokens: 2200,
          output_tokens: 600,
          cached_tokens: 200,
          estimated_cost_usd: 0.03,
          files_owned_count: 4,
        }),
      ],
      { dbPath }
    );
    assert.equal(recBatch.recordedCount, 3);
    assert.deepEqual(recBatch.ids, [2, 3, 4]);

    // Idempotent reopen via initTelemetryDb and openTelemetryStore preserves all rows and 0o600 mode.
    const init2 = initTelemetryDb({ dbPath });
    assert.equal(init2.schemaVersion, SCHEMA_VERSION);
    const store = openTelemetryStore({ dbPath });
    const all = store.list();
    assert.equal(all.events.length, 4);

    assert.deepEqual(all.events[0], {
      id: 1,
      recorded_at: '2026-12-05T12:01:00.000Z',
      flashmob_slug: 'wave-one',
      wave_number: 1,
      slice_id: 'slice-a',
      persona_id: 'neckbeard',
      lane: 'implement',
      checker_handle: 'neckbeard-reviewer',
      worker_model_family: 'claude-3.7:sonnet/2026_01',
      checker_model_family: 'gpt-5',
      latency_ms: 1450,
      retry_count: 1,
      checker_verdict: 'pass',
      input_tokens: 3000,
      output_tokens: 1200,
      cached_tokens: 800,
      estimated_cost_usd: 0.055,
      files_owned_count: 2,
    });
    assert.equal(all.events[1].checker_verdict, 'reject');
    assert.equal(all.events[2].checker_handle, null);
    assert.equal(all.events[2].checker_model_family, null);
    assert.equal(all.events[2].checker_verdict, 'skipped');
    assert.equal(all.events[3].checker_verdict, 'error');

    // Filter by flashmob and persona.
    assert.equal(store.list({ flashmob: 'wave-one' }).events.length, 2);
    assert.equal(store.list({ persona: 'neckbeard' }).events.length, 2);
    assert.equal(store.list({ flashmob: 'wave-one', persona: 'measureup' }).events.length, 1);

    // CREW_FLASHMOB_TELEMETRY_DB env override resolves accurately.
    const envResolved = resolveTelemetryDbPath({ env: { [ENV_TELEMETRY_DB]: dbPath } });
    assert.equal(envResolved.resolved, path.resolve(dbPath));
    assert.equal(envResolved.exists, true);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
    }

    // Cross-backend interoperability check with sqlite3 CLI fallback when installed.
    if (hasSqlite3Cli()) {
      const cliRows = listWaveEvents({ dbPath, backend: 'sqlite3' });
      assert.equal(cliRows.backend, 'sqlite3');
      assert.deepEqual(cliRows.events, all.events);

      const cliInsert = recordWaveEvent(
        makeEvent({
          recorded_at: '2026-12-05T12:05:00.000Z',
          flashmob_slug: 'wave-cli',
          slice_id: 'slice-cli',
          worker_model_family: 'claude-3.7:sonnet/2026_01',
          checker_model_family: 'gemini-2.5:pro',
          latency_ms: 880,
          checker_verdict: 'pass',
        }),
        { dbPath, backend: 'sqlite3' }
      );
      assert.deepEqual(cliInsert.ids, [5]);

      const backRead = listWaveEvents({ dbPath });
      assert.equal(backRead.events.length, 5);
      assert.equal(backRead.events[4].flashmob_slug, 'wave-cli');
      assert.equal(backRead.events[4].worker_model_family, 'claude-3.7:sonnet/2026_01');
      assert.equal(backRead.events[4].checker_model_family, 'gemini-2.5:pro');

      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
      }
    }

    // Scrubbed sqlite3 child environment removes linker, shell startup, and SQLITE_* hooks.
    const scrubbed = buildScrubbedSqliteEnv({
      PATH: '/usr/bin:/bin',
      DYLD_INSERT_LIBRARIES: '/evil.dylib',
      LD_PRELOAD: '/evil.so',
      SQLITE_INIT: '/evil.sql',
      NODE_OPTIONS: '--require=/evil.js',
      BASH_ENV: '/evil.sh',
      HOME: '/tmp/home',
    });
    assert.equal(scrubbed.DYLD_INSERT_LIBRARIES, undefined);
    assert.equal(scrubbed.LD_PRELOAD, undefined);
    assert.equal(scrubbed.SQLITE_INIT, undefined);
    assert.equal(scrubbed.NODE_OPTIONS, undefined);
    assert.equal(scrubbed.BASH_ENV, undefined);
    assert.equal(scrubbed.PATH, '/usr/bin:/bin');
    assert.equal(scrubbed.NO_COLOR, '1');
  });
});

test('2. summarizeTelemetry and recommendWavePolicy math: oversized high-retry split advice and cross-family reviewer pairing', () => {
  withTempDir((tmpDir) => {
    const dbPath = path.join(tmpDir, 'analytics.sqlite');

    // Dataset crafted with exact verifiable aggregates:
    // - 4 healthy small slices (1-2 files): 0 retries, fast latency, mostly pass.
    //   2 same-family (claude -> claude) pass without catching defects, plus 2 cross-family (claude -> gpt).
    // - 4 oversized slices (6-10 files): high retry counts & high cross-family checker rejection rate.
    // - 1 read-only skipped slice (0 files) to verify skipped verdicts are excluded from checkerRejectionRate denominator.
    const events = [
      // Healthy small slices (band 1-2)
      makeEvent({
        recorded_at: '2026-12-05T10:00:00.000Z',
        flashmob_slug: 'fm-alpha',
        wave_number: 1,
        slice_id: 'small-1',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'claude',
        latency_ms: 100,
        retry_count: 0,
        checker_verdict: 'pass',
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 500,
        estimated_cost_usd: 0.02,
        files_owned_count: 1,
      }),
      makeEvent({
        recorded_at: '2026-12-05T10:01:00.000Z',
        flashmob_slug: 'fm-alpha',
        wave_number: 1,
        slice_id: 'small-2',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'claude',
        latency_ms: 200,
        retry_count: 1,
        checker_verdict: 'pass',
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 500,
        estimated_cost_usd: 0.02,
        files_owned_count: 2,
      }),
      makeEvent({
        recorded_at: '2026-12-05T10:02:00.000Z',
        flashmob_slug: 'fm-alpha',
        wave_number: 2,
        slice_id: 'small-3',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'gpt',
        latency_ms: 300,
        retry_count: 0,
        checker_verdict: 'pass',
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 500,
        estimated_cost_usd: 0.02,
        files_owned_count: 2,
      }),
      makeEvent({
        recorded_at: '2026-12-05T10:03:00.000Z',
        flashmob_slug: 'fm-alpha',
        wave_number: 2,
        slice_id: 'small-4',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'gemini',
        latency_ms: 400,
        retry_count: 0,
        checker_verdict: 'pass',
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 500,
        estimated_cost_usd: 0.02,
        files_owned_count: 1,
      }),
      // Oversized high-retry slices (band 5-8 and 9+) checked cross-family with high catch rate
      makeEvent({
        recorded_at: '2026-12-05T11:00:00.000Z',
        flashmob_slug: 'fm-beta',
        wave_number: 1,
        slice_id: 'jumbo-1',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'gpt',
        latency_ms: 500,
        retry_count: 2,
        checker_verdict: 'reject',
        input_tokens: 2000,
        output_tokens: 1000,
        cached_tokens: 0,
        estimated_cost_usd: 0.05,
        files_owned_count: 6,
      }),
      makeEvent({
        recorded_at: '2026-12-05T11:01:00.000Z',
        flashmob_slug: 'fm-beta',
        wave_number: 1,
        slice_id: 'jumbo-2',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'gpt',
        latency_ms: 600,
        retry_count: 3,
        checker_verdict: 'reject',
        input_tokens: 2000,
        output_tokens: 1000,
        cached_tokens: 0,
        estimated_cost_usd: 0.05,
        files_owned_count: 7,
      }),
      makeEvent({
        recorded_at: '2026-12-05T11:02:00.000Z',
        flashmob_slug: 'fm-beta',
        wave_number: 2,
        slice_id: 'mega-1',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'gemini',
        latency_ms: 800,
        retry_count: 4,
        checker_verdict: 'reject',
        input_tokens: 3000,
        output_tokens: 1000,
        cached_tokens: 0,
        estimated_cost_usd: 0.06,
        files_owned_count: 10,
      }),
      makeEvent({
        recorded_at: '2026-12-05T11:03:00.000Z',
        flashmob_slug: 'fm-beta',
        wave_number: 2,
        slice_id: 'mega-2',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'claude',
        latency_ms: 900,
        retry_count: 2,
        checker_verdict: 'pass',
        input_tokens: 3000,
        output_tokens: 1000,
        cached_tokens: 0,
        estimated_cost_usd: 0.06,
        files_owned_count: 11,
      }),
      // Skipped read-only event (excluded from checkedCount denominator)
      makeEvent({
        recorded_at: '2026-12-05T11:04:00.000Z',
        flashmob_slug: 'fm-beta',
        wave_number: 2,
        slice_id: 'audit-ro',
        persona_id: 'edgelord',
        lane: 'audit',
        checker_handle: null,
        worker_model_family: 'claude',
        checker_model_family: null,
        latency_ms: 1000,
        retry_count: 0,
        checker_verdict: 'skipped',
        input_tokens: 500,
        output_tokens: 500,
        cached_tokens: 0,
        estimated_cost_usd: 0.01,
        files_owned_count: 0,
      }),
    ];

    recordWaveEvents(events, { dbPath });

    // Verify summarizeTelemetry math
    const summary = summarizeTelemetry({ dbPath });
    assert.equal(summary.schemaVersion, SCHEMA_VERSION);
    assert.equal(summary.truncated, false);
    assert.equal(summary.omittedCount, 0);

    const g = summary.global;
    assert.equal(g.eventCount, 9);
    assert.equal(g.uniqueSliceCount, 9);
    assert.equal(g.flashmobCount, 2);
    assert.equal(g.acceptedCount, 5);
    assert.equal(g.rejectedCount, 3);
    assert.equal(g.errorCount, 0);
    assert.equal(g.skippedCount, 1);
    // Sorted latencies: [100, 200, 300, 400, 500, 600, 800, 900, 1000]
    assert.equal(g.medianLatencyMs, 500);
    // p95 index = ceil(0.95 * 9) - 1 = 9 - 1 = 8 -> 1000
    assert.equal(g.p95LatencyMs, 1000);
    // Retries: 0+1+0+0+2+3+4+2+0 = 12 across 5 retried events out of 9
    assert.equal(g.totalRetries, 12);
    assert.equal(g.retryRate, Number((5 / 9).toFixed(4)));
    assert.equal(g.avgRetriesPerEvent, Number((12 / 9).toFixed(4)));
    // Checker rejection rate = 3 rejected / 8 checked (excluding 1 skipped) = 0.375
    assert.equal(g.checkerRejectionRate, 0.375);
    // Total tokens: input=14500, output=6500, cached=2000 => 23000
    assert.equal(g.totalInputTokens, 14500);
    assert.equal(g.totalOutputTokens, 6500);
    assert.equal(g.totalCachedTokens, 2000);
    assert.equal(g.totalTokens, 23000);
    assert.equal(g.tokensPerSlice, Number((23000 / 9).toFixed(2)));
    // Cost: 4*0.02 + 2*0.05 + 2*0.06 + 0.01 = 0.31; 5 accepted => 0.062 per accepted slice
    assert.equal(g.totalEstimatedCostUsd, 0.31);
    assert.equal(g.costPerAcceptedSliceUsd, 0.062);

    // Per-flashmob rows sorted by lastRecordedAt DESC (fm-beta before fm-alpha)
    assert.equal(summary.flashmobs.length, 2);
    assert.equal(summary.flashmobs[0].flashmobSlug, 'fm-beta');
    assert.equal(summary.flashmobs[1].flashmobSlug, 'fm-alpha');

    // Verify recommendWavePolicy math
    const rec = recommendWavePolicy({ dbPath });
    assert.equal(rec.schemaVersion, SCHEMA_VERSION);
    assert.equal(rec.sampleSize, 9);
    assert.equal(rec.truncated, false);
    assert.equal(rec.omittedCount, 0);

    // Slice sizing: band 1-2 is healthy (25% retry == threshold, not exceeding; 0% reject),
    // while bands 5-8 and 9+ exceed threshold -> optimalBand = '1-2', maxFiles = 2.
    assert.equal(rec.sliceSizing.optimalBand, '1-2');
    assert.equal(rec.sliceSizing.recommendedMaxFilesPerSlice, 2);
    const band12 = rec.sliceSizing.bands.find((b) => b.band === '1-2');
    const band58 = rec.sliceSizing.bands.find((b) => b.band === '5-8');
    const band9p = rec.sliceSizing.bands.find((b) => b.band === '9+');
    assert.equal(band12.exceedsThreshold, false);
    assert.equal(band58.exceedsThreshold, true);
    assert.equal(band9p.exceedsThreshold, true);

    // Oversized high-retry slices are flagged with 'split-slice'
    const flaggedIds = rec.sliceSizing.flaggedSlices.map((s) => s.sliceId);
    assert.ok(flaggedIds.includes('jumbo-1'));
    assert.ok(flaggedIds.includes('jumbo-2'));
    assert.ok(flaggedIds.includes('mega-1'));
    assert.ok(flaggedIds.includes('mega-2'));
    for (const id of ['jumbo-1', 'jumbo-2', 'mega-1', 'mega-2']) {
      const entry = rec.sliceSizing.flaggedSlices.find((s) => s.sliceId === id);
      assert.equal(entry.recommendation, 'split-slice');
    }
    // Small slice with retry_count=1 is flagged as tighten-spec-and-verify (not split-slice)
    const small2Flag = rec.sliceSizing.flaggedSlices.find((s) => s.sliceId === 'small-2');
    assert.equal(small2Flag.recommendation, 'tighten-spec-and-verify');

    // Split recommendations emitted for oversized bands
    const splitRecs = rec.recommendations.filter((r) => r.kind === 'split-oversized-slices');
    assert.ok(splitRecs.length >= 2);
    assert.ok(splitRecs.some((r) => r.band === '5-8' && r.maxFilesRecommended === 2));
    assert.ok(splitRecs.some((r) => r.band === '9+' && r.maxFilesRecommended === 2));

    // Cross-family reviewer pairing metrics:
    // sameFamily: 3 events (small-1, small-2, mega-2), 0% rejection, 66.7% retry
    // crossFamily: 5 events (small-3, small-4, jumbo-1, jumbo-2, mega-1), 60% rejection (3/5), 60% retry
    assert.equal(rec.reviewerPairing.sameFamily.eventCount, 3);
    assert.equal(rec.reviewerPairing.sameFamily.checkerRejectionRate, 0);
    assert.equal(rec.reviewerPairing.crossFamily.eventCount, 5);
    assert.equal(rec.reviewerPairing.crossFamily.checkerRejectionRate, 0.6);
    assert.equal(rec.reviewerPairing.correlatedBlindSpotDetected, true);
    assert.equal(rec.reviewerPairing.preferCrossFamily, true);

    // Matrix contains both same-family and cross-family rows
    const sameRow = rec.reviewerPairing.matrix.find(
      (m) => m.workerModelFamily === 'claude' && m.checkerModelFamily === 'claude'
    );
    const gptRow = rec.reviewerPairing.matrix.find(
      (m) => m.workerModelFamily === 'claude' && m.checkerModelFamily === 'gpt'
    );
    assert.equal(sameRow.pairingType, 'same-family');
    assert.equal(sameRow.checkerRejectionRate, 0);
    assert.equal(gptRow.pairingType, 'cross-family');
    assert.equal(gptRow.checkerRejectionRate, Number((2 / 3).toFixed(4)));

    // Recommended pairing picks highest defect-catch cross-family checker ('gpt' with 66.7% > 'gemini' 50%)
    const claudePairing = rec.reviewerPairing.recommendedPairings.find(
      (p) => p.workerModelFamily === 'claude'
    );
    assert.ok(claudePairing);
    assert.equal(claudePairing.recommendedCheckerFamily, 'gpt');
    assert.equal(claudePairing.pairingType, 'cross-family');
    assert.equal(claudePairing.applyTo, 'all-producing-slices');

    const crossRec = rec.recommendations.find((r) => r.kind === 'cross-family-reviewer');
    assert.ok(crossRec);
    assert.equal(crossRec.severity, 'warn');

    // Persona filter scopes recommendations cleanly
    const edgelordRec = recommendWavePolicy({ dbPath, persona: 'edgelord' });
    assert.equal(edgelordRec.sampleSize, 1);
    assert.equal(edgelordRec.filter.persona, 'edgelord');
  });
});

test('3. output budget cap: 150+ distinct records stay strictly <= 8192 UTF-8 bytes with truncated: true while export --out writes full dataset', () => {
  withTempDir((tmpDir) => {
    const dbPath = path.join(tmpDir, 'large.sqlite');
    const jsonExportPath = path.join(tmpDir, 'exports', 'full-report.json');
    const ndjsonExportPath = path.join(tmpDir, 'exports', 'full-events.ndjson');

    const totalRecords = 165;
    const workerFamilies = ['claude', 'gpt', 'gemini', 'grok', 'llama'];
    const batch = [];
    for (let i = 0; i < totalRecords; i += 1) {
      const idx = String(i + 1).padStart(3, '0');
      const wf = workerFamilies[i % workerFamilies.length];
      const cf = workerFamilies[(i + 1) % workerFamilies.length];
      batch.push(
        makeEvent({
          recorded_at: new Date(Date.UTC(2026, 11, 5, 0, Math.floor(i / 60), i % 60)).toISOString(),
          flashmob_slug: `flashmob-scale-${idx}`,
          wave_number: (i % 4) + 1,
          slice_id: `slice-scale-${idx}`,
          persona_id: i % 2 === 0 ? 'neckbeard' : 'measureup',
          lane: i % 2 === 0 ? 'implement' : 'metrics',
          checker_handle: i % 2 === 0 ? 'neckbeard-reviewer' : 'measureup-auditor',
          worker_model_family: wf,
          checker_model_family: cf,
          latency_ms: 500 + i * 17,
          retry_count: i % 5 === 0 ? 0 : 2,
          checker_verdict: i % 3 === 0 ? 'reject' : 'pass',
          input_tokens: 2000 + i * 10,
          output_tokens: 700 + i * 5,
          cached_tokens: 300,
          estimated_cost_usd: 0.025,
          files_owned_count: i % 5 === 0 ? 2 : 7,
        })
      );
    }

    const recRes = recordWaveEvents(batch, { dbPath });
    assert.equal(recRes.recordedCount, totalRecords);

    // Direct API summary cap (limit: 200 requests all 165 flashmobs, forcing byte-cap pruning)
    const apiSummary = summarizeTelemetry({ dbPath, limit: 200 });
    const apiSummaryBytes = Buffer.byteLength(JSON.stringify(apiSummary), 'utf8');
    assert.ok(
      apiSummaryBytes <= MAX_TELEMETRY_OUTPUT_BYTES,
      `summarizeTelemetry exceeded 8 KiB cap: ${apiSummaryBytes} bytes`
    );
    assert.equal(apiSummary.truncated, true);
    assert.ok(apiSummary.omittedCount > 0);
    assert.equal(apiSummary.flashmobs.length + apiSummary.omittedCount, totalRecords);
    assert.equal(apiSummary.global.eventCount, totalRecords);
    assert.equal(apiSummary.global.flashmobCount, totalRecords);

    // Direct API recommend cap
    const apiRecommend = recommendWavePolicy({ dbPath });
    const apiRecommendBytes = Buffer.byteLength(JSON.stringify(apiRecommend), 'utf8');
    assert.ok(
      apiRecommendBytes <= MAX_TELEMETRY_OUTPUT_BYTES,
      `recommendWavePolicy exceeded 8 KiB cap: ${apiRecommendBytes} bytes`
    );
    assert.equal(apiRecommend.truncated, true);
    assert.ok(apiRecommend.omittedCount > 0);
    assert.equal(apiRecommend.sampleSize, totalRecords);

    // CLI `telemetry summary --json` and `telemetry recommend --json` stdout strictly <= 8192 UTF-8 bytes
    const cliSummary = runCli(['telemetry', 'summary', '--db', dbPath, '--limit', '200', '--json']);
    assert.equal(cliSummary.ok, true);
    assert.ok(
      Buffer.byteLength(cliSummary.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES,
      `CLI summary stdout exceeded 8 KiB: ${Buffer.byteLength(cliSummary.stdout, 'utf8')} bytes`
    );
    const parsedCliSummary = JSON.parse(cliSummary.stdout);
    assert.equal(parsedCliSummary.truncated, true);
    assert.ok(parsedCliSummary.omittedCount > 0);

    const cliRecommend = runCli(['telemetry', 'recommend', '--db', dbPath, '--json']);
    assert.equal(cliRecommend.ok, true);
    assert.ok(
      Buffer.byteLength(cliRecommend.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES,
      `CLI recommend stdout exceeded 8 KiB: ${Buffer.byteLength(cliRecommend.stdout, 'utf8')} bytes`
    );
    const parsedCliRecommend = JSON.parse(cliRecommend.stdout);
    assert.equal(parsedCliRecommend.truncated, true);
    assert.ok(parsedCliRecommend.omittedCount > 0);

    // Fail-closed when maxBytes is too small for the empty report envelope
    assert.throws(() => capSummaryReport(apiSummary, 256), /exceeds maxBytes/);
    assert.throws(() => capRecommendReport(apiRecommend, 256), /exceeds maxBytes/);

    // Full JSON export via CLI writes all 165 records unpruned while stdout only prints compact receipt
    const cliExport = runCli(['telemetry', 'export', '--db', dbPath, '--out', jsonExportPath, '--json']);
    assert.equal(cliExport.ok, true);
    assert.ok(Buffer.byteLength(cliExport.stdout, 'utf8') <= 1024);
    const exportReceipt = JSON.parse(cliExport.stdout);
    assert.equal(exportReceipt.ok, true);
    assert.equal(exportReceipt.eventCount, totalRecords);
    assert.equal(exportReceipt.format, 'json');

    const fullJson = JSON.parse(fs.readFileSync(jsonExportPath, 'utf8'));
    assert.equal(fullJson.schemaVersion, SCHEMA_VERSION);
    assert.equal(fullJson.eventCount, totalRecords);
    assert.equal(fullJson.events.length, totalRecords);
    assert.equal(fullJson.summary.flashmobs.length, totalRecords);
    assert.equal(fullJson.summary.truncated, false);
    assert.equal(fullJson.summary.omittedCount, 0);
    assert.equal(fullJson.recommendations.truncated, false);
    assert.ok(fullJson.recommendations.sliceSizing.flaggedSlices.length > 100);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(jsonExportPath).mode & 0o777, 0o600);
    }

    // Full NDJSON export writes one JSON line per event
    const ndjsonReceipt = exportTelemetry({ dbPath, outPath: ndjsonExportPath });
    assert.equal(ndjsonReceipt.format, 'ndjson');
    assert.equal(ndjsonReceipt.eventCount, totalRecords);
    const ndjsonLines = fs.readFileSync(ndjsonExportPath, 'utf8').trim().split('\n');
    assert.equal(ndjsonLines.length, totalRecords);
    assert.equal(JSON.parse(ndjsonLines[0]).flashmob_slug, 'flashmob-scale-001');
    assert.equal(JSON.parse(ndjsonLines[totalRecords - 1]).flashmob_slug, `flashmob-scale-${totalRecords}`);
  });
});

test('4. adversarial inputs: SQL injection rejection, negative/NaN bounds, and fail-closed symlink rejection', () => {
  withTempDir((tmpDir) => {
    const dbPath = path.join(tmpDir, 'safe.sqlite');
    recordWaveEvent(makeEvent({ flashmob_slug: 'seed-wave', slice_id: 'seed-slice' }), { dbPath });

    // 4a. SQL injection payloads in slug and model-family fields fail closed before hitting SQLite
    const sqliPayloads = [
      "fm'; DROP TABLE wave_events; --",
      "slug' OR '1'='1",
      'bad\n.shell id',
      'UPPERCASE',
      'a',
      '../escape',
    ];
    for (const payload of sqliPayloads) {
      assert.throws(
        () => recordWaveEvent(makeEvent({ flashmob_slug: payload }), { dbPath }),
        /Invalid flashmob_slug/
      );
      assert.throws(
        () => recordWaveEvent(makeEvent({ slice_id: payload }), { dbPath }),
        /Invalid slice_id/
      );
      assert.throws(
        () => recordWaveEvent(makeEvent({ persona_id: payload }), { dbPath }),
        /Invalid persona_id/
      );
      assert.throws(
        () => recordWaveEvent(makeEvent({ lane: payload }), { dbPath }),
        /Invalid lane/
      );
      assert.throws(
        () => recordWaveEvent(makeEvent({ checker_handle: payload }), { dbPath }),
        /Invalid checker_handle/
      );
    }

    for (const badFamily of ["claude'; DROP TABLE wave_events;--", '.read /etc/passwd', 'claude\0x', 'has space']) {
      assert.throws(
        () => recordWaveEvent(makeEvent({ worker_model_family: badFamily }), { dbPath }),
        /Invalid worker_model_family/
      );
      assert.throws(
        () => recordWaveEvent(makeEvent({ checker_model_family: badFamily }), { dbPath }),
        /Invalid checker_model_family/
      );
    }

    // Filter SQL injection attempts fail closed
    assert.throws(
      () => summarizeTelemetry({ dbPath, flashmob: "seed-wave' OR '1'='1" }),
      /Invalid flashmob/
    );
    assert.throws(
      () => recommendWavePolicy({ dbPath, persona: "neckbeard'; DROP TABLE wave_events;--" }),
      /Invalid persona/
    );

    // Seed row remains untouched after all injection attempts
    assert.equal(listWaveEvents({ dbPath }).events.length, 1);

    // 4b. Negative, NaN, Infinity, non-integer, and invalid schema values fail closed
    const invalidEvents = [
      { ...makeEvent(), latency_ms: -1 },
      { ...makeEvent(), latency_ms: Number.NaN },
      { ...makeEvent(), latency_ms: Number.POSITIVE_INFINITY },
      { ...makeEvent(), retry_count: -1 },
      { ...makeEvent(), retry_count: 1.5 },
      { ...makeEvent(), retry_count: Number.NaN },
      { ...makeEvent(), input_tokens: -10 },
      { ...makeEvent(), input_tokens: Number.NaN },
      { ...makeEvent(), output_tokens: -1 },
      { ...makeEvent(), output_tokens: Number.POSITIVE_INFINITY },
      { ...makeEvent(), cached_tokens: -5 },
      { ...makeEvent(), estimated_cost_usd: -0.001 },
      { ...makeEvent(), estimated_cost_usd: Number.NaN },
      { ...makeEvent(), estimated_cost_usd: Number.POSITIVE_INFINITY },
      { ...makeEvent(), files_owned_count: -1 },
      { ...makeEvent(), files_owned_count: 2.5 },
      { ...makeEvent(), wave_number: 0 },
      { ...makeEvent(), wave_number: -2 },
      { ...makeEvent(), checker_verdict: 'approved' },
      { ...makeEvent(), recorded_at: 'not-a-timestamp' },
      { ...makeEvent(), unexpected_field: true },
      { ...makeEvent(), flashmob_slug: 'alpha-one', flashmobSlug: 'alpha-two' },
    ];
    for (const bad of invalidEvents) {
      assert.throws(() => validateWaveEvent(bad));
    }
    assert.throws(() => recordWaveEvents([], { dbPath }), /empty/i);

    // URI / in-memory / control-char DB path bypasses fail closed
    for (const badPath of [':memory:', 'file:test.db?mode=memory', path.join(tmpDir, 'bad\0.sqlite'), 'bad\n.sqlite']) {
      assert.throws(() => resolveTelemetryDbPath({ dbPath: badPath }), /Invalid telemetry dbPath/);
    }

    // 4c. Symlinked DB file, symlinked parent directory, relative `..` symlink traversal,
    // symlinked SQLite sidecars, and symlinked export target all fail closed via lib/fs-safe.js.
    const symlinkDb = path.join(tmpDir, 'link-db.sqlite');
    fs.symlinkSync(dbPath, symlinkDb);
    assert.throws(() => initTelemetryDb({ dbPath: symlinkDb }), /symlink/i);
    assert.throws(() => recordWaveEvent(makeEvent(), { dbPath: symlinkDb }), /symlink/i);
    assert.throws(() => listWaveEvents({ dbPath: symlinkDb }), /symlink/i);
    assert.throws(() => summarizeTelemetry({ dbPath: symlinkDb }), /symlink/i);
    assert.throws(() => recommendWavePolicy({ dbPath: symlinkDb }), /symlink/i);

    const realSubdir = path.join(tmpDir, 'real-dir');
    fs.mkdirSync(realSubdir, { recursive: true });
    const symlinkDir = path.join(tmpDir, 'link-dir');
    fs.symlinkSync(realSubdir, symlinkDir);
    const dbInsideSymlinkDir = path.join(symlinkDir, 'nested.sqlite');
    assert.throws(() => initTelemetryDb({ dbPath: dbInsideSymlinkDir }), /symlink/i);
    assert.throws(() => recordWaveEvent(makeEvent(), { dbPath: dbInsideSymlinkDir }), /symlink/i);

    // Relative `..` traversal through symlinked directory must fail closed before path.resolve
    const dotDotThroughSymlink = `${symlinkDir}${path.sep}..${path.sep}real-dir${path.sep}escaped.sqlite`;
    assert.throws(() => resolveTelemetryDbPath({ dbPath: dotDotThroughSymlink }), /symlink/i);

    // Symlinked SQLite sidecar (`-wal`) fails closed
    const sidecarDb = path.join(realSubdir, 'with-sidecar.sqlite');
    const decoyFile = path.join(realSubdir, 'decoy.txt');
    fs.writeFileSync(decoyFile, 'decoy', 'utf8');
    fs.symlinkSync(decoyFile, `${sidecarDb}-wal`);
    assert.throws(() => initTelemetryDb({ dbPath: sidecarDb }), /symlink/i);

    // Symlinked export destination and symlinked export parent dir fail closed
    const exportTarget = path.join(realSubdir, 'protected.json');
    fs.writeFileSync(exportTarget, '{"sentinel":true}\n', 'utf8');
    const symlinkExport = path.join(tmpDir, 'export-link.json');
    fs.symlinkSync(exportTarget, symlinkExport);
    assert.throws(() => exportTelemetry({ dbPath, outPath: symlinkExport }), /symlink/i);
    assert.equal(fs.readFileSync(exportTarget, 'utf8'), '{"sentinel":true}\n');

    const exportInsideSymlinkDir = path.join(symlinkDir, 'out.json');
    assert.throws(() => exportTelemetry({ dbPath, outPath: exportInsideSymlinkDir }), /symlink/i);

    // Backend validation rejects unknown backend names
    assert.throws(() => detectSqliteBackend({ backend: 'postgres' }), /Invalid SQLite backend/);
  });
});

test('5. CLI round-trip via runCli and subprocess: telemetry record, summary, recommend, export, and bounds', () => {
  withTempDir((tmpDir) => {
    const dbPath = path.join(tmpDir, 'cli-telemetry.sqlite');
    const exportPath = path.join(tmpDir, 'out', 'telemetry-export.json');

    const payload = [
      makeEvent({
        recorded_at: '2026-12-05T15:00:00.000Z',
        flashmob_slug: 'cli-wave',
        wave_number: 1,
        slice_id: 'cli-slice-1',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'gpt',
        latency_ms: 1100,
        retry_count: 0,
        checker_verdict: 'pass',
        input_tokens: 2000,
        output_tokens: 800,
        cached_tokens: 200,
        estimated_cost_usd: 0.03,
        files_owned_count: 2,
      }),
      makeEvent({
        recorded_at: '2026-12-05T15:05:00.000Z',
        flashmob_slug: 'cli-wave',
        wave_number: 2,
        slice_id: 'cli-slice-2',
        persona_id: 'neckbeard',
        worker_model_family: 'claude',
        checker_model_family: 'gpt',
        latency_ms: 2500,
        retry_count: 2,
        checker_verdict: 'reject',
        input_tokens: 4000,
        output_tokens: 1500,
        cached_tokens: 500,
        estimated_cost_usd: 0.06,
        files_owned_count: 8,
      }),
    ];

    // 5a. telemetry record
    const recordRes = runCli(['telemetry', 'record', '--db', dbPath, '--json'], {
      readStdin: () => JSON.stringify(payload),
    });
    assert.equal(recordRes.ok, true);
    const recordJson = JSON.parse(recordRes.stdout);
    assert.equal(recordJson.ok, true);
    assert.equal(recordJson.recordedCount, 2);
    assert.deepEqual(recordJson.ids, [1, 2]);

    // 5b. telemetry summary (--json and human-readable)
    const summaryRes = runCli([
      'telemetry', 'summary', '--db', dbPath, '--flashmob', 'cli-wave', '--limit', '10', '--json',
    ]);
    assert.equal(summaryRes.ok, true);
    assert.ok(Buffer.byteLength(summaryRes.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES);
    const summaryJson = JSON.parse(summaryRes.stdout);
    assert.equal(summaryJson.global.eventCount, 2);
    assert.equal(summaryJson.global.acceptedCount, 1);
    assert.equal(summaryJson.global.rejectedCount, 1);
    assert.equal(summaryJson.global.checkerRejectionRate, 0.5);
    assert.equal(summaryJson.flashmobs.length, 1);
    assert.equal(summaryJson.flashmobs[0].flashmobSlug, 'cli-wave');

    const summaryHuman = runCli(['telemetry', 'summary', '--db', dbPath]);
    assert.equal(summaryHuman.ok, true);
    assert.match(summaryHuman.stdout, /Telemetry Summary/);
    assert.match(summaryHuman.stdout, /cli-wave/);

    // 5c. telemetry recommend (--json and human-readable)
    const recommendRes = runCli([
      'telemetry', 'recommend', '--db', dbPath, '--persona', 'neckbeard', '--json',
    ]);
    assert.equal(recommendRes.ok, true);
    assert.ok(Buffer.byteLength(recommendRes.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES);
    const recommendJson = JSON.parse(recommendRes.stdout);
    assert.equal(recommendJson.sampleSize, 2);
    assert.equal(recommendJson.filter.persona, 'neckbeard');
    assert.equal(recommendJson.sliceSizing.optimalBand, '1-2');
    assert.equal(recommendJson.sliceSizing.flaggedSlices[0].sliceId, 'cli-slice-2');
    assert.equal(recommendJson.sliceSizing.flaggedSlices[0].recommendation, 'split-slice');

    const recommendHuman = runCli(['telemetry', 'recommend', '--db', dbPath]);
    assert.equal(recommendHuman.ok, true);
    assert.match(recommendHuman.stdout, /Telemetry Recommendations/);

    // 5d. telemetry export
    const exportRes = runCli([
      'telemetry', 'export', '--db', dbPath, '--flashmob', 'cli-wave', '--out', exportPath, '--json',
    ]);
    assert.equal(exportRes.ok, true);
    const exportReceipt = JSON.parse(exportRes.stdout);
    assert.equal(exportReceipt.ok, true);
    assert.equal(exportReceipt.eventCount, 2);
    assert.equal(exportReceipt.outPath, path.resolve(exportPath));
    const exportedDoc = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    assert.equal(exportedDoc.events.length, 2);
    assert.equal(exportedDoc.events[0].slice_id, 'cli-slice-1');
    assert.equal(exportedDoc.events[1].slice_id, 'cli-slice-2');

    // 5e. CLI error handling: oversized stdin (> 256 KiB), missing --out, invalid --limit, unknown subcommand
    assert.throws(
      () =>
        runCli(['telemetry', 'record', '--db', dbPath], {
          readStdin: () => 'x'.repeat(MAX_STDIN_BYTES + 1),
        }),
      /exceeds/i
    );
    assert.throws(() => runCli(['telemetry', 'export', '--db', dbPath]), /Missing required --out/);
    assert.throws(() => runCli(['telemetry', 'summary', '--db', dbPath, '--limit', '0']), /Invalid --limit/);
    assert.throws(() => runCli(['telemetry', 'summary', '--db', dbPath, '--limit', 'abc']), /Invalid --limit/);
    assert.throws(() => runCli(['telemetry', 'bogus']), /Unknown telemetry subcommand/);

    // 5f. Real subprocess round-trip verifies stdin piping, exit codes, and zero standby load when unused
    const procRecord = spawnSync(
      process.execPath,
      [CLI_BIN, 'telemetry', 'record', '--db', dbPath, '--json'],
      {
        input: JSON.stringify(
          makeEvent({
            recorded_at: '2026-12-05T15:10:00.000Z',
            flashmob_slug: 'cli-wave',
            wave_number: 3,
            slice_id: 'cli-slice-3',
          })
        ),
        encoding: 'utf8',
        shell: false,
      }
    );
    assert.equal(procRecord.status, 0, procRecord.stderr);
    assert.equal(JSON.parse(procRecord.stdout).recordedCount, 1);

    const procSummary = spawnSync(
      process.execPath,
      [CLI_BIN, 'telemetry', 'summary', '--db', dbPath, '--json'],
      { encoding: 'utf8', shell: false }
    );
    assert.equal(procSummary.status, 0, procSummary.stderr);
    assert.equal(JSON.parse(procSummary.stdout).global.eventCount, 3);

    // Bad payload exits non-zero cleanly
    const procBad = spawnSync(
      process.execPath,
      [CLI_BIN, 'telemetry', 'record', '--db', dbPath],
      { input: '{"flashmob_slug":"bad;DROP TABLE"}', encoding: 'utf8', shell: false }
    );
    assert.equal(procBad.status, 1);
    assert.match(procBad.stderr, /Invalid flashmob_slug/);
  });
});

test('6. checker-review regressions: read-only queries, allowlist env, sqlite3 parity, multi-wave tokensPerSlice, blind-spot logic, and cwd resolution', () => {
  withTempDir((tmpDir) => {
    // 6a. buildScrubbedSqliteEnv uses strict allowlist (secrets never leak to sqlite3 subprocess)
    const scrubbed = buildScrubbedSqliteEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C.UTF-8',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      GITHUB_TOKEN: 'ghp_secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      'BASH_FUNC_evil%%': '() { :; }',
      DYLD_INSERT_LIBRARIES: '/evil.dylib',
      SQLITE_INIT: '/evil.sql',
    });
    assert.equal(scrubbed.PATH, '/usr/bin:/bin');
    assert.equal(scrubbed.HOME, '/tmp/home');
    assert.equal(scrubbed.LC_ALL, 'C.UTF-8');
    assert.equal(scrubbed.NO_COLOR, '1');
    assert.equal(scrubbed.ANTHROPIC_API_KEY, undefined);
    assert.equal(scrubbed.OPENAI_API_KEY, undefined);
    assert.equal(scrubbed.GITHUB_TOKEN, undefined);
    assert.equal(scrubbed.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(scrubbed['BASH_FUNC_evil%%'], undefined);

    // 6b. Leading-dash dbPath fails closed before path.resolve
    assert.throws(() => resolveTelemetryDbPath({ dbPath: '-cmd.sqlite' }), /Invalid telemetry dbPath/);

    // 6c. Multi-wave slice tokensPerSlice divides by uniqueSliceCount (not eventCount)
    const mathDb = path.join(tmpDir, 'math-regressions.sqlite');
    recordWaveEvents(
      [
        makeEvent({
          recorded_at: '2026-12-05T16:00:00.000Z',
          flashmob_slug: 'retry-wave',
          wave_number: 1,
          slice_id: 'slice-x',
          persona_id: 'neckbeard',
          worker_model_family: 'claude',
          checker_model_family: 'claude',
          latency_ms: 400,
          retry_count: 1,
          checker_verdict: 'reject',
          input_tokens: 1000,
          output_tokens: 500,
          cached_tokens: 0,
          estimated_cost_usd: 0.03,
          files_owned_count: 3,
        }),
        makeEvent({
          recorded_at: '2026-12-05T16:01:00.000Z',
          flashmob_slug: 'retry-wave',
          wave_number: 2,
          slice_id: 'slice-x',
          persona_id: 'neckbeard',
          worker_model_family: 'claude',
          checker_model_family: 'claude',
          latency_ms: 200,
          retry_count: 0,
          checker_verdict: 'pass',
          input_tokens: 1000,
          output_tokens: 500,
          cached_tokens: 0,
          estimated_cost_usd: 0.03,
          files_owned_count: 3,
        }),
        // Cross-family with 0% reject, 0% retry on healthy 5-8 band:
        // same-family caught 50% vs cross-family 0% -> MUST NOT trigger correlatedBlindSpotDetected!
        makeEvent({
          recorded_at: '2026-12-05T16:02:00.000Z',
          flashmob_slug: 'retry-wave',
          wave_number: 2,
          slice_id: 'slice-y',
          persona_id: 'neckbeard',
          worker_model_family: 'claude',
          checker_model_family: 'gpt',
          latency_ms: 150,
          retry_count: 0,
          checker_verdict: 'pass',
          input_tokens: 1000,
          output_tokens: 500,
          cached_tokens: 0,
          estimated_cost_usd: 0.02,
          files_owned_count: 6,
        }),
        // Error-only oversized slice (0 retries, 0 rejects, 100% error) must appear in flaggedSlices and split reason
        makeEvent({
          recorded_at: '2026-12-05T16:03:00.000Z',
          flashmob_slug: 'retry-wave',
          wave_number: 3,
          slice_id: 'slice-err',
          persona_id: 'neckbeard',
          worker_model_family: 'claude',
          checker_model_family: null,
          checker_handle: null,
          latency_ms: 500,
          retry_count: 0,
          checker_verdict: 'error',
          input_tokens: 1000,
          output_tokens: 500,
          cached_tokens: 0,
          estimated_cost_usd: 0.01,
          files_owned_count: 10,
        }),
      ],
      { dbPath: mathDb }
    );

    const summary = summarizeTelemetry({ dbPath: mathDb });
    assert.equal(summary.global.eventCount, 4);
    assert.equal(summary.global.uniqueSliceCount, 3);
    // Total tokens = 4 * 1500 = 6000 across 3 unique slices => 2000 tokens/slice (not 1500)
    assert.equal(summary.global.tokensPerSlice, 2000);

    const rec = recommendWavePolicy({ dbPath: mathDb });
    assert.equal(
      rec.reviewerPairing.correlatedBlindSpotDetected,
      false,
      'same-family catching more defects than cross-family must not false-positive as blind spot'
    );
    // Band 5-8 is optimal (maxFiles=8); band 3-4 spiked, so split-oversized-slices must NOT advise splitting 3-4 to <= 8
    assert.equal(rec.sliceSizing.optimalBand, '5-8');
    assert.equal(rec.sliceSizing.recommendedMaxFilesPerSlice, 8);
    assert.equal(
      rec.recommendations.some((r) => r.kind === 'split-oversized-slices' && r.band === '3-4'),
      false
    );
    // Band 9+ (minFiles=9 > 8) spiked on errorRate -> must emit split-oversized-slices mentioning error and flag slice-err
    const errSplitRec = rec.recommendations.find((r) => r.kind === 'split-oversized-slices' && r.band === '9+');
    assert.ok(errSplitRec);
    assert.match(errSplitRec.reason, /error/);
    assert.ok(rec.sliceSizing.flaggedSlices.some((s) => s.sliceId === 'slice-err' && s.errorRate === 1));

    // capRecommendReport is idempotent when re-applied to an already-truncated report
    const preTrunc = { ...rec, truncated: true, omittedCount: 7 };
    const reCapped = capRecommendReport(preTrunc, MAX_TELEMETRY_OUTPUT_BYTES);
    assert.equal(reCapped.truncated, true);
    assert.equal(reCapped.omittedCount, 7);

    // 6d. Relative dbPath / outPath respect explicit options.cwd and runCli io.cwd
    const subDir = path.join(tmpDir, 'workspace-rel');
    fs.mkdirSync(subDir, { recursive: true });
    const relRec = runCli(['telemetry', 'record', '--db', 'rel.sqlite', '--json'], {
      cwd: subDir,
      readStdin: () => JSON.stringify(makeEvent({ flashmob_slug: 'rel-fm', slice_id: 'rel-1' })),
    });
    assert.equal(relRec.ok, true);
    assert.ok(fs.existsSync(path.join(subDir, 'rel.sqlite')));
    const relExp = runCli(['telemetry', 'export', '--db', 'rel.sqlite', '--out', 'rel-export.json', '--json'], {
      cwd: subDir,
    });
    assert.equal(relExp.ok, true);
    assert.ok(fs.existsSync(path.join(subDir, 'rel-export.json')));

    // 6e. Read-only queries succeed on 0o400 DB files without mutating or failing
    const roDb = path.join(tmpDir, 'readonly-check.sqlite');
    recordWaveEvent(makeEvent({ flashmob_slug: 'ro-fm', slice_id: 'ro-1' }), { dbPath: roDb });
    if (process.platform !== 'win32') {
      fs.chmodSync(roDb, 0o400);
    }
    try {
      const roList = listWaveEvents({ dbPath: roDb });
      assert.equal(roList.events.length, 1);
      assert.equal(roList.events[0].slice_id, 'ro-1');
      if (hasSqlite3Cli()) {
        const roCliList = listWaveEvents({ dbPath: roDb, backend: 'sqlite3' });
        assert.deepEqual(roCliList.events, roList.events);
      }
    } finally {
      if (process.platform !== 'win32') {
        fs.chmodSync(roDb, 0o600);
      }
    }

    // 6f. Full sqlite3 CLI backend parity (fresh init, NULLs, filters, summary, recommend, export, schema_version mismatch rollback)
    let hasNodeSqlite = false;
    try {
      require('node:sqlite');
      hasNodeSqlite = true;
    } catch {
      hasNodeSqlite = false;
    }
    if (hasSqlite3Cli() && hasNodeSqlite) {
      const cliDb = path.join(tmpDir, 'full-cli-parity.sqlite');
      const nodeDb = path.join(tmpDir, 'full-node-parity.sqlite');
      const parityBatch = [
        makeEvent({
          recorded_at: '2026-12-05T17:00:00.000Z',
          flashmob_slug: 'parity-a',
          wave_number: 1,
          slice_id: 'p-1',
          persona_id: 'neckbeard',
          checker_handle: null,
          checker_model_family: null,
          checker_verdict: 'skipped',
          files_owned_count: 1,
          estimated_cost_usd: 0.01234567,
        }),
        makeEvent({
          recorded_at: '2026-12-05T17:01:00.000Z',
          flashmob_slug: 'parity-b',
          wave_number: 2,
          slice_id: 'p-2',
          persona_id: 'measureup',
          checker_handle: 'measureup-auditor',
          worker_model_family: 'claude',
          checker_model_family: 'gemini',
          checker_verdict: 'reject',
          retry_count: 2,
          files_owned_count: 7,
          estimated_cost_usd: 0.09876543,
        }),
      ];

      initTelemetryDb({ dbPath: cliDb, backend: 'sqlite3' });
      recordWaveEvents(parityBatch, { dbPath: cliDb, backend: 'sqlite3' });
      initTelemetryDb({ dbPath: nodeDb, backend: 'node:sqlite' });
      recordWaveEvents(parityBatch, { dbPath: nodeDb, backend: 'node:sqlite' });

      assert.deepEqual(
        listWaveEvents({ dbPath: cliDb, backend: 'sqlite3', flashmob: 'parity-a' }).events,
        listWaveEvents({ dbPath: nodeDb, backend: 'node:sqlite', flashmob: 'parity-a' }).events
      );
      const cliSum = summarizeTelemetry({ dbPath: cliDb, backend: 'sqlite3' });
      const nodeSum = summarizeTelemetry({ dbPath: nodeDb, backend: 'node:sqlite' });
      assert.deepEqual({ ...cliSum, backend: 'x' }, { ...nodeSum, backend: 'x' });
      const cliRec = recommendWavePolicy({ dbPath: cliDb, backend: 'sqlite3' });
      const nodeRec = recommendWavePolicy({ dbPath: nodeDb, backend: 'node:sqlite' });
      assert.deepEqual({ ...cliRec, backend: 'x' }, { ...nodeRec, backend: 'x' });

      // schema_version = 2 DB must fail closed WITHOUT mutating PRAGMA user_version on sqlite3 CLI
      const v2Db = path.join(tmpDir, 'future-v2.sqlite');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(v2Db);
      db.exec("CREATE TABLE telemetry_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL); INSERT INTO telemetry_meta VALUES ('schema_version', '2'); PRAGMA user_version = 2;");
      db.close();
      assert.throws(() => initTelemetryDb({ dbPath: v2Db, backend: 'sqlite3' }), /schema_version '2'/);
      assert.throws(() => listWaveEvents({ dbPath: v2Db, backend: 'sqlite3' }), /schema_version '2'/);
      const verifyDb = new DatabaseSync(v2Db, { readOnly: true });
      const uv = verifyDb.prepare('PRAGMA user_version').get();
      verifyDb.close();
      assert.equal(uv.user_version, 2, 'sqlite3 CLI must not mutate PRAGMA user_version on schema_version mismatch');
    }
  });
});
