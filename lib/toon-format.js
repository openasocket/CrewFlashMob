'use strict';
/**
 * Zero-Dependency Encode-Only TOON (Token-Oriented Object Notation) Serializer
 * & Axis A Payload Capper (`lib/toon-format.js`).
 *
 * Implements `docs/TOON-FORMAT-CONTRACT.md`:
 *   - Deterministic, spec-compliant (`toon-format/toon` parity), encode-only
 *     TOON serialization for structured tabular data fed INTO LLM context.
 *   - Uniform primitive-object arrays collapse to `key[N]{col1,col2}:` headers
 *     + delimiter-separated rows (~35-55% UTF-8 byte & token reduction vs JSON).
 *   - Non-uniform, single-row (below `minTabularRows`), or nested arrays fall
 *     back losslessly to YAML-style list items (`key[N]:\n  - ...`).
 *   - Strictly O(N) single-pass character-code quoting, escaping, control-byte
 *     stripping, lone-surrogate replacement, and two-pass HTML board-marker
 *     neutralization (zero external dependencies, zero backtracking regexes).
 *   - 3-stage structural `capToonPayload()` enforcing Axis A `<= 8192` UTF-8 B
 *     without ever slicing mid-line or leaving stale `[N]` counts.
 *
 * Pure Node.js >= 18 stdlib only.
 */

const MAX_TOON_OUTPUT_BYTES = 8192; // Mirrors MAX_CLI_JSON_BYTES (Axis A; docs/LIMITS-AND-CAPS.md)
const DEFAULT_FEED_TOON_MAX_BYTES = 4096; // Mirrors DEFAULT_FEED_MAX_BYTES (Axis A; lib/board-feed.js)
const MAX_TOON_DEPTH = 16;
const MIN_CAP_TOON_BYTES = 64;
const MAX_INDENT_SPACES = 8;

const VALID_OUTPUT_FORMATS = Object.freeze(['json', 'toon']);
const VALID_OUTPUT_FORMAT_SET = new Set(VALID_OUTPUT_FORMATS);

const VALID_TOON_DELIMITERS = Object.freeze([',', '\t', '|']);
const VALID_DELIMITER_SET = new Set(VALID_TOON_DELIMITERS);

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RESERVED_SCALAR_LITERALS = new Set([
  'true',
  'false',
  'null',
  'NaN',
  'Infinity',
  '-Infinity',
  '+Infinity',
]);

const CORE_ENVELOPE_IDENTITY_KEYS = Object.freeze([
  'schema',
  'schemaVersion',
  'ok',
  'name',
  'stage',
  'slice',
  'handle',
  'id',
]);

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const HTML_COMMENT_OPEN = '<!' + '--';
const HTML_COMMENT_CLOSE = '--' + '>';
const HTML_COMMENT_OPEN_SAFE = '<!- -';
const HTML_COMMENT_CLOSE_SAFE = '- ->';

const DEFAULT_TOON_OPTIONS = Object.freeze({
  indent: 2,
  delimiter: ',',
  safeBoardMarkers: true,
  maxDepth: MAX_TOON_DEPTH,
  minTabularRows: 2,
});

class ToonFormatError extends Error {
  constructor(code, message, details = {}) {
    const strMsg = String(message || '');
    super(strMsg.startsWith(`[${code}]`) ? strMsg : `[${code}] ${strMsg}`);
    this.name = 'ToonFormatError';
    this.code = code;
    this.details = details;
  }
}

function validateMinTabularRowsOption(raw) {
  const val = raw === undefined ? 2 : raw;
  if (!Number.isInteger(val) || val < 1) {
    throw new ToonFormatError(
      'INVALID_MIN_TABULAR_ROWS',
      `minTabularRows must be an integer >= 1, got '${String(val)}'`
    );
  }
  return val;
}

function normalizeToonOptions(rawOptions) {
  if (rawOptions === undefined || rawOptions === null) return DEFAULT_TOON_OPTIONS;
  if (typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    throw new ToonFormatError('INVALID_OPTIONS', 'TOON options must be a plain object');
  }
  const indent = rawOptions.indent === undefined ? 2 : rawOptions.indent;
  if (!Number.isInteger(indent) || indent < 1 || indent > MAX_INDENT_SPACES) {
    throw new ToonFormatError(
      'INVALID_INDENT',
      `indent must be an integer between 1 and ${MAX_INDENT_SPACES}, got '${String(indent)}'`
    );
  }
  const delimiter = rawOptions.delimiter === undefined ? ',' : rawOptions.delimiter;
  if (typeof delimiter !== 'string' || !VALID_DELIMITER_SET.has(delimiter)) {
    throw new ToonFormatError(
      'INVALID_DELIMITER',
      `delimiter must be one of ',', '\\t', or '|', got '${String(delimiter)}'`
    );
  }
  const safeBoardMarkers =
    rawOptions.safeBoardMarkers === undefined ? true : rawOptions.safeBoardMarkers;
  if (typeof safeBoardMarkers !== 'boolean') {
    throw new ToonFormatError('INVALID_OPTIONS', 'safeBoardMarkers must be a boolean');
  }
  const maxDepth = rawOptions.maxDepth === undefined ? MAX_TOON_DEPTH : rawOptions.maxDepth;
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new ToonFormatError('INVALID_MAX_DEPTH', `maxDepth must be a positive integer, got '${String(maxDepth)}'`);
  }
  if (maxDepth > MAX_TOON_DEPTH) {
    throw new ToonFormatError(
      'MAX_DEPTH_EXCEEDED',
      `maxDepth (${maxDepth}) exceeds hard limit MAX_TOON_DEPTH (${MAX_TOON_DEPTH})`
    );
  }
  const minTabularRows = validateMinTabularRowsOption(rawOptions.minTabularRows);
  return { indent, delimiter, safeBoardMarkers, maxDepth, minTabularRows };
}

function isWhitespaceCodeUnit(code) {
  if (code <= 0x20 || code === 0xa0) return true;
  if (code < 0x1680) return false;
  return (
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isBidiOverrideCodeUnit(code) {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function isDisallowedControlByte(code) {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || isBidiOverrideCodeUnit(code);
}

function hasControlOrLoneSurrogate(s) {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if ((code >= 0xdc00 && code <= 0xdfff) || isDisallowedControlByte(code)) {
      return true;
    }
  }
  return false;
}

function stripControlsAndSurrogatesLinear(s) {
  const chunks = [];
  let chunkStart = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        if (i > chunkStart) chunks.push(s.slice(chunkStart, i));
        chunks.push('\ufffd');
        chunkStart = i + 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > chunkStart) chunks.push(s.slice(chunkStart, i));
      chunks.push('\ufffd');
      chunkStart = i + 1;
    } else if (isDisallowedControlByte(code)) {
      if (i > chunkStart) chunks.push(s.slice(chunkStart, i));
      chunkStart = i + 1;
    }
  }
  if (chunkStart < s.length) chunks.push(s.slice(chunkStart));
  return chunks.join('');
}

function sanitizeToonString(raw, safeBoardMarkers = true) {
  const s = String(raw);
  let clean = hasControlOrLoneSurrogate(s) ? stripControlsAndSurrogatesLinear(s) : s;
  if (safeBoardMarkers) {
    if (clean.indexOf(HTML_COMMENT_OPEN) !== -1) {
      clean = clean.replaceAll(HTML_COMMENT_OPEN, HTML_COMMENT_OPEN_SAFE);
    }
    if (clean.indexOf(HTML_COMMENT_CLOSE) !== -1) {
      clean = clean.replaceAll(HTML_COMMENT_CLOSE, HTML_COMMENT_CLOSE_SAFE);
    }
  }
  return clean;
}

function isNumericLikeStringLinear(s) {
  const len = s.length;
  if (len === 0) return false;
  const first = s.charCodeAt(0);
  const start = first === 43 || first === 45 ? 1 : 0;
  if (start >= len) return false;
  const cStart = s.charCodeAt(start);
  const startsWithDigit = cStart >= 48 && cStart <= 57;
  const startsWithDotDigit =
    cStart === 46 && start + 1 < len && s.charCodeAt(start + 1) >= 48 && s.charCodeAt(start + 1) <= 57;
  if (!startsWithDigit && !startsWithDotDigit) return false;

  for (let i = start; i < len; i += 1) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 70) ||
      (c >= 97 && c <= 102) ||
      c === 46 ||
      c === 95 ||
      c === 120 ||
      c === 88 ||
      c === 111 ||
      c === 79 ||
      c === 98 ||
      c === 66 ||
      c === 43 ||
      c === 45;
    if (!ok) return false;
  }
  return true;
}

function isUnquotedKeyLinear(s) {
  const len = s.length;
  if (len === 0) return false;
  const c0 = s.charCodeAt(0);
  if (!((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95)) return false;
  for (let i = 1; i < len; i += 1) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 95 ||
      c === 46;
    if (!ok) return false;
  }
  return true;
}

function quoteAndEscapeLinear(s) {
  const chunks = ['"'];
  let chunkStart = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    let esc = null;
    if (c === 92) esc = '\\\\';
    else if (c === 34) esc = '\\"';
    else if (c === 10) esc = '\\n';
    else if (c === 13) esc = '\\r';
    else if (c === 9) esc = '\\t';
    else if (c === 0x2028) esc = '\\u2028';
    else if (c === 0x2029) esc = '\\u2029';
    if (esc !== null) {
      if (i > chunkStart) chunks.push(s.slice(chunkStart, i));
      chunks.push(esc);
      chunkStart = i + 1;
    }
  }
  if (chunkStart < s.length) chunks.push(s.slice(chunkStart));
  chunks.push('"');
  return chunks.join('');
}

function needsScalarQuotingLinear(s, delimiterCode) {
  const len = s.length;
  if (len === 0) return true;
  const first = s.charCodeAt(0);
  if (isWhitespaceCodeUnit(first) || isWhitespaceCodeUnit(s.charCodeAt(len - 1))) return true;
  if (first === 45 || first === 35) return true;
  if (RESERVED_SCALAR_LITERALS.has(s) || isNumericLikeStringLinear(s)) return true;

  for (let i = 0; i < len; i += 1) {
    const c = s.charCodeAt(i);
    if (
      c === delimiterCode ||
      c === 58 ||
      c === 34 ||
      c === 92 ||
      c === 91 ||
      c === 93 ||
      c === 123 ||
      c === 125 ||
      c === 10 ||
      c === 13 ||
      c === 9 ||
      c === 0x2028 ||
      c === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function formatToonKey(rawKey, safeBoardMarkers) {
  const clean = sanitizeToonString(rawKey, safeBoardMarkers);
  return isUnquotedKeyLinear(clean) ? clean : quoteAndEscapeLinear(clean);
}

function formatToonStringScalar(rawStr, delimiterCode, safeBoardMarkers) {
  const clean = sanitizeToonString(rawStr, safeBoardMarkers);
  return needsScalarQuotingLinear(clean, delimiterCode) ? quoteAndEscapeLinear(clean) : clean;
}

function classifyPrimitiveOrBoxed(raw) {
  if (raw === null) return { kind: 'primitive', value: null };
  const t = typeof raw;
  if (t === 'boolean' || t === 'string') return { kind: 'primitive', value: raw };
  if (t === 'number') {
    if (!Number.isFinite(raw)) return { kind: 'primitive', value: null };
    return { kind: 'primitive', value: Object.is(raw, -0) ? 0 : raw };
  }
  if (t === 'bigint') {
    const v = raw >= MIN_SAFE_BIGINT && raw <= MAX_SAFE_BIGINT ? Number(raw) : raw.toString();
    return { kind: 'primitive', value: v };
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol') {
    return { kind: 'omit', value: null };
  }
  if (raw instanceof String) return { kind: 'primitive', value: String(raw) };
  if (raw instanceof Number) return classifyPrimitiveOrBoxed(Number(raw));
  if (raw instanceof Boolean) return { kind: 'primitive', value: raw.valueOf() };
  return null;
}

function isPlainObjectPrototype(obj) {
  const proto = Object.getPrototypeOf(obj);
  return proto === null || proto === Object.prototype;
}

function classifyValueNode(raw, ancestors) {
  const direct = classifyPrimitiveOrBoxed(raw);
  if (direct !== null) return direct;
  if (ancestors && ancestors.has(raw)) {
    throw new ToonFormatError('CIRCULAR_REFERENCE', 'Circular reference detected during TOON encoding');
  }

  let current = raw;
  let outerRef = null;
  if (typeof current.toJSON === 'function') {
    let converted;
    if (ancestors) ancestors.add(raw);
    try {
      converted = current.toJSON();
    } finally {
      if (ancestors) ancestors.delete(raw);
    }
    if (converted !== raw) {
      const convDirect = classifyPrimitiveOrBoxed(converted);
      if (convDirect !== null) return convDirect;
      if (ancestors && ancestors.has(converted)) {
        throw new ToonFormatError('CIRCULAR_REFERENCE', 'Circular reference detected via toJSON()');
      }
      outerRef = raw;
      current = converted;
    }
  }

  if (Array.isArray(current)) return { kind: 'array', value: current, outerRef };
  return { kind: 'object', value: current, outerRef, isPlain: isPlainObjectPrototype(current) };
}

function formatNormalizedPrimitive(val, delimiterCode, safeBoardMarkers) {
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') return String(val);
  return formatToonStringScalar(val, delimiterCode, safeBoardMarkers);
}

function inspectSingleTabularRow(elNode, rowIndex, columns, colLookup, ancestors, safeBoardMarkers) {
  const obj = elNode.value;
  if (ancestors && (ancestors.has(obj) || (elNode.outerRef && ancestors.has(elNode.outerRef)))) {
    throw new ToonFormatError('CIRCULAR_REFERENCE', 'Circular reference detected inside array row');
  }
  if (ancestors) {
    ancestors.add(obj);
    if (elNode.outerRef) ancestors.add(elNode.outerRef);
  }
  try {
    const rawKeys = Object.keys(obj);
    const rowMap = Object.create(null);
    let count = 0;
    for (let k = 0; k < rawKeys.length; k += 1) {
      const rawKey = rawKeys[k];
      const cleanKey = sanitizeToonString(rawKey, safeBoardMarkers);
      if (FORBIDDEN_PROTO_KEYS.has(cleanKey)) continue;
      const fNode = classifyValueNode(obj[rawKey], ancestors);
      if (fNode.kind === 'omit') continue;
      if (fNode.kind !== 'primitive' || Object.hasOwn(rowMap, cleanKey)) return null;
      if (rowIndex === 0) {
        columns.push(cleanKey);
        colLookup[cleanKey] = true;
      } else if (!Object.hasOwn(colLookup, cleanKey)) {
        return null;
      }
      rowMap[cleanKey] = fNode.value;
      count += 1;
    }
    if ((rowIndex === 0 && columns.length === 0) || (rowIndex > 0 && count !== columns.length)) {
      return null;
    }
    return rowMap;
  } finally {
    if (ancestors) {
      if (elNode.outerRef) ancestors.delete(elNode.outerRef);
      ancestors.delete(obj);
    }
  }
}

function extractUniformTabularRows(elementNodes, ancestors, safeBoardMarkers = true) {
  const columns = [];
  const colLookup = Object.create(null);
  const rows = new Array(elementNodes.length);
  for (let i = 0; i < elementNodes.length; i += 1) {
    const rowMap = inspectSingleTabularRow(
      elementNodes[i], i, columns, colLookup, ancestors, safeBoardMarkers
    );
    if (rowMap === null) return null;
    rows[i] = rowMap;
  }
  return { columns, rows };
}

function isUniformPrimitiveObjectArray(arr, options) {
  if (options !== undefined && options !== null && (typeof options !== 'object' || Array.isArray(options))) {
    throw new ToonFormatError('INVALID_OPTIONS', 'options must be a plain object');
  }
  const minTabularRows = validateMinTabularRowsOption(options && options.minTabularRows);
  const safeBoardMarkers =
    options && options.safeBoardMarkers !== undefined ? options.safeBoardMarkers : true;
  if (typeof safeBoardMarkers !== 'boolean') {
    throw new ToonFormatError('INVALID_OPTIONS', 'safeBoardMarkers must be a boolean');
  }
  if (!Array.isArray(arr) || arr.length < minTabularRows) {
    return { uniform: false, columns: [] };
  }
  const elementNodes = new Array(arr.length);
  for (let i = 0; i < arr.length; i += 1) {
    const node = classifyValueNode(arr[i], null);
    if (node.kind !== 'object' || !node.isPlain) return { uniform: false, columns: [] };
    elementNodes[i] = node;
  }
  const extracted = extractUniformTabularRows(elementNodes, null, safeBoardMarkers);
  if (extracted === null) return { uniform: false, columns: [] };
  return { uniform: true, columns: extracted.columns };
}

function extractObjectEntries(obj, ancestors, safeBoardMarkers = true) {
  const keys = Object.keys(obj);
  const entries = [];
  for (let i = 0; i < keys.length; i += 1) {
    const rawKey = keys[i];
    const cleanKey = sanitizeToonString(rawKey, safeBoardMarkers);
    if (FORBIDDEN_PROTO_KEYS.has(cleanKey)) continue;
    const childNode = classifyValueNode(obj[rawKey], ancestors);
    if (childNode.kind === 'omit') continue;
    entries.push([cleanKey, childNode]);
  }
  return entries;
}

function classifyArrayElements(arr, opts, depth, ancestors) {
  const len = arr.length;
  if (len === 0) return { form: 'empty', elements: [], columns: [] };
  if (depth + 1 > opts.maxDepth) {
    throw new ToonFormatError(
      'MAX_DEPTH_EXCEEDED',
      `TOON nesting depth (${depth + 1}) exceeds maxDepth (${opts.maxDepth})`
    );
  }
  const elements = new Array(len);
  let allPrimitives = true;
  let allPlainObjects = len >= opts.minTabularRows;
  for (let i = 0; i < len; i += 1) {
    const rawNode = classifyValueNode(arr[i], ancestors);
    const node = rawNode.kind === 'omit' ? { kind: 'primitive', value: null } : rawNode;
    elements[i] = node;
    if (node.kind !== 'primitive') allPrimitives = false;
    if (node.kind !== 'object' || !node.isPlain) allPlainObjects = false;
  }
  if (allPrimitives) return { form: 'primitive', elements, columns: [] };
  if (allPlainObjects) {
    const tabular = extractUniformTabularRows(elements, ancestors, opts.safeBoardMarkers);
    if (tabular !== null) {
      if (depth + 2 > opts.maxDepth) {
        throw new ToonFormatError(
          'MAX_DEPTH_EXCEEDED',
          `TOON tabular cell depth (${depth + 2}) exceeds maxDepth (${opts.maxDepth})`
        );
      }
      return { form: 'tabular', elements, columns: tabular.columns, rows: tabular.rows };
    }
  }
  return { form: 'list', elements, columns: [] };
}

function createEncoderContext(opts) {
  const padCache = [''];
  const getPad = (depth) => {
    while (padCache.length <= depth) {
      padCache.push(' '.repeat(padCache.length * opts.indent));
    }
    return padCache[depth];
  };
  return {
    opts,
    delimiterCode: opts.delimiter.charCodeAt(0),
    delimMarker: opts.delimiter === ',' ? '' : opts.delimiter,
    ancestors: new WeakSet(),
    lines: [],
    getPad,
  };
}

function withTrackedContainer(ctx, node, fn) {
  const ref = node.value;
  if (ctx.ancestors.has(ref) || (node.outerRef && ctx.ancestors.has(node.outerRef))) {
    throw new ToonFormatError('CIRCULAR_REFERENCE', 'Circular reference detected during TOON encoding');
  }
  ctx.ancestors.add(ref);
  if (node.outerRef) ctx.ancestors.add(node.outerRef);
  try {
    return fn();
  } finally {
    if (node.outerRef) ctx.ancestors.delete(node.outerRef);
    ctx.ancestors.delete(ref);
  }
}

function assertDepthAllowed(ctx, depth) {
  if (depth > ctx.opts.maxDepth) {
    throw new ToonFormatError(
      'MAX_DEPTH_EXCEEDED',
      `TOON nesting depth (${depth}) exceeds maxDepth (${ctx.opts.maxDepth})`
    );
  }
}

function emitTabularRows(ctx, headerPrefix, lenTag, columns, rows, rowPadLevel) {
  const colsHeader = columns
    .map((c) => formatToonKey(c, ctx.opts.safeBoardMarkers))
    .join(ctx.opts.delimiter);
  ctx.lines.push(`${headerPrefix}${lenTag}{${colsHeader}}:`);
  const rowPad = ctx.getPad(rowPadLevel);
  for (let r = 0; r < rows.length; r += 1) {
    const rowObj = rows[r];
    const cells = new Array(columns.length);
    for (let c = 0; c < columns.length; c += 1) {
      cells[c] = formatNormalizedPrimitive(
        rowObj[columns[c]],
        ctx.delimiterCode,
        ctx.opts.safeBoardMarkers
      );
    }
    ctx.lines.push(`${rowPad}${cells.join(ctx.opts.delimiter)}`);
  }
}

function emitArrayLines(ctx, arrNode, headerPrefix, padLevel, arrayDepth) {
  assertDepthAllowed(ctx, arrayDepth);
  withTrackedContainer(ctx, arrNode, () => {
    const arr = arrNode.value;
    const classified = classifyArrayElements(arr, ctx.opts, arrayDepth, ctx.ancestors);
    const lenTag = `[${arr.length}${ctx.delimMarker}]`;
    if (classified.form === 'empty') {
      ctx.lines.push(`${headerPrefix}${lenTag}:`);
      return;
    }
    if (classified.form === 'primitive') {
      const joined = classified.elements
        .map((el) => formatNormalizedPrimitive(el.value, ctx.delimiterCode, ctx.opts.safeBoardMarkers))
        .join(ctx.opts.delimiter);
      ctx.lines.push(`${headerPrefix}${lenTag}: ${joined}`);
      return;
    }
    if (classified.form === 'tabular') {
      emitTabularRows(ctx, headerPrefix, lenTag, classified.columns, classified.rows, padLevel + 1);
      return;
    }
    ctx.lines.push(`${headerPrefix}${lenTag}:`);
    for (let i = 0; i < classified.elements.length; i += 1) {
      emitListItem(ctx, classified.elements[i], padLevel + 1, arrayDepth + 1);
    }
  });
}

function emitObjectProperty(ctx, key, valNode, propPrefix, propPadLevel, valDepth) {
  assertDepthAllowed(ctx, valDepth);
  const fKey = formatToonKey(key, ctx.opts.safeBoardMarkers);
  if (valNode.kind === 'primitive') {
    const fVal = formatNormalizedPrimitive(valNode.value, ctx.delimiterCode, ctx.opts.safeBoardMarkers);
    ctx.lines.push(`${propPrefix}${fKey}: ${fVal}`);
    return;
  }
  if (valNode.kind === 'array') {
    emitArrayLines(ctx, valNode, `${propPrefix}${fKey}`, propPadLevel, valDepth);
    return;
  }
  withTrackedContainer(ctx, valNode, () => {
    const entries = extractObjectEntries(valNode.value, ctx.ancestors, ctx.opts.safeBoardMarkers);
    ctx.lines.push(`${propPrefix}${fKey}:`);
    const subPadLevel = propPadLevel + 1;
    const subPad = ctx.getPad(subPadLevel);
    for (let i = 0; i < entries.length; i += 1) {
      emitObjectProperty(ctx, entries[i][0], entries[i][1], subPad, subPadLevel, valDepth + 1);
    }
  });
}

function emitListItem(ctx, elNode, itemPadLevel, itemDepth) {
  assertDepthAllowed(ctx, itemDepth);
  const itemPad = ctx.getPad(itemPadLevel);
  if (elNode.kind === 'primitive') {
    const fVal = formatNormalizedPrimitive(elNode.value, ctx.delimiterCode, ctx.opts.safeBoardMarkers);
    ctx.lines.push(`${itemPad}- ${fVal}`);
    return;
  }
  if (elNode.kind === 'array') {
    emitArrayLines(ctx, elNode, `${itemPad}- `, itemPadLevel, itemDepth);
    return;
  }
  withTrackedContainer(ctx, elNode, () => {
    const entries = extractObjectEntries(elNode.value, ctx.ancestors, ctx.opts.safeBoardMarkers);
    if (entries.length === 0) {
      ctx.lines.push(`${itemPad}-`);
      return;
    }
    const contPadLevel = itemPadLevel + 1;
    const contPad = ctx.getPad(contPadLevel);
    const propValDepth = itemDepth + 1;
    emitObjectProperty(ctx, entries[0][0], entries[0][1], `${itemPad}- `, contPadLevel, propValDepth);
    for (let i = 1; i < entries.length; i += 1) {
      emitObjectProperty(ctx, entries[i][0], entries[i][1], contPad, contPadLevel, propValDepth);
    }
  });
}

function encodeToonWithOpts(value, opts) {
  const ctx = createEncoderContext(opts);
  const rootNode = classifyValueNode(value, ctx.ancestors);
  if (rootNode.kind === 'omit') return 'null';
  if (rootNode.kind === 'primitive') {
    return formatNormalizedPrimitive(rootNode.value, ctx.delimiterCode, opts.safeBoardMarkers);
  }
  if (rootNode.kind === 'array') {
    emitArrayLines(ctx, rootNode, '', 0, 0);
    return ctx.lines.join('\n');
  }
  withTrackedContainer(ctx, rootNode, () => {
    const entries = extractObjectEntries(rootNode.value, ctx.ancestors, opts.safeBoardMarkers);
    for (let i = 0; i < entries.length; i += 1) {
      emitObjectProperty(ctx, entries[i][0], entries[i][1], '', 0, 1);
    }
  });
  return ctx.lines.join('\n');
}

function encodeToon(value, options) {
  return encodeToonWithOpts(value, normalizeToonOptions(options));
}

function sliceUtf8Clean(str, maxBytes) {
  const clean = sanitizeToonString(str, false);
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  let lo = 0;
  let hi = clean.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(clean.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && clean.charCodeAt(lo - 1) >= 0xd800 && clean.charCodeAt(lo - 1) <= 0xdbff) {
    lo -= 1;
  }
  return clean.slice(0, lo);
}

function cloneClassifiedNode(node, opts, depth, ancestors) {
  if (depth > opts.maxDepth) {
    throw new ToonFormatError(
      'MAX_DEPTH_EXCEEDED',
      `TOON nesting depth (${depth}) exceeds maxDepth (${opts.maxDepth})`
    );
  }
  if (node.kind === 'omit') return null;
  if (node.kind === 'primitive') return node.value;

  const ref = node.value;
  if (ancestors.has(ref) || (node.outerRef && ancestors.has(node.outerRef))) {
    throw new ToonFormatError('CIRCULAR_REFERENCE', 'Circular reference detected during TOON capping');
  }
  ancestors.add(ref);
  if (node.outerRef) ancestors.add(node.outerRef);
  try {
    if (node.kind === 'array') {
      return ref.map((el) =>
        cloneClassifiedNode(classifyValueNode(el, ancestors), opts, depth + 1, ancestors)
      );
    }
    const out = {};
    const keys = Object.keys(ref);
    for (let i = 0; i < keys.length; i += 1) {
      const rawKey = keys[i];
      const cleanKey = sanitizeToonString(rawKey, opts.safeBoardMarkers);
      if (FORBIDDEN_PROTO_KEYS.has(cleanKey)) continue;
      const childNode = classifyValueNode(ref[rawKey], ancestors);
      if (childNode.kind === 'omit') continue;
      Object.defineProperty(out, cleanKey, {
        value: cloneClassifiedNode(childNode, opts, depth + 1, ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    if (node.outerRef) ancestors.delete(node.outerRef);
    ancestors.delete(ref);
  }
}

function cloneNormalizedJsonModel(raw, opts, depth = 0, ancestors = new WeakSet()) {
  return cloneClassifiedNode(classifyValueNode(raw, ancestors), opts, depth, ancestors);
}

function collectMutableArrays(node, depth = 0, ancestorIds = [], list = []) {
  if (!node || typeof node !== 'object') return list;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) collectMutableArrays(node[i], depth + 1, ancestorIds, list);
    return list;
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
    const val = node[k];
    if (Array.isArray(val)) {
      const id = list.length;
      list.push({ id, holder: node, key: k, origArr: val, depth, ancestorIds });
      collectMutableArrays(val, depth + 1, [...ancestorIds, id], list);
    } else if (val && typeof val === 'object') {
      collectMutableArrays(val, depth + 1, ancestorIds, list);
    }
  }
  return list;
}

function collectMutableStrings(node, list = []) {
  if (!node || typeof node !== 'object') return list;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const v = node[i];
      if (typeof v === 'string') list.push({ holder: node, key: i, byteLen: Buffer.byteLength(v, 'utf8') });
      else if (v && typeof v === 'object') collectMutableStrings(v, list);
    }
    return list;
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
    const v = node[k];
    if (typeof v === 'string') list.push({ holder: node, key: k, byteLen: Buffer.byteLength(v, 'utf8') });
    else if (v && typeof v === 'object') collectMutableStrings(v, list);
  }
  return list;
}

function capRootStringToon(str, maxBytes, opts) {
  let lo = 0;
  let hi = Buffer.byteLength(str, 'utf8');
  let best = encodeToonWithOpts('...', opts);
  if (Buffer.byteLength(best, 'utf8') > maxBytes) best = encodeToonWithOpts('', opts);
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const prefix = sliceUtf8Clean(str, mid);
    const encoded = encodeToonWithOpts(prefix.length < str.length ? `${prefix}...` : prefix, opts);
    if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) {
      best = encoded;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function binarySearchArrayKeep(target, fullArr, working, baseOmitted, priorDropped, currentBytes, maxBytes, zeroEncoded, opts) {
  const origLen = fullArr.length;
  let lo = 0;
  let hi = origLen - 1;
  if (origLen > 512 && currentBytes > maxBytes) {
    const est = Math.min(origLen - 1, Math.max(16, Math.ceil(origLen * (maxBytes / currentBytes) * 1.5)));
    target.holder[target.key] = fullArr.slice(0, est);
    working.omittedRows = baseOmitted + priorDropped + (origLen - est);
    if (Buffer.byteLength(encodeToonWithOpts(working, opts), 'utf8') > maxBytes) hi = est - 1;
  }
  let bestEncoded = zeroEncoded;
  let bestKeep = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    target.holder[target.key] = fullArr.slice(0, mid);
    working.truncated = true;
    working.omittedRows = baseOmitted + priorDropped + (origLen - mid);
    const cand = encodeToonWithOpts(working, opts);
    if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
      bestEncoded = cand;
      bestKeep = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  target.holder[target.key] = fullArr.slice(0, bestKeep);
  working.truncated = true;
  working.omittedRows = baseOmitted + priorDropped + (origLen - bestKeep);
  return { encoded: bestEncoded, droppedDelta: origLen - bestKeep };
}

function buildOrderedStageATargets(working) {
  const nonEmpty = collectMutableArrays(working).filter((t) => t.origArr.length > 0);
  nonEmpty.sort((a, b) =>
    b.origArr.length !== a.origArr.length ? b.origArr.length - a.origArr.length : a.depth - b.depth
  );
  const rankById = new Map();
  for (let i = 0; i < nonEmpty.length; i += 1) rankById.set(nonEmpty[i].id, i);
  return nonEmpty.filter(
    (t) => !t.ancestorIds.some((aid) => rankById.has(aid) && rankById.get(aid) < rankById.get(t.id))
  );
}

function applyStageAEmptyPrefix(targets, emptyUpToIdx, working, baseOmitted) {
  let dropped = 0;
  for (let i = emptyUpToIdx + 1; i < targets.length; i += 1) {
    targets[i].holder[targets[i].key] = targets[i].origArr;
  }
  for (let i = 0; i <= emptyUpToIdx; i += 1) {
    targets[i].holder[targets[i].key] = [];
    dropped += targets[i].origArr.length;
  }
  working.truncated = true;
  working.omittedRows = baseOmitted + dropped;
  return dropped;
}

function capToonStageAArrays(working, baseOmitted, initialBytes, maxBytes, opts) {
  const targets = buildOrderedStageATargets(working);
  if (targets.length === 0) return { fitted: false, encoded: null, droppedRows: 0 };
  const allDropped = applyStageAEmptyPrefix(targets, targets.length - 1, working, baseOmitted);
  const allEmptyEncoded = encodeToonWithOpts(working, opts);
  if (Buffer.byteLength(allEmptyEncoded, 'utf8') > maxBytes) {
    return { fitted: false, encoded: null, droppedRows: allDropped };
  }
  let lo = 0;
  let hi = targets.length - 1;
  let pivot = targets.length - 1;
  let zeroEncoded = allEmptyEncoded;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    applyStageAEmptyPrefix(targets, mid, working, baseOmitted);
    const cand = encodeToonWithOpts(working, opts);
    if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
      pivot = mid;
      zeroEncoded = cand;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  const priorDropped = pivot > 0 ? applyStageAEmptyPrefix(targets, pivot - 1, working, baseOmitted) : 0;
  if (pivot === 0) applyStageAEmptyPrefix(targets, -1, working, baseOmitted);
  const prePivotBytes = pivot === 0 ? initialBytes : Buffer.byteLength(encodeToonWithOpts(working, opts), 'utf8');
  targets[pivot].holder[targets[pivot].key] = [];
  working.omittedRows = baseOmitted + priorDropped + targets[pivot].origArr.length;
  const found = binarySearchArrayKeep(
    targets[pivot], targets[pivot].origArr, working, baseOmitted, priorDropped, prePivotBytes, maxBytes, zeroEncoded, opts
  );
  return { fitted: true, encoded: found.encoded, droppedRows: priorDropped + found.droppedDelta };
}

function binarySearchStringKeep(target, fullStr, working, minEncoded, maxBytes, opts) {
  let lo = 0;
  let hi = target.byteLen;
  let bestEncoded = minEncoded;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const prefix = sliceUtf8Clean(fullStr, mid);
    target.holder[target.key] = prefix.length < fullStr.length ? `${prefix}...` : prefix;
    const cand = encodeToonWithOpts(working, opts);
    if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
      bestEncoded = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return bestEncoded;
}

function capToonStageBStrings(working, maxBytes, opts) {
  for (const minThreshold of [128, 16]) {
    const strTargets = collectMutableStrings(working)
      .filter((t) => t.byteLen > minThreshold)
      .sort((a, b) => b.byteLen - a.byteLen);
    if (strTargets.length === 0) continue;
    const origStrs = strTargets.map((t) => t.holder[t.key]);
    for (let i = 0; i < strTargets.length; i += 1) strTargets[i].holder[strTargets[i].key] = '...';
    const allClamped = encodeToonWithOpts(working, opts);
    if (Buffer.byteLength(allClamped, 'utf8') > maxBytes) continue;
    let lo = 0;
    let hi = strTargets.length - 1;
    let pivot = strTargets.length - 1;
    let minEncoded = allClamped;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      for (let i = 0; i < strTargets.length; i += 1) {
        strTargets[i].holder[strTargets[i].key] = i <= mid ? '...' : origStrs[i];
      }
      const cand = encodeToonWithOpts(working, opts);
      if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
        pivot = mid;
        minEncoded = cand;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    for (let i = 0; i < strTargets.length; i += 1) {
      strTargets[i].holder[strTargets[i].key] = i <= pivot ? '...' : origStrs[i];
    }
    return binarySearchStringKeep(strTargets[pivot], origStrs[pivot], working, minEncoded, maxBytes, opts);
  }
  return null;
}

function buildMinimalFallbackEnvelope(sourceObj, omittedRows, maxBytes, opts) {
  const preserved = [];
  for (let i = 0; i < CORE_ENVELOPE_IDENTITY_KEYS.length; i += 1) {
    const k = CORE_ENVELOPE_IDENTITY_KEYS[i];
    if (!Object.hasOwn(sourceObj, k)) continue;
    const v = sourceObj[k];
    if (typeof v === 'boolean' || typeof v === 'number' || v === null) preserved.push([k, v]);
    else if (typeof v === 'string') preserved.push([k, v.length > 48 ? `${sliceUtf8Clean(v, 45)}...` : v]);
  }
  for (let keep = preserved.length; keep >= 0; keep -= 1) {
    const envObj = {};
    for (let j = 0; j < keep; j += 1) envObj[preserved[j][0]] = preserved[j][1];
    envObj.truncated = true;
    envObj.omittedRows = omittedRows;
    const encoded = encodeToonWithOpts(envObj, opts);
    if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return encoded;
  }
  return encodeToonWithOpts({ truncated: true }, opts);
}

function capToonPayload(value, maxBytes = MAX_TOON_OUTPUT_BYTES, options) {
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_CAP_TOON_BYTES) {
    throw new ToonFormatError(
      'INVALID_MAX_BYTES',
      `capToonPayload maxBytes must be an integer >= ${MIN_CAP_TOON_BYTES}, got '${String(maxBytes)}'`
    );
  }
  const opts = normalizeToonOptions(options);
  const fullToon = encodeToonWithOpts(value, opts);
  const fullBytes = Buffer.byteLength(fullToon, 'utf8');
  if (fullBytes <= maxBytes) return fullToon;

  const cloned = cloneNormalizedJsonModel(value, opts);
  if (cloned === null || typeof cloned !== 'object') {
    return capRootStringToon(String(cloned), maxBytes, opts);
  }
  const isRootArray = Array.isArray(cloned);
  const capOpts = isRootArray ? { ...opts, maxDepth: opts.maxDepth + 1 } : opts;
  const priorRows = !isRootArray && Number.isInteger(cloned.omittedRows) && cloned.omittedRows > 0 ? cloned.omittedRows : 0;
  const priorCount = !isRootArray && priorRows === 0 && Number.isInteger(cloned.omittedCount) && cloned.omittedCount > 0 ? cloned.omittedCount : 0;
  const baseOmitted = priorRows + priorCount;
  if (!isRootArray && Object.hasOwn(cloned, 'omittedCount')) delete cloned.omittedCount;
  const working = isRootArray ? { items: cloned, truncated: true, omittedRows: 0 } : cloned;

  const stageA = capToonStageAArrays(working, baseOmitted, fullBytes, maxBytes, capOpts);
  if (stageA.fitted) return stageA.encoded;

  const totalOmitted = baseOmitted + stageA.droppedRows;
  working.truncated = true;
  working.omittedRows = totalOmitted;
  const stageB = capToonStageBStrings(working, maxBytes, capOpts);
  if (stageB !== null) return stageB;

  const stageCCheck = encodeToonWithOpts(working, capOpts);
  if (Buffer.byteLength(stageCCheck, 'utf8') <= maxBytes) return stageCCheck;
  return buildMinimalFallbackEnvelope(working, totalOmitted, maxBytes, capOpts);
}

function createCompactJsonReplacer(safeBoardMarkers = true) {
  return function toonJsonReplacer(_key, val) {
    if (typeof val === 'bigint') {
      return val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT ? Number(val) : val.toString();
    }
    if (val && typeof val === 'object' && !Array.isArray(val) && isPlainObjectPrototype(val)) {
      const rawKeys = Object.keys(val);
      if (rawKeys.some((k) => FORBIDDEN_PROTO_KEYS.has(k) || FORBIDDEN_PROTO_KEYS.has(sanitizeToonString(k, safeBoardMarkers)))) {
        const clean = {};
        for (let i = 0; i < rawKeys.length; i += 1) {
          const rk = rawKeys[i];
          if (!FORBIDDEN_PROTO_KEYS.has(rk) && !FORBIDDEN_PROTO_KEYS.has(sanitizeToonString(rk, safeBoardMarkers))) {
            clean[rk] = val[rk];
          }
        }
        return clean;
      }
    }
    return val;
  };
}

function estimateToonSavings(value, options) {
  const opts = normalizeToonOptions(options);
  const toonStr = encodeToonWithOpts(value, opts);
  const rawJson = JSON.stringify(value, createCompactJsonReplacer(opts.safeBoardMarkers));
  const jsonStr = rawJson === undefined ? 'null' : rawJson;
  const jsonBytes = Buffer.byteLength(jsonStr, 'utf8');
  const toonBytes = Buffer.byteLength(toonStr, 'utf8');
  const savedBytes = jsonBytes - toonBytes;
  const rawPct = jsonBytes > 0 ? Math.round(((savedBytes / jsonBytes) * 100) * 100) / 100 : 0;
  return {
    jsonBytes,
    toonBytes,
    savedBytes,
    savedPct: rawPct === 0 ? 0 : rawPct,
    estJsonTokens: Math.ceil(jsonBytes / 4),
    estToonTokens: Math.ceil(toonBytes / 4),
  };
}

function parseOutputFormatFlag(raw, defaultFmt = 'json') {
  if (typeof defaultFmt !== 'string' || !VALID_OUTPUT_FORMAT_SET.has(defaultFmt)) {
    throw new ToonFormatError(
      'INVALID_OUTPUT_FORMAT',
      `Invalid default format '${String(defaultFmt)}': expected 'json' or 'toon'`
    );
  }
  if (raw === undefined || raw === null) return defaultFmt;
  if (typeof raw !== 'string') {
    throw new ToonFormatError(
      'INVALID_OUTPUT_FORMAT',
      `Invalid --format value '${String(raw)}': expected 'json' or 'toon'`
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!VALID_OUTPUT_FORMAT_SET.has(normalized)) {
    throw new ToonFormatError(
      'INVALID_OUTPUT_FORMAT',
      `Invalid --format value '${raw}': expected 'json' or 'toon'`
    );
  }
  return normalized;
}

module.exports = {
  MAX_TOON_OUTPUT_BYTES,
  DEFAULT_FEED_TOON_MAX_BYTES,
  MAX_TOON_DEPTH,
  VALID_OUTPUT_FORMATS,
  VALID_TOON_DELIMITERS,
  ToonFormatError,
  isUniformPrimitiveObjectArray,
  encodeToon,
  capToonPayload,
  estimateToonSavings,
  parseOutputFormatFlag,
};
