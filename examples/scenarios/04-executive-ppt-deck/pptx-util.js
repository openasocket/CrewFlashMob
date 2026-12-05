'use strict';
/**
 * Zero-dependency OpenXML PowerPoint (.pptx) builder & parser (Node.js stdlib only).
 *
 * Uses `node:zlib` for standard PKZIP archive creation and extraction so Scenario 04
 * can generate real `.pptx` decks (openable in PowerPoint, Keynote, Google Slides,
 * and LibreOffice) and deterministically parse/verify any agent-built `.pptx` without
 * external npm packages.
 */

const fs = require('node:fs');
const zlib = require('node:zlib');

// Standard 16:9 widescreen slide size in EMUs (13.333 in x 7.5 in)
const SLIDE_WIDTH_EMU = 12192000;
const SLIDE_HEIGHT_EMU = 6858000;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function xmlEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(str) {
  return String(str ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number.parseInt(d, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf, { level: 6 });
    const checksum = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4);         // version needed
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8);          // deflate compression
    localHeader.writeUInt16LE(0, 10);         // mod time
    localHeader.writeUInt16LE(0x5421, 12);    // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central file header signature
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function parseZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('File is too small to be a valid ZIP/.pptx archive');
  }
  if (buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Invalid .pptx signature (expected PK\\x03\\x04 ZIP header)');
  }

  // Locate End of Central Directory (EOCD) scanning backwards
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Corrupt ZIP/.pptx archive: End of Central Directory not found');
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Corrupt ZIP/.pptx archive: central directory out of bounds');
  }

  const files = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP/.pptx central directory at entry ${i}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (uncompSize > 16 * 1024 * 1024) {
      throw new Error(`ZIP entry exceeds 16 MB safety limit: ${name}`);
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local header for entry: ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry data: ${name}`);
    }
    const rawSlice = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = Buffer.from(rawSlice);
    } else if (method === 8) {
      content = zlib.inflateRawSync(rawSlice, { maxOutputLength: 16 * 1024 * 1024 });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    files.set(name, content);
  }
  return files;
}

function extractXmlTextRuns(xml) {
  const runs = [];
  const re = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const cleaned = xmlUnescape(m[1]).trim();
    if (cleaned) runs.push(cleaned);
  }
  return runs;
}

function isBasicWellFormedXml(xml) {
  const text = String(xml || '').trim();
  if (!text.startsWith('<')) return false;
  // Reject bare unescaped ampersands (not followed by valid entity reference)
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text)) return false;
  return true;
}

function buildTextShapeXml({ id, name, x, y, cx, cy, paragraphs, fillHex = null, borderHex = null }) {
  const spPrFill = fillHex
    ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>`
    : '<a:noFill/>';
  const spPrLn = borderHex
    ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${borderHex}"/></a:solidFill></a:ln>`
    : '<a:ln><a:noFill/></a:ln>';

  const pXml = paragraphs
    .map((p) => {
      const sz = Math.round((p.fontSize || 18) * 100);
      const bold = p.bold ? ' b="1"' : '';
      const color = p.color || '1C1917';
      const prefix = p.bullet ? '• ' : '';
      const spaceAfter = p.spaceAfter !== undefined ? `<a:spcAft><a:spcPts val="${Math.round(p.spaceAfter * 100)}"/></a:spcAft>` : '';
      return (
        `<a:p><a:pPr algn="${p.align || 'l'}">${spaceAfter}</a:pPr>` +
        `<a:r><a:rPr lang="en-US" sz="${sz}"${bold} dirty="0">` +
        `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>` +
        `<a:latin typeface="${xmlEscape(p.font || 'Calibri')}"/>` +
        `</a:rPr><a:t>${xmlEscape(prefix + p.text)}</a:t></a:r></a:p>`
      );
    })
    .join('');

  return (
    `<p:sp>` +
    `<p:nvSpPr><p:cNvPr id="${id}" name="${xmlEscape(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>${spPrFill}${spPrLn}</p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="137160" tIns="91440" rIns="137160" bIns="91440"/><a:lstStyle/>${pXml}</p:txBody>` +
    `</p:sp>`
  );
}

function buildSlideXml(slide, slideNum, totalSlides) {
  const dark = Boolean(slide.dark);
  const bgHex = dark ? '181412' : 'FAF6EE';
  const titleColor = dark ? 'F5EFE6' : '1C1917';
  const subtitleColor = dark ? 'D6CEC2' : '57534E';
  const accentHex = dark ? 'F59E0B' : 'C84B31';
  const cardFill = dark ? '26201D' : 'F2EBDF';
  const cardBorder = dark ? '4A3F38' : 'D6CCC0';

  const shapes = [];
  let nextId = 2;

  // Top accent bar
  shapes.push(
    `<p:sp><p:nvSpPr><p:cNvPr id="${nextId++}" name="AccentBar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${SLIDE_WIDTH_EMU}" cy="110000"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${accentHex}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
  );

  // Kicker / section eyebrow
  if (slide.kicker) {
    shapes.push(
      buildTextShapeXml({
        id: nextId++,
        name: 'Kicker',
        x: 685800,
        y: 340000,
        cx: 10820400,
        cy: 340000,
        paragraphs: [{ text: slide.kicker.toUpperCase(), fontSize: 11, bold: true, color: accentHex }],
      })
    );
  }

  // Action Title
  shapes.push(
    buildTextShapeXml({
      id: nextId++,
      name: 'Title',
      x: 685800,
      y: slide.kicker ? 660000 : 480000,
      cx: 10820400,
      cy: 920000,
      paragraphs: [
        {
          text: slide.title || `Slide ${slideNum}`,
          fontSize: slideNum === 1 ? 34 : 26,
          bold: true,
          color: titleColor,
        },
      ],
    })
  );

  // Subtitle / lead takeaway
  if (slide.subtitle) {
    shapes.push(
      buildTextShapeXml({
        id: nextId++,
        name: 'Subtitle',
        x: 685800,
        y: slideNum === 1 ? 1750000 : 1560000,
        cx: 10820400,
        cy: 620000,
        paragraphs: [{ text: slide.subtitle, fontSize: 16, color: subtitleColor }],
      })
    );
  }

  // Metric KPI callout cards (up to 3 side-by-side)
  const kpis = Array.isArray(slide.kpis) ? slide.kpis.slice(0, 3) : [];
  if (kpis.length > 0) {
    const gap = 260000;
    const totalW = 10820400;
    const cardW = Math.floor((totalW - gap * (kpis.length - 1)) / kpis.length);
    const cardY = 2320000;
    const cardH = 1320000;
    kpis.forEach((kpi, idx) => {
      shapes.push(
        buildTextShapeXml({
          id: nextId++,
          name: `KpiCard${idx + 1}`,
          x: 685800 + idx * (cardW + gap),
          y: cardY,
          cx: cardW,
          cy: cardH,
          fillHex: cardFill,
          borderHex: cardBorder,
          paragraphs: [
            { text: String(kpi.value || ''), fontSize: 28, bold: true, color: accentHex, spaceAfter: 6 },
            { text: String(kpi.label || ''), fontSize: 13, bold: true, color: titleColor, spaceAfter: 3 },
            ...(kpi.detail ? [{ text: String(kpi.detail), fontSize: 11, color: subtitleColor }] : []),
          ],
        })
      );
    });
  }

  // Main executive bullets
  const bullets = Array.isArray(slide.bullets) ? slide.bullets : [];
  if (bullets.length > 0) {
    const bodyY = kpis.length > 0 ? 3860000 : 2340000;
    const bodyH = 6100000 - bodyY;
    shapes.push(
      buildTextShapeXml({
        id: nextId++,
        name: 'BodyBullets',
        x: 685800,
        y: bodyY,
        cx: 10820400,
        cy: Math.max(1200000, bodyH),
        fillHex: kpis.length === 0 ? cardFill : null,
        borderHex: kpis.length === 0 ? cardBorder : null,
        paragraphs: bullets.map((b) => ({
          text: String(b),
          fontSize: 16,
          color: titleColor,
          bullet: true,
          spaceAfter: 10,
        })),
      })
    );
  }

  // Footer with slide number
  shapes.push(
    buildTextShapeXml({
      id: nextId++,
      name: 'Footer',
      x: 685800,
      y: 6320000,
      cx: 10820400,
      cy: 340000,
      paragraphs: [
        {
          text: `${slide.footer || 'Executive Board Review'}   |   Slide ${slideNum} of ${totalSlides}`,
          fontSize: 10,
          color: subtitleColor,
          align: 'r',
        },
      ],
    })
  );

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld>` +
    `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
    `<p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `${shapes.join('')}` +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
  );
}

function buildNotesSlideXml(notesText) {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>` +
    `<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${xmlEscape(notesText || '')}</a:t></a:r></a:p></p:txBody>` +
    `</p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`
  );
}

function buildPptxBuffer(deck) {
  const slides = Array.isArray(deck && deck.slides) ? deck.slides : [];
  if (slides.length === 0) {
    throw new Error('Deck must contain at least 1 slide');
  }

  const entries = [];
  const slideOverrides = [];
  const notesOverrides = [];
  const presRels = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
  ];
  const sldIdLst = [];

  for (let i = 0; i < slides.length; i += 1) {
    const num = i + 1;
    const rId = `rId${num + 1}`;
    const slideId = 256 + i;
    const slide = slides[i];
    const hasNotes = typeof slide.notes === 'string' && slide.notes.trim().length > 0;

    slideOverrides.push(
      `<Override PartName="/ppt/slides/slide${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    );
    presRels.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${num}.xml"/>`
    );
    sldIdLst.push(`<p:sldId id="${slideId}" r:id="${rId}"/>`);

    entries.push({
      name: `ppt/slides/slide${num}.xml`,
      data: buildSlideXml(slide, num, slides.length),
    });

    const slideRelItems = [
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    ];
    if (hasNotes) {
      notesOverrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`
      );
      slideRelItems.push(
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${num}.xml"/>`
      );
      entries.push({
        name: `ppt/notesSlides/notesSlide${num}.xml`,
        data: buildNotesSlideXml(slide.notes.trim()),
      });
      entries.push({
        name: `ppt/notesSlides/_rels/notesSlide${num}.xml.rels`,
        data:
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${num}.xml"/>` +
          `</Relationships>`,
      });
    }

    entries.push({
      name: `ppt/slides/_rels/slide${num}.xml.rels`,
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRelItems.join('')}</Relationships>`,
    });
  }

  entries.push({
    name: '[Content_Types].xml',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
      `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
      `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
      `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
      `${slideOverrides.join('')}${notesOverrides.join('')}` +
      `</Types>`,
  });

  entries.push({
    name: '_rels/.rels',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
      `</Relationships>`,
  });

  entries.push({
    name: 'ppt/presentation.xml',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>${sldIdLst.join('')}</p:sldIdLst>` +
      `<p:sldSz cx="${SLIDE_WIDTH_EMU}" cy="${SLIDE_HEIGHT_EMU}"/>` +
      `<p:notesSz cx="6858000" cy="9144000"/>` +
      `</p:presentation>`,
  });

  entries.push({
    name: 'ppt/_rels/presentation.xml.rels',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join('')}</Relationships>`,
  });

  entries.push({
    name: 'ppt/slideMasters/slideMaster1.xml',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
      `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
      `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
      `</p:sldMaster>`,
  });

  entries.push({
    name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
      `</Relationships>`,
  });

  entries.push({
    name: 'ppt/slideLayouts/slideLayout1.xml',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">` +
      `<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
      `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
  });

  entries.push({
    name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
      `</Relationships>`,
  });

  entries.push({
    name: 'ppt/theme/theme1.xml',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Crew Executive">` +
      `<a:themeElements>` +
      `<a:clrScheme name="Gallery Daylight">` +
      `<a:dk1><a:srgbClr val="1C1917"/></a:dk1><a:lt1><a:srgbClr val="FAF6EE"/></a:lt1>` +
      `<a:dk2><a:srgbClr val="44403C"/></a:dk2><a:lt2><a:srgbClr val="F2EBDF"/></a:lt2>` +
      `<a:accent1><a:srgbClr val="C84B31"/></a:accent1><a:accent2><a:srgbClr val="1F7A53"/></a:accent2>` +
      `<a:accent3><a:srgbClr val="1D4ED8"/></a:accent3><a:accent4><a:srgbClr val="D97706"/></a:accent4>` +
      `<a:accent5><a:srgbClr val="57534E"/></a:accent5><a:accent6><a:srgbClr val="78716C"/></a:accent6>` +
      `<a:hlink><a:srgbClr val="1D4ED8"/></a:hlink><a:folHlink><a:srgbClr val="6D28D9"/></a:folHlink>` +
      `</a:clrScheme>` +
      `<a:fontScheme name="Executive"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>` +
      `<a:fmtScheme name="Executive"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>` +
      `</a:themeElements></a:theme>`,
  });

  return createZipBuffer(entries);
}

function readPptx(filePath) {
  const buf = fs.readFileSync(filePath);
  const files = parseZipBuffer(buf);

  const requiredParts = ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml'];
  const missingParts = requiredParts.filter((p) => !files.has(p));
  if (missingParts.length > 0) {
    throw new Error(`Invalid .pptx package: missing required parts: ${missingParts.join(', ')}`);
  }

  const presXml = files.get('ppt/presentation.xml').toString('utf8');
  if (!isBasicWellFormedXml(presXml)) {
    throw new Error('Malformed ppt/presentation.xml');
  }

  let widthEmu = 0;
  let heightEmu = 0;
  const szMatch = presXml.match(/<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/i) ||
    presXml.match(/<p:sldSz\b[^>]*\bcy="(\d+)"[^>]*\bcx="(\d+)"/i);
  if (szMatch) {
    const cxMatch = presXml.match(/<p:sldSz\b[^>]*\bcx="(\d+)"/i);
    const cyMatch = presXml.match(/<p:sldSz\b[^>]*\bcy="(\d+)"/i);
    widthEmu = cxMatch ? Number.parseInt(cxMatch[1], 10) : 0;
    heightEmu = cyMatch ? Number.parseInt(cyMatch[1], 10) : 0;
  }

  const slideNames = [...files.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/slide(\d+)\.xml$/)[1], 10);
      const nb = Number.parseInt(b.match(/slide(\d+)\.xml$/)[1], 10);
      return na - nb;
    });

  const slides = slideNames.map((name) => {
    const xml = files.get(name).toString('utf8');
    const wellFormed = isBasicWellFormedXml(xml);
    const runs = extractXmlTextRuns(xml);
    const shapeCount = (xml.match(/<p:sp\b/g) || []).length + (xml.match(/<p:graphicFrame\b/g) || []).length;
    return {
      name,
      wellFormed,
      runs,
      text: runs.join(' '),
      wordCount: runs.join(' ').split(/\s+/).filter(Boolean).length,
      shapeCount,
    };
  });

  const notesNames = [...files.keys()]
    .filter((k) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/notesSlide(\d+)\.xml$/)[1], 10);
      const nb = Number.parseInt(b.match(/notesSlide(\d+)\.xml$/)[1], 10);
      return na - nb;
    });

  const notes = notesNames.map((name) => {
    const xml = files.get(name).toString('utf8');
    const runs = extractXmlTextRuns(xml);
    return {
      name,
      wellFormed: isBasicWellFormedXml(xml),
      text: runs.join(' '),
    };
  });

  return {
    byteLength: buf.length,
    entryCount: files.size,
    widthEmu,
    heightEmu,
    aspectRatio: widthEmu > 0 && heightEmu > 0 ? Number((widthEmu / heightEmu).toFixed(2)) : 0,
    slides,
    notes,
  };
}

module.exports = {
  SLIDE_WIDTH_EMU,
  SLIDE_HEIGHT_EMU,
  xmlEscape,
  createZipBuffer,
  parseZipBuffer,
  buildPptxBuffer,
  readPptx,
};
