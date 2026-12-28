'use strict';
/**
 * Extracts plain text from .docx, .xlsx and .pdf files so the assistant's mirror can index office documents
 * and price lists alongside markdown/code files.
 *
 *  - .docx / .xlsx: pure Node (built-in zlib) ZIP reader — zero external dependencies, cross-platform.
 *  - .pdf: tries pdftotext (poppler), then python3 (fitz/pypdf), then macOS PDFKit via osascript.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const childProcess = require('node:child_process');

const MAX_EXTRACTED_CHARS = 300_000;

/** Reads entries from a standard ZIP buffer (store=0 or deflate=8) into a Map<filename, Buffer>. */
function readZipEntries(buf) {
  const entries = new Map();
  // Find End of Central Directory (EOCD) signature 0x06054b50 from the end of buffer.
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return entries;
  const total = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < total && offset + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/') || localOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries.set(name, Buffer.from(slice));
      else if (method === 8) entries.set(name, zlib.inflateRawSync(slice));
    } catch { /* corrupt entry */ }
  }
  return entries;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function extractDocx(buf) {
  const entries = readZipEntries(buf);
  const docXml = entries.get('word/document.xml');
  if (!docXml) return '';
  const xml = docXml.toString('utf8');
  const text = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, ' | ')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_EXTRACTED_CHARS);
}

function extractXlsx(buf) {
  const entries = readZipEntries(buf);
  const shared = [];
  const ssXml = entries.get('xl/sharedStrings.xml');
  if (ssXml) {
    const str = ssXml.toString('utf8');
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(str))) {
      const parts = [];
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tm;
      while ((tm = tRe.exec(m[1]))) parts.push(decodeXmlEntities(tm[1]));
      shared.push(parts.join(''));
    }
  }
  const sheetNames = [...entries.keys()].filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort();
  const out = [];
  for (const sName of sheetNames) {
    const xml = entries.get(sName).toString('utf8');
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml))) {
      const cells = [];
      const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm;
      while ((cm = cRe.exec(rm[1]))) {
        const attrs = cm[1];
        const body = cm[2];
        const typeM = /\bt="([^"]+)"/.exec(attrs);
        const type = typeM ? typeM[1] : '';
        let val = '';
        if (type === 's') {
          const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
          val = vm ? (shared[Number(vm[1])] ?? '') : '';
        } else if (type === 'inlineStr') {
          const tm = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body);
          val = tm ? decodeXmlEntities(tm[1]) : '';
        } else {
          const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
          val = vm ? decodeXmlEntities(vm[1]) : '';
        }
        cells.push(String(val).replace(/\s+/g, ' ').trim());
      }
      if (cells.some(Boolean)) rows.push(cells.join(' | '));
    }
    if (rows.length) {
      out.push(`## ${path.basename(sName, '.xml')}\n${rows.join('\n')}`);
    }
  }
  return out.join('\n\n').trim().slice(0, MAX_EXTRACTED_CHARS);
}

function runCmd(file, args, timeout = 15_000) {
  try {
    return childProcess.execFileSync(file, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

function extractPdf(filePath) {
  // 1. Try pdftotext (poppler) in common locations + PATH
  const candidates = process.platform === 'darwin'
    ? ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', 'pdftotext']
    : ['pdftotext'];
  for (const bin of candidates) {
    const out = runCmd(bin, ['-enc', 'UTF-8', '-layout', filePath, '-']);
    if (out && out.trim()) return out.trim().slice(0, MAX_EXTRACTED_CHARS);
  }
  // 2. Try python3 with fitz (PyMuPDF) or pypdf
  const pyCode = [
    'import sys',
    'p = sys.argv[1]',
    'txt = ""',
    'try:',
    '  import fitz',
    '  doc = fitz.open(p)',
    '  txt = "\\n\\n".join(page.get_text("text") for page in doc)',
    'except Exception:',
    '  try:',
    '    from pypdf import PdfReader',
    '    r = PdfReader(p)',
    '    txt = "\\n\\n".join((pg.extract_text() or "") for pg in r.pages)',
    '  except Exception:',
    '    pass',
    'sys.stdout.write(txt)',
  ].join('\n');
  const pyOut = runCmd('python3', ['-c', pyCode, filePath]);
  if (pyOut && pyOut.trim()) return pyOut.trim().slice(0, MAX_EXTRACTED_CHARS);

  // 3. macOS native PDFKit fallback via osascript
  if (process.platform === 'darwin') {
    const jxa = 'ObjC.import("PDFKit"); const a = $.NSProcessInfo.processInfo.arguments; const p = ObjC.unwrap(a.objectAtIndex(a.count - 1)); const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(p)); d && d.string ? ObjC.unwrap(d.string) : "";';
    const macOut = runCmd('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa, '--', filePath]);
    if (macOut && macOut.trim()) return macOut.trim().slice(0, MAX_EXTRACTED_CHARS);
  }
  return '';
}

/**
 * Extracts text from a .pdf, .docx or .xlsx file. Returns empty string on failure or scanned-only PDF.
 * @param {string} filePath
 * @returns {string}
 */
function extractDocumentText(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  try {
    if (ext === '.docx') return extractDocx(fs.readFileSync(filePath));
    if (ext === '.xlsx') return extractXlsx(fs.readFileSync(filePath));
    if (ext === '.pdf') return extractPdf(filePath);
  } catch {
    return '';
  }
  return '';
}

module.exports = { extractDocumentText, extractDocx, extractXlsx, extractPdf, readZipEntries };
