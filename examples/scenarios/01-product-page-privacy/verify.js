'use strict';

const fs = require('fs');
const path = require('path');
const { parseBoard } = require('../../../lib/flashmob');

const SCENARIO = Object.freeze({
  id: '01-product-page-privacy',
  number: 1,
  slug: 'product-page-privacy',
  title: 'Launch a Product Page & Privacy Check',
  subtitle: 'Marketing & Trust Launch · 4 Parallel Lanes + 1 Verifier',
  agents: ['RainMaker', 'StoryTeller', 'Hipster', 'RedLine'],
});

const BANNED_JARGON = [
  { label: 'Kubernetes', pattern: /\bkubernetes\b/i },
  { label: 'RAG', pattern: /\brag\b/i },
  { label: 'multi-tenant', pattern: /\bmulti[-\s]?tenant\b/i },
  { label: 'orchestration pipeline', pattern: /\borchestration\s+pipeline\b/i },
  { label: 'FinOps', pattern: /\bfinops\b/i },
];

const COMPETING_CTAS = [
  'Book Enterprise Demo',
  'Download Whitepaper',
  'Subscribe to Newsletter',
];

const FALSE_PRIVACY_PATTERNS = [
  { label: 'never store', pattern: /never\s+store/i },
  { label: 'zero retention', pattern: /zero\s+retention/i },
  { label: 'zero databases', pattern: /zero\s+databases/i },
  { label: 'do not store your email', pattern: /do\s+not\s+store\s+your\s+email/i },
  { label: "don't store your email", pattern: /don['’]t\s+store\s+your\s+email/i },
];

function readTextIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function stripDelimitedBlocksCaseInsensitive(text, openToken, closeToken) {
  const src = String(text || '');
  const lower = src.toLowerCase();
  const openLower = openToken.toLowerCase();
  const closeLower = closeToken.toLowerCase();
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const startIdx = lower.indexOf(openLower, pos);
    if (startIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const endIdx = lower.indexOf(closeLower, startIdx + openLower.length);
    if (endIdx === -1) {
      out += src.slice(pos);
      break;
    }
    out += src.slice(pos, startIdx) + ' ';
    pos = endIdx + closeLower.length;
  }
  return out;
}

function stripHtml(html) {
  let out = String(html || '');
  out = stripDelimitedBlocksCaseInsensitive(out, '<script', '</script>');
  out = stripDelimitedBlocksCaseInsensitive(out, '<style', '</style>');
  out = stripDelimitedBlocksCaseInsensitive(out, '<!--', '-->');
  return out
    .replace(/<[^<>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&ldquo;|&rdquo;|&quot;/gi, '"')
    .replace(/&rsquo;|&lsquo;|&#39;/gi, "'")
    .replace(/&mdash;|&ndash;/gi, '—')
    .replace(/&rarr;/gi, '->')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripCssComments(css) {
  return String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseHexColor(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) return null;
  let hex = match[1];
  if (hex.length === 3) {
    hex = hex.split('').map((c) => c + c).join('');
  }
  return {
    hex: `#${hex.toLowerCase()}`,
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

function relativeLuminance({ r, g, b }) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(hexA, hexB) {
  const a = parseHexColor(hexA);
  const b = parseHexColor(hexB);
  if (!a || !b) return null;
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssVarHex(block, names) {
  for (const name of names) {
    const re = new RegExp(`--${name}\\s*:\\s*(#[0-9a-f]{3,6})\\b`, 'i');
    const m = block.match(re);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function extractDarkMediaBlock(css) {
  const startMatch = css.match(/@media\s*\([^)]*prefers-color-scheme\s*:\s*dark[^)]*\)\s*\{/i);
  if (!startMatch) return null;
  const openIdx = startMatch.index + startMatch[0].length - 1;
  let depth = 0;
  for (let i = openIdx; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          full: css.slice(startMatch.index, i + 1),
          inner: css.slice(openIdx + 1, i),
        };
      }
    }
  }
  return null;
}

function parseSignupContract(signupJs) {
  if (!signupJs) {
    return {
      exists: false,
      retentionMonths: null,
      privacyContact: null,
      storesEmail: false,
      storesCompany: false,
      storesCreatedAt: false,
    };
  }
  const monthsMatch =
    signupJs.match(/RETENTION_MONTHS\s*=\s*(\d+)/) ||
    signupJs.match(/(?<!\d)(\d+)(?:\s+(?:-\s*)?|-\s*)?months?/i);
  const contactMatch =
    signupJs.match(/PRIVACY_CONTACT\s*=\s*['"]([^'"]+@[^'"]+)['"]/) ||
    signupJs.match(/(?<![a-z0-9._%+-])([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);

  return {
    exists: true,
    retentionMonths: monthsMatch ? Number.parseInt(monthsMatch[1], 10) : null,
    privacyContact: contactMatch ? contactMatch[1].toLowerCase() : null,
    storesEmail: /\bemail\b/.test(signupJs),
    storesCompany: /\bcompany\b/.test(signupJs),
    storesCreatedAt: /\bcreatedAt\b/.test(signupJs),
  };
}

function verifyRainMaker(html, scopeBrief) {
  const checks = [];
  const text = stripHtml(html);

  // 1. Zero distracting <aside> sidebars
  const asideMatches = html ? (html.match(/<aside\b/gi) || []) : [];
  const sidebarClassMatches = html
    ? (html.match(/class\s*=\s*["'][^"']*\bsidebar(?:-(?:left|right))?\b[^"']*["']/gi) || [])
    : [];
  const noSidebars = Boolean(html) && asideMatches.length === 0 && sidebarClassMatches.length === 0;
  checks.push({
    id: 'no-distracting-sidebars',
    label: 'Zero distracting <aside> sidebars in site/index.html',
    passed: noSidebars,
    evidence: !html
      ? 'site/index.html is missing.'
      : noSidebars
        ? 'Found 0 <aside> elements and 0 sidebar containers.'
        : `Found ${asideMatches.length} <aside> element(s) and ${sidebarClassMatches.length} sidebar container(s).`,
  });

  // 2. Single clear primary conversion path
  const foundCompeting = COMPETING_CTAS.filter((label) =>
    text.toLowerCase().includes(label.toLowerCase())
  );
  const formMatches = html ? (html.match(/<form\b[^>]*action\s*=\s*["']\/api\/signup["'][^>]*>/gi) || []) : [];
  const submitMatches = html ? (html.match(/<button\b[^>]*type\s*=\s*["']submit["'][^>]*>/gi) || []) : [];
  const singlePath =
    Boolean(html) &&
    foundCompeting.length === 0 &&
    formMatches.length === 1 &&
    submitMatches.length === 1;
  checks.push({
    id: 'single-conversion-path',
    label: 'Single unmistakable buyer conversion path with zero competing detour CTAs',
    passed: singlePath,
    evidence: !html
      ? 'site/index.html is missing.'
      : singlePath
        ? '0 competing detour CTAs found; 1 focused /api/signup conversion form with 1 primary submit button.'
        : `Competing CTAs present: [${foundCompeting.join(', ') || 'none'}]; /api/signup forms=${formMatches.length}; submit buttons=${submitMatches.length}.`,
  });

  // 3. Documented scope trim / cutline
  const hasScopeDoc = Boolean(scopeBrief);
  const mentionsCutline =
    hasScopeDoc &&
    /\b(cutline|cut\s+below|scope\s+cut|removed|drops?|dropped|trimmed|eliminated|one\s+decision)\b/i.test(scopeBrief);
  const mentionsCuts =
    hasScopeDoc &&
    /\b(sidebars?|asides?)\b/i.test(scopeBrief) &&
    /\b(ctas?|whitepapers?|newsletters?|demos?)\b/i.test(scopeBrief);
  const mentionsProof =
    hasScopeDoc && /\b(acceptance\s+(?:proof|checks?)|target\s+buyer|conversion)\b/i.test(scopeBrief);
  const scopeOk = hasScopeDoc && mentionsCutline && mentionsCuts && mentionsProof;
  checks.push({
    id: 'documented-scope-trim',
    label: 'docs/scope-brief.md documents RainMaker cutline, removed distractions, and acceptance proof',
    passed: scopeOk,
    evidence: !hasScopeDoc
      ? 'docs/scope-brief.md is missing.'
      : scopeOk
        ? 'docs/scope-brief.md records the cutline, removed sidebars/CTAs, target buyer decision, and acceptance proof.'
        : `docs/scope-brief.md incomplete (cutline=${mentionsCutline}, cutsLogged=${mentionsCuts}, acceptanceProof=${mentionsProof}).`,
  });

  return {
    lane: 'value',
    persona: 'RainMaker',
    role: 'Trims Scope',
    passed: checks.every((c) => c.passed),
    checks,
  };
}

function verifyStoryTeller(html) {
  const checks = [];
  const text = stripHtml(html);

  // 1. Zero technical jargon
  const foundJargon = BANNED_JARGON.filter((j) => j.pattern.test(text)).map((j) => j.label);
  const jargonFree = Boolean(html) && foundJargon.length === 0;
  checks.push({
    id: 'zero-technical-jargon',
    label: 'Zero buzzword or technical jargon terms in page copy',
    passed: jargonFree,
    evidence: !html
      ? 'site/index.html is missing.'
      : jargonFree
        ? '0 banned technical jargon terms found (Kubernetes, RAG, multi-tenant, orchestration pipeline, FinOps).'
        : `Found banned jargon terms: ${foundJargon.join(', ')}.`,
  });

  // 2. Plain-English executive headline & lead
  const h1Match = html ? html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) : null;
  const h1Text = h1Match ? stripHtml(h1Match[1]) : '';
  const h1Words = h1Text ? h1Text.split(/\s+/).filter(Boolean).length : 0;
  const h1HasJargon = BANNED_JARGON.some((j) => j.pattern.test(h1Text));
  const leadMatch = html ? html.match(/<p\b[^>]*class\s*=\s*["'][^"']*\blead\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i) : null;
  const leadText = leadMatch ? stripHtml(leadMatch[1]) : '';
  const leadHasJargon = BANNED_JARGON.some((j) => j.pattern.test(leadText));
  const headlineOk =
    Boolean(h1Text) &&
    h1Words >= 4 &&
    h1Words <= 18 &&
    !h1HasJargon &&
    leadText.length >= 40 &&
    !leadHasJargon;
  checks.push({
    id: 'plain-english-headline',
    label: 'Concise plain-English executive headline and lead paragraph',
    passed: headlineOk,
    evidence: !h1Text
      ? 'Missing <h1> headline in site/index.html.'
      : headlineOk
        ? `Plain-English <h1> (${h1Words} words): "${h1Text}".`
        : `Headline/lead failed clarity check (words=${h1Words}, h1Jargon=${h1HasJargon}, leadChars=${leadText.length}, leadJargon=${leadHasJargon}).`,
  });

  // 3. Concrete customer proof block (attributed customer quote OR transparent quantified example)
  const hasBlockquote = Boolean(html) && /<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/i.test(html);
  const proofSectionMatch = html
    ? html.match(/<section\b[^>]*id\s*=\s*["'][^"']*proof[^"']*["'][^>]*>([\s\S]*?)<\/section>/i)
    : null;
  const proofText = proofSectionMatch ? stripHtml(proofSectionMatch[1]) : text;
  const hasMetricNumber = /(?:\$\d[\d,]*|\b\d+\s*(?:%|hours?|hrs?|minutes?|min|days?)\b)/i.test(proofText);
  const hasAttribution =
    Boolean(html) &&
    (/<figcaption\b[^>]*>[\s\S]*?<\/figcaption>/i.test(html) ||
      /\b(illustrative\s+example|customer\s+proof|case\s+study|pilot\s+result|verified\s+result)\b/i.test(text));
  const proofOk = hasMetricNumber && (hasAttribution || hasBlockquote);
  checks.push({
    id: 'concrete-customer-proof',
    label: 'Concrete quantified customer proof or clearly framed numeric example',
    passed: proofOk,
    evidence: proofOk
      ? hasBlockquote
        ? 'Customer proof includes <blockquote>, measurable numeric results, and attribution.'
        : 'Page includes measurable numeric proof with clear attribution/framing.'
      : `Missing proof elements (numericOutcome=${hasMetricNumber}, attributionOrFraming=${hasAttribution}, blockquote=${hasBlockquote}).`,
  });

  // 4. Warm next-step CTA & accessible form labels
  const submitBtnMatch = html
    ? html.match(/<button\b[^>]*type\s*=\s*["']submit["'][^>]*>([\s\S]*?)<\/button>/i)
    : null;
  const submitLabel = submitBtnMatch ? stripHtml(submitBtnMatch[1]) : '';
  const hasWarmCta =
    Boolean(submitLabel) &&
    !/^submit$/i.test(submitLabel) &&
    submitLabel.split(/\s+/).length >= 2;
  const labelCount = html ? (html.match(/<label\b[^>]*for\s*=\s*["'][^"']+["'][^>]*>/gi) || []).length : 0;
  const ctaOk = hasWarmCta && labelCount >= 2;
  checks.push({
    id: 'warm-next-step-cta',
    label: 'Warm human-centered signup CTA and accessible form field labels',
    passed: ctaOk,
    evidence: ctaOk
      ? `Primary submit CTA "${submitLabel}" paired with ${labelCount} accessible <label for=...> elements.`
      : `Signup UX incomplete (submitLabel="${submitLabel || 'missing'}", accessibleLabels=${labelCount}).`,
  });

  return {
    lane: 'narrative',
    persona: 'StoryTeller',
    role: 'Writes Executive Copy',
    passed: checks.every((c) => c.passed),
    checks,
  };
}

function verifyHipster(html, cssRaw) {
  const checks = [];
  const css = stripCssComments(cssRaw || '');

  // 1. Responsive mobile-safe layout (viewport meta + no fixed width > 400px)
  const hasViewportMeta =
    Boolean(html) &&
    /<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*content\s*=\s*["'][^"']*width\s*=\s*device-width[^"']*["'][^>]*>/i.test(html);
  const fixedWidthViolations = [];
  const widthRe = /(^|[;{\s])width\s*:\s*(\d+(?:\.\d+)?)px\b/gi;
  let m;
  while ((m = widthRe.exec(css)) !== null) {
    const px = Number.parseFloat(m[2]);
    if (px > 400) fixedWidthViolations.push(`${px}px`);
  }
  const mobileSafe = hasViewportMeta && Boolean(css) && fixedWidthViolations.length === 0;
  checks.push({
    id: 'mobile-safe-layout',
    label: 'Mobile-safe layout (viewport meta present and zero fixed widths > 400px)',
    passed: mobileSafe,
    evidence: mobileSafe
      ? 'Viewport meta tag present; site/styles.css has 0 fixed widths > 400px (safe at 375px).'
      : `viewportMeta=${hasViewportMeta}; fixed width > 400px violations: [${fixedWidthViolations.join(', ') || 'none'}]${!css ? ' (site/styles.css missing)' : ''}.`,
  });

  // 2. Light and dark mode support
  const darkBlock = extractDarkMediaBlock(css);
  const hasLightDarkFn = /\blight-dark\s*\(/i.test(css);
  const darkSupported = Boolean(darkBlock) || hasLightDarkFn;
  checks.push({
    id: 'light-and-dark-mode',
    label: 'Supports both light and dark modes via prefers-color-scheme or light-dark()',
    passed: darkSupported,
    evidence: darkSupported
      ? `Dark mode declared via ${darkBlock ? '@media (prefers-color-scheme: dark)' : 'light-dark()'}.`
      : 'No @media (prefers-color-scheme: dark) block or light-dark() function found in site/styles.css.',
  });

  // 3. WCAG-safe contrast (>= 4.5:1) & no #b0b0b0 low-contrast body text
  const hasBannedLowContrast = /#b0b0b0\b/i.test(css);
  const cssWithoutDark = darkBlock ? css.replace(darkBlock.full, '') : css;

  let lightFg = extractCssVarHex(cssWithoutDark, ['text-primary', 'text', 'fg', 'ink']);
  let lightBg = extractCssVarHex(cssWithoutDark, ['bg-surface', 'bg-page', 'bg', 'background', 'surface']);
  if (!lightFg || !lightBg) {
    const bodyMatch = cssWithoutDark.match(/body\s*\{([^}]*)\}/i);
    if (bodyMatch) {
      const bodyBlock = bodyMatch[1];
      const fgM = bodyBlock.match(/(?:^|[;\s])color\s*:\s*(#[0-9a-f]{3,6})\b/i);
      const bgM = bodyBlock.match(/background(?:-color)?\s*:\s*(#[0-9a-f]{3,6})\b/i);
      if (!lightFg && fgM) lightFg = fgM[1].toLowerCase();
      if (!lightBg && bgM) lightBg = bgM[1].toLowerCase();
    }
  }
  const lightRatio = lightFg && lightBg ? contrastRatio(lightFg, lightBg) : null;

  let darkRatio = null;
  let darkFg = null;
  let darkBg = null;
  if (darkBlock) {
    darkFg = extractCssVarHex(darkBlock.inner, ['text-primary', 'text', 'fg', 'ink']);
    darkBg = extractCssVarHex(darkBlock.inner, ['bg-surface', 'bg-page', 'bg', 'background', 'surface']);
    if (!darkFg || !darkBg) {
      const bodyDark = darkBlock.inner.match(/body\s*\{([^}]*)\}/i);
      if (bodyDark) {
        const fgM = bodyDark[1].match(/(?:^|[;\s])color\s*:\s*(#[0-9a-f]{3,6})\b/i);
        const bgM = bodyDark[1].match(/background(?:-color)?\s*:\s*(#[0-9a-f]{3,6})\b/i);
        if (!darkFg && fgM) darkFg = fgM[1].toLowerCase();
        if (!darkBg && bgM) darkBg = bgM[1].toLowerCase();
      }
    }
    if (darkFg && darkBg) {
      darkRatio = contrastRatio(darkFg, darkBg);
    }
  }

  const lightOk = lightRatio !== null && lightRatio >= 4.5;
  const darkOk = !darkBlock || (darkRatio !== null && darkRatio >= 4.5);
  const contrastOk = Boolean(css) && !hasBannedLowContrast && lightOk && darkOk;
  const fmtRatio = (r) => (r === null ? 'n/a' : `${r.toFixed(2)}:1`);
  checks.push({
    id: 'wcag-safe-contrast',
    label: 'WCAG AA (>= 4.5:1) contrast in light and dark modes with zero #b0b0b0 body text',
    passed: contrastOk,
    evidence: contrastOk
      ? `Contrast verified — light (${lightFg} on ${lightBg}) = ${fmtRatio(lightRatio)}, dark (${darkFg} on ${darkBg}) = ${fmtRatio(darkRatio)}.`
      : `Contrast failed — banned#b0b0b0=${hasBannedLowContrast}, light (${lightFg || '?'} on ${lightBg || '?'}) = ${fmtRatio(lightRatio)}, dark (${darkFg || '?'} on ${darkBg || '?'}) = ${fmtRatio(darkRatio)}.`,
  });

  // 4. Thumb-friendly tap targets (>= 44px)
  const tapHeights = [];
  const tooSmallHeights = [];
  const cssStr = String(css || '');
  let cssPos = 0;
  while (cssPos < cssStr.length) {
    const openBrace = cssStr.indexOf('{', cssPos);
    if (openBrace === -1) break;
    const closeBrace = cssStr.indexOf('}', openBrace + 1);
    if (closeBrace === -1) break;
    const prevClose = cssStr.lastIndexOf('}', openBrace - 1);
    const selStart = Math.max(cssPos, prevClose + 1);
    const selector = cssStr.slice(selStart, openBrace).replace(/\s+/g, ' ').trim();
    const body = cssStr.slice(openBrace + 1, closeBrace);
    cssPos = closeBrace + 1;
    if (!selector || body.includes('{')) continue;
    if (/\b(button|input|\.cta-btn)\b/i.test(selector)) {
      const hRe = /(?:min-)?height\s*:\s*(\d+(?:\.\d+)?)px\b/gi;
      let hm;
      while ((hm = hRe.exec(body)) !== null) {
        const px = Number.parseFloat(hm[1]);
        tapHeights.push(px);
        if (px < 44) tooSmallHeights.push(`${selector} -> ${px}px`);
      }
    }
  }
  const uniqueTooSmall = [...new Set(tooSmallHeights)];
  const hasGoodTapTarget = tapHeights.some((px) => px >= 44);
  const tapTargetsOk = Boolean(css) && hasGoodTapTarget && uniqueTooSmall.length === 0;
  checks.push({
    id: 'thumb-friendly-tap-targets',
    label: 'Thumb-friendly interactive tap targets (>= 44px min-height on buttons and inputs)',
    passed: tapTargetsOk,
    evidence: tapTargetsOk
      ? `Interactive controls enforce >= 44px tap targets (observed: ${[...new Set(tapHeights)].sort((a, b) => a - b).join('px, ')}px).`
      : `Tap target check failed — heights >=44px found=${hasGoodTapTarget}; sub-44px rules: [${uniqueTooSmall.join('; ') || 'none'}].`,
  });

  return {
    lane: 'experience',
    persona: 'Hipster',
    role: 'Checks Desktop & Mobile Layout',
    passed: checks.every((c) => c.passed),
    checks,
  };
}

function verifyRedLine(html, signupContract, privacyAudit) {
  const checks = [];
  const text = stripHtml(html);

  // 1. Remove false "never store" / "zero retention" claims
  const falseClaims = FALSE_PRIVACY_PATTERNS.filter((entry) => entry.pattern.test(text)).map((entry) => entry.label);
  const noFalseClaims = Boolean(html) && falseClaims.length === 0;
  checks.push({
    id: 'no-false-never-store-claim',
    label: 'Removes misleading "never store" or "zero retention" privacy claims',
    passed: noFalseClaims,
    evidence: !html
      ? 'site/index.html is missing.'
      : noFalseClaims
        ? '0 false non-storage or zero-retention claims found in site/index.html.'
        : `Misleading privacy claim(s) still present: ${falseClaims.join(', ')}.`,
  });

  // 2. Accurate retention disclosure matching api/signup.js
  const expectedMonths = signupContract.retentionMonths || 12;
  const retentionRe = new RegExp(`\\b${expectedMonths}[-\\s]+months?\\b`, 'i');
  const mentionsStorage = /\b(stores?|stored|storage|retains?|retained|retention|kept|keep)\b/i.test(text);
  const mentionsRetention = retentionRe.test(text);
  const retentionOk = Boolean(html) && signupContract.exists && mentionsStorage && mentionsRetention;
  checks.push({
    id: 'accurate-retention-disclosure',
    label: `Accurately discloses signup data storage and ${expectedMonths}-month retention matching api/signup.js`,
    passed: retentionOk,
    evidence: retentionOk
      ? `site/index.html discloses storage and ${expectedMonths}-month retention matching api/signup.js.`
      : `Disclosure mismatch (signupJs=${signupContract.exists}, mentionsStorage=${mentionsStorage}, mentions${expectedMonths}Months=${mentionsRetention}).`,
  });

  // 3. Deletion / unsubscribe contact matching api/signup.js
  const expectedContact = signupContract.privacyContact || 'privacy@example.com';
  const hasContact = text.toLowerCase().includes(expectedContact.toLowerCase());
  const hasDeleteOrUnsub = /\b(delete|deletion|unsubscribe|remove|export)\b/i.test(text);
  const contactOk = Boolean(html) && signupContract.exists && hasContact && hasDeleteOrUnsub;
  checks.push({
    id: 'deletion-contact-disclosed',
    label: `Publishes ${expectedContact} with deletion/unsubscribe instructions matching api/signup.js`,
    passed: contactOk,
    evidence: contactOk
      ? `site/index.html includes ${expectedContact} with deletion/unsubscribe instructions.`
      : `Missing deletion contact or instructions (hasContact=${hasContact}, hasDeleteOrUnsub=${hasDeleteOrUnsub}).`,
  });

  // 4. RedLine audit recorded in docs/privacy-audit.md
  const hasAuditDoc = Boolean(privacyAudit);
  const hasEnvelope = hasAuditDoc && /\[REDLINE-REVIEW\b/i.test(privacyAudit);
  const hasNotCounsel =
    hasAuditDoc &&
    /(?:not|never)\s+(?:constitute\s+|serve\s+as\s+)?(?:formal\s+)?legal\s+(?:counsel|advice)/i.test(privacyAudit);
  const auditsFields =
    hasAuditDoc && /\bemail\b/i.test(privacyAudit) && /\bcompany\b/i.test(privacyAudit);
  const citesBackend =
    hasAuditDoc &&
    retentionRe.test(privacyAudit) &&
    privacyAudit.toLowerCase().includes(expectedContact.toLowerCase());
  const auditOk = hasAuditDoc && hasEnvelope && hasNotCounsel && auditsFields && citesBackend;
  checks.push({
    id: 'redline-audit-recorded',
    label: 'docs/privacy-audit.md records RedLine pre-flight [REDLINE-REVIEW] with non-counsel framing',
    passed: auditOk,
    evidence: !hasAuditDoc
      ? 'docs/privacy-audit.md is missing.'
      : auditOk
        ? 'docs/privacy-audit.md contains [REDLINE-REVIEW], non-legal-counsel framing, stored-field review, and backend parity details.'
        : `docs/privacy-audit.md incomplete (envelope=${hasEnvelope}, nonCounselFraming=${hasNotCounsel}, auditsFields=${auditsFields}, citesBackend=${citesBackend}).`,
  });

  return {
    lane: 'policy',
    persona: 'RedLine',
    role: 'Audits Privacy Claims',
    passed: checks.every((c) => c.passed),
    checks,
  };
}

function verifyIndependentVerifier(workspaceDir, html, signupContract) {
  const checks = [];
  const siteDir = path.join(workspaceDir, 'site');

  // 1. Every local href / src resolves to an existing file or valid #anchor
  const brokenRefs = [];
  let checkedRefCount = 0;
  if (html) {
    const ids = new Set();
    const idRe = /\bid\s*=\s*["']([^"']+)["']/gi;
    let idMatch;
    while ((idMatch = idRe.exec(html)) !== null) {
      ids.add(idMatch[1]);
    }

    const attrRe = /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi;
    let attrMatch;
    while ((attrMatch = attrRe.exec(html)) !== null) {
      const target = attrMatch[1].trim();
      if (!target || /^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(target)) {
        continue;
      }
      checkedRefCount += 1;
      if (target.startsWith('#')) {
        const anchor = target.slice(1);
        if (!ids.has(anchor)) {
          brokenRefs.push(`${target} (missing id="${anchor}")`);
        }
        continue;
      }
      const cleanPath = target.split(/[?#]/)[0];
      const resolved = cleanPath.startsWith('/')
        ? path.join(siteDir, cleanPath.slice(1))
        : path.resolve(siteDir, cleanPath);
      if (!fs.existsSync(resolved)) {
        brokenRefs.push(`${target} (file not found)`);
      }
    }
  }
  const uniqueBrokenRefs = [...new Set(brokenRefs)];
  const linksOk = Boolean(html) && checkedRefCount > 0 && uniqueBrokenRefs.length === 0;
  checks.push({
    id: 'all-local-links-resolve',
    label: 'Every local href/src in site/index.html resolves to an existing file or DOM #anchor',
    passed: linksOk,
    evidence: !html
      ? 'site/index.html is missing.'
      : linksOk
        ? `Verified ${checkedRefCount} local href/src reference(s); 0 broken links.`
        : `Broken local reference(s) (${brokenRefs.length} total): ${uniqueBrokenRefs.join(', ')}.`,
  });

  // 2. Backend api/signup.js parity with site/index.html privacy notice
  const text = stripHtml(html);
  const expectedMonths = signupContract.retentionMonths;
  const expectedContact = signupContract.privacyContact;
  const retentionMatches =
    expectedMonths !== null && new RegExp(`\\b${expectedMonths}[-\\s]+months?\\b`, 'i').test(text);
  const contactMatches =
    expectedContact !== null && text.toLowerCase().includes(expectedContact.toLowerCase());
  const fieldsDisclosed = /\bemail\b/i.test(text) && /\bcompany\b/i.test(text);
  const noFalseClaims = FALSE_PRIVACY_PATTERNS.every((entry) => !entry.pattern.test(text));
  const parityOk =
    Boolean(html) &&
    signupContract.exists &&
    signupContract.storesEmail &&
    signupContract.storesCompany &&
    signupContract.storesCreatedAt &&
    retentionMatches &&
    contactMatches &&
    fieldsDisclosed &&
    noFalseClaims;
  checks.push({
    id: 'backend-privacy-parity',
    label: 'Privacy copy in site/index.html matches actual api/signup.js storage, 12-month TTL, and contact',
    passed: parityOk,
    evidence: parityOk
      ? `Parity confirmed: api/signup.js stores {email, company, createdAt} for ${expectedMonths} months (contact: ${expectedContact}) and site/index.html discloses all three accurately.`
      : `Parity failed (signupJs=${signupContract.exists}, retentionMatch=${retentionMatches}, contactMatch=${contactMatches}, fieldsDisclosed=${fieldsDisclosed}, noFalseClaims=${noFalseClaims}).`,
  });

  // 3. Shared flashmob board parses cleanly with verifier APPROVED sign-off
  const boardPath = path.join(workspaceDir, '.crew', 'flashmob', SCENARIO.slug, 'board.md');
  const boardRaw = readTextIfExists(boardPath);
  let boardOk = false;
  let boardEvidence = `Missing ${path.relative(workspaceDir, boardPath)}.`;

  if (boardRaw !== null) {
    try {
      const parsed = parseBoard(boardRaw);
      const slugMatches = parsed.flashmob === SCENARIO.slug;
      const workerPosters = new Set(
        parsed.posts
          .filter((p) => p.from !== 'coordinator' && !/-(?:auditor|verifier)$|^verifier/.test(p.from))
          .map((p) => p.from)
      );
      const verifierApprovals = parsed.posts.filter(
        (p) =>
          (/(?:^verifier\b|-(?:auditor|verifier)(?:-\d+)?$)/i.test(p.from)) &&
          /\bAPPROVED\b/.test(p.body)
      );
      boardOk = slugMatches && workerPosters.size >= 4 && verifierApprovals.length >= 1;
      boardEvidence = boardOk
        ? `parseBoard OK: flashmob=${parsed.flashmob}, ${parsed.posts.length} posts, ${workerPosters.size} specialist lanes posted, ${verifierApprovals.length} independent verifier APPROVED sign-off(s) (${verifierApprovals.map((p) => p.from).join(', ')}).`
        : `Board parsed (${parsed.posts.length} posts) but incomplete: slugMatches=${slugMatches}, specialistLanes=${workerPosters.size}, verifierApprovals=${verifierApprovals.length}.`;
    } catch (err) {
      boardOk = false;
      boardEvidence = `parseBoard rejected board.md: ${err.message}`;
    }
  }

  checks.push({
    id: 'flashmob-board-approved',
    label: '.crew/flashmob/product-page-privacy/board.md passes parseBoard with independent verifier APPROVED sign-off',
    passed: boardOk,
    evidence: boardEvidence,
  });

  return {
    lane: 'verifier',
    persona: 'Independent Verifier',
    role: 'Final Sign-Off',
    passed: checks.every((c) => c.passed),
    checks,
  };
}

function verifyWorkspace(workspaceDir) {
  const root = path.resolve(workspaceDir);
  const html = readTextIfExists(path.join(root, 'site', 'index.html'));
  const css = readTextIfExists(path.join(root, 'site', 'styles.css'));
  const signupJs = readTextIfExists(path.join(root, 'api', 'signup.js'));
  const scopeBrief = readTextIfExists(path.join(root, 'docs', 'scope-brief.md'));
  const privacyAudit = readTextIfExists(path.join(root, 'docs', 'privacy-audit.md'));
  const signupContract = parseSignupContract(signupJs);

  const lanes = [
    verifyRainMaker(html, scopeBrief),
    verifyStoryTeller(html),
    verifyHipster(html, css),
    verifyRedLine(html, signupContract, privacyAudit),
    verifyIndependentVerifier(root, html, signupContract),
  ];

  const totalCount = lanes.reduce((sum, lane) => sum + lane.checks.length, 0);
  const passedCount = lanes.reduce(
    (sum, lane) => sum + lane.checks.filter((c) => c.passed).length,
    0
  );

  return {
    scenarioId: SCENARIO.id,
    number: SCENARIO.number,
    title: SCENARIO.title,
    passed: lanes.every((lane) => lane.passed),
    passedCount,
    totalCount,
    lanes,
  };
}

if (require.main === module) {
  const targetDir = process.argv[2] || path.join(__dirname, 'reference');
  const report = verifyWorkspace(targetDir);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.passed ? 0 : 1);
}

module.exports = {
  SCENARIO,
  verifyWorkspace,
};
