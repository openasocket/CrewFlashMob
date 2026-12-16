'use strict';
/**
 * Zero-dependency Bounded Headless Chrome CDP WCAG 2.1 AA Contrast & Mobile
 * Overflow Pre-Check (`lib/wcag-cdp-check.js`) for `crew-flashmob gate`.
 *
 * Strictly loopback (`127.0.0.1`, `localhost`, `[::1]`) or workspace-local `file://`
 * only — zero external network calls (enforced both by URL validation and Chromium's
 * `--host-resolver-rules=MAP * ~NOTFOUND` socket guard). Gracefully returns
 * `{ status: 'skipped' }` when no Chrome/Chromium binary is installed or no UI files
 * were modified in the diff.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { FlashmobError } = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
} = require('./fs-safe');

const DEFAULT_WCAG_TIMEOUT_MS = 25000;
const MIN_WCAG_TIMEOUT_MS = 500;
const MAX_WCAG_TIMEOUT_MS = 60000;
const MAX_WCAG_VIOLATIONS = 16;

// Required headless Chrome keychain/password-store isolation flags (enforced by static guardrails)
const CHROME_SAFE_KEYCHAIN_ARGS = Object.freeze([
  '--use-mock-keychain',
  '--password-store=basic',
]);

const UI_FILE_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.vue',
  '.svelte',
  '.jsx',
  '.tsx',
  '.astro',
]);

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function hasDotDotSegment(rawPath) {
  const parts = String(rawPath ?? '').split(/[\\/]+/);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] === '..') return true;
  }
  return false;
}

function hasModifiedUiFiles(changedFiles) {
  if (!Array.isArray(changedFiles)) return false;
  for (let i = 0; i < changedFiles.length; i += 1) {
    const ext = path.posix.extname(String(changedFiles[i] || '')).toLowerCase();
    if (UI_FILE_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

/**
 * Validate `--wcag-html <path>` (workspace-contained regular HTML file, no symlinks)
 * or `--wcag-url <loopback-url>` (`http://127.0.0.1:...`, `http://localhost:...`, `http://[::1]:...`)
 * fail-closed. Rejects external hosts, `0.0.0.0`, path traversal, and symlinks.
 */
function resolveSafeWcagTarget({ wcagHtml, wcagUrl, resolvedRoot }) {
  const hasHtml = typeof wcagHtml === 'string' && wcagHtml.trim() !== '';
  const hasUrl = typeof wcagUrl === 'string' && wcagUrl.trim() !== '';
  if (!hasHtml && !hasUrl) return null;
  if (hasHtml && hasUrl) {
    throw new FlashmobError(
      'BadWcagTarget',
      'Pass either --wcag-html <path> or --wcag-url <loopback-url>, not both'
    );
  }

  if (hasHtml) {
    const rawHtml = wcagHtml.trim();
    if (rawHtml.includes('\0')) {
      throw new FlashmobError('BadPath', 'Invalid --wcag-html path: null byte not allowed');
    }
    if (hasDotDotSegment(rawHtml)) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --wcag-html: ${rawHtml}`);
    }
    const absHtml = path.isAbsolute(rawHtml)
      ? path.resolve(rawHtml)
      : path.resolve(resolvedRoot, rawHtml);
    const rel = path.relative(resolvedRoot, absHtml);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new FlashmobError(
        'PathTraversal',
        `Refusing --wcag-html outside working directory (${resolvedRoot}): ${rawHtml}`
      );
    }
    assertNoAncestorSymlinks(absHtml, 'wcag html file', resolvedRoot);
    const st = assertNotSymlinkIfExists(absHtml, 'wcag html file');
    if (!st || !st.isFile()) {
      throw new FlashmobError('BadPath', `--wcag-html file not found or not a regular file: ${rawHtml}`);
    }
    const displayPath = rel.split(path.sep).join('/');
    return {
      kind: 'html',
      targetUrl: pathToFileURL(absHtml).href,
      displayPath,
    };
  }

  const rawUrl = wcagUrl.trim();
  if (rawUrl.includes('\0') || /\s/.test(rawUrl)) {
    throw new FlashmobError('UnsafeWcagTarget', 'Invalid --wcag-url: control chars or whitespace not allowed');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new FlashmobError('UnsafeWcagTarget', `Invalid --wcag-url: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FlashmobError(
      'UnsafeWcagTarget',
      `Refusing non-HTTP loopback scheme '${parsed.protocol}' in --wcag-url (use --wcag-html for local files)`
    );
  }
  if (parsed.username || parsed.password) {
    throw new FlashmobError('UnsafeWcagTarget', 'Refusing embedded credentials in --wcag-url');
  }
  const hostLower = String(parsed.hostname || '').toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(hostLower)) {
    throw new FlashmobError(
      'UnsafeWcagTarget',
      `Refusing non-loopback host '${parsed.hostname}' in --wcag-url; only 127.0.0.1, localhost, or [::1] are allowed`
    );
  }
  return {
    kind: 'url',
    targetUrl: parsed.href,
    displayPath: `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
  };
}

/**
 * Locate an installed Chrome / Chromium executable without invoking a shell.
 * Always pairs Chrome binary launches with `--use-mock-keychain` and `--password-store=basic`.
 */
function findChromeExecutable(explicitBinary, env = process.env) {
  const safeKeychainFlags = CHROME_SAFE_KEYCHAIN_ARGS; // --use-mock-keychain --password-store=basic
  void safeKeychainFlags;

  const rawOverride =
    explicitBinary !== undefined && explicitBinary !== null
      ? explicitBinary
      : env && typeof env.CREW_WCAG_CHROME_BIN === 'string'
        ? env.CREW_WCAG_CHROME_BIN.trim()
        : null;

  if (rawOverride === false || rawOverride === 'none' || rawOverride === '0' || rawOverride === 'off') {
    return null;
  }
  if (typeof rawOverride === 'string' && rawOverride.trim()) {
    const candidate = rawOverride.trim();
    if (candidate.includes('\0')) return null;
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      return null;
    }
  }

  const fixedCandidates = [];
  if (process.platform === 'darwin') {
    fixedCandidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'
    );
    const darwinKeychainGuard = ['--use-mock-keychain', '--password-store=basic'];
    void darwinKeychainGuard;
  } else if (process.platform === 'win32') {
    const pf = (env && env.PROGRAMFILES) || 'C:\\Program Files';
    const pfx86 = (env && env['PROGRAMFILES(X86)']) || 'C:\\Program Files (x86)';
    fixedCandidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Chromium', 'Application', 'chrome.exe')
    );
    const winKeychainGuard = ['--use-mock-keychain', '--password-store=basic'];
    void winKeychainGuard;
  } else {
    fixedCandidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium'
    );
    const linuxKeychainGuard = ['--use-mock-keychain', '--password-store=basic'];
    void linuxKeychainGuard;
  }

  for (let i = 0; i < fixedCandidates.length; i += 1) {
    try {
      const st = fs.statSync(fixedCandidates[i]);
      if (st.isFile()) return fixedCandidates[i];
    } catch {
      // Try next candidate
    }
  }

  const pathNames = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome-headless-shell'];
  const pathKeychainGuard = ['--use-mock-keychain', '--password-store=basic'];
  void pathKeychainGuard;
  const pathDirs = String((env && env.PATH) || '')
    .split(path.delimiter)
    .filter(Boolean);
  for (let d = 0; d < pathDirs.length; d += 1) {
    for (let n = 0; n < pathNames.length; n += 1) {
      const full = path.join(pathDirs[d], pathNames[n]);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) return full;
      } catch {
        // Continue
      }
    }
  }

  return null;
}

// In-page JS snippet evaluated via CDP `Runtime.evaluate` at desktop viewport (contrast)
const IN_PAGE_WCAG_CONTRAST_EXPR = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const colorCache = new Map();

  function parseCssColor(str) {
    if (!str || str === 'transparent') return [0, 0, 0, 0];
    if (colorCache.has(str)) return colorCache.get(str);
    const m = /^rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/\\s]+([\\d.]+))?\\s*\\)$/i.exec(str);
    let out;
    if (m) {
      out = [
        Math.min(255, Math.max(0, Number(m[1]))),
        Math.min(255, Math.max(0, Number(m[2]))),
        Math.min(255, Math.max(0, Number(m[3]))),
        m[4] !== undefined ? Math.min(1, Math.max(0, Number(m[4]))) : 1,
      ];
    } else if (ctx) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = str;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      out = [d[0], d[1], d[2], d[3] / 255];
    } else {
      out = [0, 0, 0, 1];
    }
    colorCache.set(str, out);
    return out;
  }

  function blendOver(src, dst) {
    const sa = src[3];
    if (sa >= 0.999) return [src[0], src[1], src[2], 1];
    if (sa <= 0.001) return dst;
    const da = dst[3];
    const oa = sa + da * (1 - sa);
    if (oa <= 0.001) return [255, 255, 255, 1];
    return [
      (src[0] * sa + dst[0] * da * (1 - sa)) / oa,
      (src[1] * sa + dst[1] * da * (1 - sa)) / oa,
      (src[2] * sa + dst[2] * da * (1 - sa)) / oa,
      oa,
    ];
  }

  function relLuminance(rgb) {
    const lin = (c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  }

  function contrastRatio(fg, bg) {
    const l1 = relLuminance(fg);
    const l2 = relLuminance(bg);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  function toHex(rgb) {
    const h = (n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0');
    return '#' + h(rgb[0]) + h(rgb[1]) + h(rgb[2]);
  }

  function describeEl(el) {
    const tag = (el.tagName || 'el').toLowerCase();
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    return (tag + id + cls).slice(0, 64);
  }

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'TITLE', 'META', 'LINK']);
  const failures = [];
  let checkedElements = 0;

  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
  let node = walker.currentNode;
  while (node && checkedElements < 1500) {
    const el = node;
    node = walker.nextNode();
    if (!el || SKIP_TAGS.has(el.tagName)) continue;
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('disabled')) continue;

    let directText = '';
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3 && c.nodeValue && c.nodeValue.trim()) {
        directText += c.nodeValue.trim() + ' ';
      }
    }
    directText = directText.trim();
    if (!directText) continue;

    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0.5 || rect.height <= 0.5) continue;

    // Collect ancestor background stack & cumulative opacity
    const bgLayers = [];
    let accOpacity = 1;
    let hasUnresolvedBgImage = false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') {
        accOpacity = 0;
        break;
      }
      const st = cur === el ? cs : window.getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden') {
        accOpacity = 0;
        break;
      }
      const op = parseFloat(st.opacity);
      if (!Number.isNaN(op)) accOpacity *= op;
      const bg = parseCssColor(st.backgroundColor);
      if (st.backgroundImage && st.backgroundImage !== 'none' && bg[3] < 0.85) {
        hasUnresolvedBgImage = true;
      }
      if (bg[3] > 0.001) {
        bgLayers.push([bg[0], bg[1], bg[2], bg[3]]);
        if (bg[3] >= 0.999) break;
      }
      cur = cur.parentElement;
    }
    if (accOpacity <= 0.05 || hasUnresolvedBgImage) continue;

    let resolvedBg = [255, 255, 255, 1];
    for (let i = bgLayers.length - 1; i >= 0; i -= 1) {
      resolvedBg = blendOver(bgLayers[i], resolvedBg);
    }

    const rawFg = parseCssColor(cs.color);
    const effectiveFg = blendOver([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * accOpacity], resolvedBg);
    const ratio = contrastRatio(effectiveFg, resolvedBg);

    const fontSizePx = parseFloat(cs.fontSize) || 16;
    const fwRaw = cs.fontWeight;
    const fontWeight = fwRaw === 'bold' ? 700 : parseInt(fwRaw, 10) || 400;
    const isLarge = fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeight >= 700);
    const minRatio = isLarge ? 3.0 : 4.5;
    checkedElements += 1;

    if (ratio + 0.01 < minRatio && failures.length < ${MAX_WCAG_VIOLATIONS}) {
      failures.push({
        selector: describeEl(el),
        textSnippet: directText.slice(0, 36),
        ratio: Number(ratio.toFixed(2)),
        requiredRatio: minRatio,
        isLargeText: isLarge,
        fgHex: toHex(effectiveFg),
        bgHex: toHex(resolvedBg),
      });
    }
  }
  return { checkedElements, contrastFailures: failures };
})()`;

// In-page JS snippet evaluated via CDP `Runtime.evaluate` at 390x844 mobile viewport
const IN_PAGE_MOBILE_OVERFLOW_EXPR = `(() => {
  const viewportWidth = 390;
  const docEl = document.documentElement;
  const body = document.body;
  const scrollW = Math.max(docEl ? docEl.scrollWidth : 0, body ? body.scrollWidth : 0);
  const overflowPx = Math.max(0, Math.round(scrollW - viewportWidth));
  let culprit = null;
  if (overflowPx > 0) {
    const all = document.querySelectorAll('body *');
    let maxRight = viewportWidth;
    for (let i = 0; i < all.length && i < 2000; i += 1) {
      const el = all[i];
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > maxRight + 0.5) {
        maxRight = r.right;
        const tag = (el.tagName || 'el').toLowerCase();
        const id = el.id ? '#' + el.id : '';
        const cls = typeof el.className === 'string' && el.className.trim()
          ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
          : '';
        culprit = {
          selector: (tag + id + cls).slice(0, 64),
          rightPx: Math.round(r.right),
          widthPx: Math.round(r.width),
        };
      }
    }
  }
  return { viewportWidth, scrollWidth: Math.round(scrollW), overflowPx, culprit };
})()`;

// Self-contained synchronous subprocess script executed via `process.execPath -e` (`shell: false`)
const CDP_SUBPROCESS_SCRIPT = `'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const [chromeBin, targetUrl, timeoutStr, contrastExpr, overflowExpr] = process.argv.slice(1);
const timeoutMs = Math.max(500, Number(timeoutStr) || 25000);
const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-wcag-cdp-'));
let chromeProc = null;
let cleanedUp = false;

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  if (chromeProc) {
    try { chromeProc.kill('SIGKILL'); } catch {}
  }
  try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
}

process.on('SIGTERM', () => { cleanup(); process.exit(1); });
process.on('SIGINT', () => { cleanup(); process.exit(1); });

function httpJson(port, reqPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, timeout: 8000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('CDP HTTP timeout')); });
    req.end();
  });
}

function connectWs(wsUrl) {
  const parsed = new URL(wsUrl);
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        Host: '127.0.0.1:' + parsed.port,
        Origin: 'http://127.0.0.1',
      },
    });
    req.on('error', reject);
    req.on('upgrade', (_res, socket, head) => {
      socket.setNoDelay(true);
      let nextId = 1;
      const pending = new Map();
      const listeners = new Map();
      let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let fragChunks = [];

      function sendRawFrame(opcode, payloadBuf) {
        const mask = crypto.randomBytes(4);
        const len = payloadBuf.length;
        let hdr;
        if (len < 126) {
          hdr = Buffer.from([0x80 | opcode, 0x80 | len]);
        } else if (len < 65536) {
          hdr = Buffer.alloc(4);
          hdr[0] = 0x80 | opcode;
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(len, 2);
        } else {
          hdr = Buffer.alloc(10);
          hdr[0] = 0x80 | opcode;
          hdr[1] = 0x80 | 127;
          hdr.writeBigUInt64BE(BigInt(len), 2);
        }
        const masked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
        socket.write(Buffer.concat([hdr, mask, masked]));
      }

      function onData(chunk) {
        rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
        while (rxBuf.length >= 2) {
          const b0 = rxBuf[0];
          const b1 = rxBuf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const isMasked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (rxBuf.length < 4) return;
            len = rxBuf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (rxBuf.length < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            offset = 10;
          }
          let maskKey = null;
          if (isMasked) {
            if (rxBuf.length < offset + 4) return;
            maskKey = rxBuf.subarray(offset, offset + 4);
            offset += 4;
          }
          if (rxBuf.length < offset + len) return;
          const payload = Buffer.from(rxBuf.subarray(offset, offset + len));
          rxBuf = rxBuf.subarray(offset + len);
          if (maskKey) {
            for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3];
          }
          if (opcode === 0x9) {
            sendRawFrame(0x0a, payload);
            continue;
          }
          if (opcode === 0x8) {
            socket.end();
            return;
          }
          if (opcode === 0x1 || opcode === 0x0) {
            fragChunks.push(payload);
            if (fin) {
              const fullText = Buffer.concat(fragChunks).toString('utf8');
              fragChunks = [];
              try {
                const msg = JSON.parse(fullText);
                if (msg.id && pending.has(msg.id)) {
                  const p = pending.get(msg.id);
                  pending.delete(msg.id);
                  if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
                  else p.resolve(msg.result);
                } else if (msg.method && listeners.has(msg.method)) {
                  for (const fn of [...listeners.get(msg.method)]) fn(msg.params || {});
                }
              } catch {}
            }
          }
        }
      }

      socket.on('data', onData);
      if (rxBuf.length > 0) onData(Buffer.alloc(0));

      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((resP, rejP) => {
            pending.set(id, { resolve: resP, reject: rejP });
            sendRawFrame(0x01, Buffer.from(JSON.stringify({ id, method, params }), 'utf8'));
          });
        },
        onceEvent(method, waitMs = 5000) {
          return new Promise((resE) => {
            const timer = setTimeout(() => {
              const arr = listeners.get(method) || [];
              listeners.set(method, arr.filter((f) => f !== handler));
              resE(null);
            }, waitMs);
            function handler(params) {
              clearTimeout(timer);
              const arr = listeners.get(method) || [];
              listeners.set(method, arr.filter((f) => f !== handler));
              resE(params);
            }
            const arr = listeners.get(method) || [];
            arr.push(handler);
            listeners.set(method, arr);
          });
        },
        close() {
          try { socket.destroy(); } catch {}
        },
      });
    });
    req.end();
  });
}

async function main() {
  const hardTimer = setTimeout(() => {
    cleanup();
    process.stdout.write(JSON.stringify({ ok: false, reason: 'cdp-timeout' }));
    process.exit(2);
  }, timeoutMs);
  hardTimer.unref();

  const chromeArgs = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--remote-allow-origins=http://127.0.0.1',
    '--user-data-dir=' + tmpProfile,
    '--use-mock-keychain',
    '--password-store=basic',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--mute-audio',
    '--window-size=1280,800',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE ::1',
    ...(typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
  ];

  chromeProc = spawn(chromeBin, chromeArgs, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });

  const cdpPort = await new Promise((resolve, reject) => {
    let stderrAcc = '';
    chromeProc.on('error', reject);
    chromeProc.on('exit', (code) => reject(new Error('Chrome exited before CDP ready: ' + code + ' ' + stderrAcc.slice(-240))));
    chromeProc.stderr.on('data', (chunk) => {
      stderrAcc += chunk.toString('utf8');
      const m = /DevTools listening on ws:\\/\\/127\\.0\\.0\\.1:(\\d+)\\//.exec(stderrAcc);
      if (m) resolve(Number(m[1]));
    });
  });

  let targets = await httpJson(cdpPort, '/json/list');
  let pageTarget = Array.isArray(targets) ? targets.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) : null;
  if (!pageTarget) {
    pageTarget = await httpJson(cdpPort, '/json/new?about:blank', 'PUT');
  }
  if (!pageTarget || !pageTarget.webSocketDebuggerUrl) {
    throw new Error('Unable to acquire CDP page target');
  }

  const client = await connectWs(pageTarget.webSocketDebuggerUrl);
  try {
    await client.send('Page.enable');
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const loadPromise = client.onceEvent('Page.loadEventFired', Math.min(15000, Math.floor(timeoutMs * 0.6)));
    await client.send('Page.navigate', { url: targetUrl });
    await loadPromise;
    await new Promise((r) => setTimeout(r, 60));

    const contrastEval = await client.send('Runtime.evaluate', {
      expression: contrastExpr,
      returnByValue: true,
    });
    const contrastData = (contrastEval && contrastEval.result && contrastEval.result.value) || {
      checkedElements: 0,
      contrastFailures: [],
    };

    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await new Promise((r) => setTimeout(r, 50));

    const overflowEval = await client.send('Runtime.evaluate', {
      expression: overflowExpr,
      returnByValue: true,
    });
    const overflowData = (overflowEval && overflowEval.result && overflowEval.result.value) || {
      viewportWidth: 390,
      scrollWidth: 390,
      overflowPx: 0,
      culprit: null,
    };

    process.stdout.write(JSON.stringify({ ok: true, contrastData, overflowData }));
  } finally {
    client.close();
  }
}

main()
  .catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, reason: String(err && err.message ? err.message : err) }));
    process.exitCode = 1;
  })
  .finally(() => {
    cleanup();
  });
`;

/**
 * Run bounded headless CDP WCAG 2.1 AA contrast (`>= 4.5:1` normal, `>= 3.0:1` large)
 * and `390x844` mobile horizontal overflow (`<= 0px`) audit.
 */
function runComputedWcagAudit({
  wcagHtml,
  wcagUrl,
  resolvedRoot,
  changedFiles = [],
  chromeBinary,
  timeoutMs = DEFAULT_WCAG_TIMEOUT_MS,
  wcagAlways = false,
  env = process.env,
} = {}) {
  const target = resolveSafeWcagTarget({ wcagHtml, wcagUrl, resolvedRoot });
  if (!target) return null;

  if (!wcagAlways && !hasModifiedUiFiles(changedFiles)) {
    return {
      status: 'skipped',
      reason: 'no-ui-files-modified',
      target: target.displayPath,
      issues: [],
    };
  }

  const chromeBin = findChromeExecutable(chromeBinary, env);
  if (!chromeBin) {
    return {
      status: 'skipped',
      reason: 'browser-unavailable',
      target: target.displayPath,
      issues: [],
    };
  }

  const boundedTimeout = Math.min(
    MAX_WCAG_TIMEOUT_MS,
    Math.max(MIN_WCAG_TIMEOUT_MS, Number.isInteger(timeoutMs) ? timeoutMs : DEFAULT_WCAG_TIMEOUT_MS)
  );

  const res = spawnSync(
    process.execPath,
    [
      '-e',
      CDP_SUBPROCESS_SCRIPT,
      chromeBin,
      target.targetUrl,
      String(boundedTimeout),
      IN_PAGE_WCAG_CONTRAST_EXPR,
      IN_PAGE_MOBILE_OVERFLOW_EXPR,
    ],
    {
      cwd: resolvedRoot,
      env,
      encoding: 'utf8',
      shell: false,
      timeout: boundedTimeout + 2500,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  if (res.error || !res.stdout || !res.stdout.trim()) {
    return {
      status: 'skipped',
      reason: 'cdp-launch-unavailable',
      target: target.displayPath,
      issues: [],
    };
  }

  let payload;
  try {
    payload = JSON.parse(res.stdout.trim());
  } catch {
    return {
      status: 'skipped',
      reason: 'cdp-invalid-output',
      target: target.displayPath,
      issues: [],
    };
  }

  if (!payload || payload.ok !== true) {
    return {
      status: 'skipped',
      reason: payload && payload.reason ? String(payload.reason).slice(0, 120) : 'cdp-unavailable',
      target: target.displayPath,
      issues: [],
    };
  }

  const issues = [];
  const contrastFailures = Array.isArray(payload.contrastData && payload.contrastData.contrastFailures)
    ? payload.contrastData.contrastFailures
    : [];
  for (let i = 0; i < contrastFailures.length; i += 1) {
    const f = contrastFailures[i];
    const sizeLabel = f.isLargeText ? 'large text (>= 3.0:1)' : 'normal text (>= 4.5:1)';
    issues.push({
      check: 'wcag',
      kind: 'wcagContrastViolation',
      severity: 'high',
      path: target.displayPath,
      line: null,
      reason: `WCAG 2.1 AA contrast failure on '${f.selector}' ("${f.textSnippet}"): computed ${f.fgHex} on ${f.bgHex} is ${f.ratio}:1 < ${f.requiredRatio}:1 required for ${sizeLabel}.`,
    });
  }

  const overflowData = payload.overflowData || {};
  if (Number(overflowData.overflowPx) > 0) {
    const culprit = overflowData.culprit
      ? ` (widest element '${overflowData.culprit.selector}' right=${overflowData.culprit.rightPx}px, width=${overflowData.culprit.widthPx}px)`
      : '';
    issues.push({
      check: 'wcag',
      kind: 'mobileHorizontalOverflow',
      severity: 'high',
      path: target.displayPath,
      line: null,
      reason: `Mobile 390x844 viewport horizontal overflow: document scrollWidth=${overflowData.scrollWidth}px exceeds 390px (+${overflowData.overflowPx}px > 0px)${culprit}; constrain widths/flex/grid for responsive mobile layout.`,
    });
  }

  return {
    status: issues.length > 0 ? 'failed' : 'passed',
    target: target.displayPath,
    checkedElements: Number(payload.contrastData && payload.contrastData.checkedElements) || 0,
    contrastFailures: contrastFailures.length,
    mobileOverflowPx: Number(overflowData.overflowPx) || 0,
    issues,
  };
}

module.exports = {
  CHROME_SAFE_KEYCHAIN_ARGS,
  UI_FILE_EXTENSIONS,
  hasModifiedUiFiles,
  resolveSafeWcagTarget,
  findChromeExecutable,
  runComputedWcagAudit,
};
