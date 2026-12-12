'use strict';
/**
 * Zero-dependency Loopback-Only Local HTTP Server for Live Crew HQ Dashboard
 * Re-Analysis (`crew-flashmob dashboard --serve`).
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` (never `0.0.0.0` or external interfaces).
 * - Per-server random 256-bit CSRF token (`X-Crew-Token`) checked via
 *   `crypto.timingSafeEqual` on every mutating `POST /api/reanalyze` request.
 * - Strictly allowlists projects registered in `$CREW_CONFIG_DIR/telemetry/projects.json`
 *   (never accepts arbitrary filesystem paths from HTTP clients).
 * - Bounded request bodies (`<= 16 KiB`).
 */

const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { slugOk } = require('./flashmob');
const { writeAtomicNoFollow } = require('./fs-safe');
const { resolveTelemetryDir, ensureSafeTelemetryDir, collectCrewHqSnapshot } = require('./hq-telemetry');
const { renderCrewHqDashboardHtml } = require('./hq-dashboard');
const { runProjectReanalysis, resolveRegisteredProjectRoot } = require('./hq-reports');
const {
  EVIDENCE_BUNDLE_SCHEMA,
  MAX_HTTP_EXPORT_BYTES,
  buildEvidenceBundleZip,
} = require('./evidence-bundle');

const MAX_POST_BODY_BYTES = 16 * 1024;
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLoopbackRequest(req) {
  const remoteAddr = req && req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : '';
  if (remoteAddr && !LOOPBACK_ADDRS.has(remoteAddr)) {
    return false;
  }
  const hostHdr = req && req.headers && typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (hostHdr) {
    const bare = hostHdr.startsWith('[::1]')
      ? '[::1]'
      : hostHdr.split(':')[0];
    if (bare !== '127.0.0.1' && bare !== 'localhost' && bare !== '[::1]') {
      return false;
    }
  }
  return true;
}

function tokensEqualSafe(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readBoundedJsonBody(req, maxBytes = MAX_POST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks, total).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function createCrewHqServer(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const cwd = path.resolve(opts.cwd || process.cwd());
  const telemetryDir = opts.telemetryDir || resolveTelemetryDir(env);
  const theme = opts.theme || 'dark';
  const palette = opts.palette || 'blue';
  const title = opts.title || undefined;
  const csrfToken = crypto.randomBytes(32).toString('hex');

  const sendJson = (res, statusCode, obj) => {
    const body = `${JSON.stringify(obj)}\n`;
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const rawUrl = String(req.url || '/');
      const pathname = rawUrl.split('?')[0];

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/dashboard.html')) {
        ensureSafeTelemetryDir(telemetryDir);
        const snapshot = collectCrewHqSnapshot({ cwd, env, telemetryDir });
        const html = renderCrewHqDashboardHtml(snapshot, {
          theme,
          palette,
          title,
          liveServer: true,
          csrfToken,
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/snapshot') {
        ensureSafeTelemetryDir(telemetryDir);
        const snapshot = collectCrewHqSnapshot({ cwd, env, telemetryDir });
        sendJson(res, 200, {
          ok: true,
          generatedAtUtc: snapshot.generatedAtUtc,
          portfolio: snapshot.portfolio,
          workspaces: snapshot.workspaces,
          projects: snapshot.projects,
          reports: snapshot.reports,
          wins: snapshot.wins,
        });
        return;
      }

      if (method === 'GET' && pathname === '/export.zip') {
        if (!isLoopbackRequest(req)) {
          sendJson(res, 403, { ok: false, error: 'Evidence bundle export is strictly loopback-only' });
          return;
        }
        ensureSafeTelemetryDir(telemetryDir);
        const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
        const slugParam = parsedUrl.searchParams.get('slug');
        const projectParam = parsedUrl.searchParams.get('project');

        let effectiveFlashmob = undefined;
        if (slugParam !== null && slugParam !== '') {
          const cleanSlug = slugParam.trim();
          if (!slugOk(cleanSlug)) {
            sendJson(res, 400, { ok: false, error: 'Invalid slug query parameter' });
            return;
          }
          effectiveFlashmob = cleanSlug;
        }

        let targetCwd = cwd;
        let projectName = undefined;
        if (projectParam !== null && projectParam.trim() !== '') {
          const reg = resolveRegisteredProjectRoot(telemetryDir, projectParam.trim());
          if (!reg || !reg.rootPath) {
            sendJson(res, 404, { ok: false, error: 'Registered project not found' });
            return;
          }
          targetCwd = reg.rootPath;
          projectName = reg.project;
        }

        const bundle = buildEvidenceBundleZip({
          cwd: targetCwd,
          env,
          telemetryDir,
          flashmob: effectiveFlashmob,
          project: projectName,
          enforceContainment: true,
          maxBundleBytes: MAX_HTTP_EXPORT_BYTES,
        });
        const safeFilename = `crew-evidence-${bundle.flashmob.replace(/[^a-z0-9._-]+/gi, '-')}.zip`;
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${safeFilename}"`,
          'Content-Length': String(bundle.zipBuffer.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'",
          'X-Crew-Evidence-Schema': EVIDENCE_BUNDLE_SCHEMA,
        });
        res.end(bundle.zipBuffer);
        return;
      }

      if (method === 'POST' && pathname === '/api/reanalyze') {
        const hdrToken = String(req.headers['x-crew-token'] || '');
        if (!tokensEqualSafe(hdrToken, csrfToken)) {
          sendJson(res, 403, { ok: false, error: 'Invalid or missing CSRF token' });
          return;
        }
        const body = await readBoundedJsonBody(req);
        const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
        const project = typeof body.project === 'string' ? body.project.trim() : '';
        if (!projectId && !project) {
          sendJson(res, 400, { ok: false, error: 'Missing projectId or project name' });
          return;
        }

        const result = runProjectReanalysis({
          projectId: projectId || undefined,
          project: project || undefined,
          telemetryDir,
          env,
        });
        const snapshot = collectCrewHqSnapshot({ cwd, env, telemetryDir });
        // Also refresh static offline dashboard.html on disk
        try {
          const staticHtml = renderCrewHqDashboardHtml(snapshot, { theme, palette, title, liveServer: false });
          writeAtomicNoFollow(
            path.join(telemetryDir, 'dashboard.html'),
            staticHtml,
            'dashboard HTML',
            0o600,
            telemetryDir
          );
        } catch {
          // Non-fatal
        }

        sendJson(res, 200, {
          ok: true,
          project: result.project,
          projectId: result.projectId,
          report: result.report,
          previousReportId: result.previousReportId,
          comparison: result.comparison,
          snapshot: {
            generatedAtUtc: snapshot.generatedAtUtc,
            portfolio: snapshot.portfolio,
            workspaces: snapshot.workspaces,
            projects: snapshot.projects,
            reports: snapshot.reports,
            wins: snapshot.wins,
          },
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'Internal server error' });
    }
  });

  return {
    server,
    csrfToken,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', reject);
          const addr = server.address();
          const boundPort = addr && typeof addr === 'object' ? addr.port : port;
          resolve({ host: '127.0.0.1', port: boundPort, url: `http://127.0.0.1:${boundPort}/`, csrfToken });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = {
  createCrewHqServer,
};
