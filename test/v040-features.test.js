'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const mirror = require('../backend/lib/cskh/mirror');
const model = require('../backend/lib/cskh/model');
const format = require('../backend/lib/cskh/format');
const { isLowValueMessage, CskhRuntime } = require('../backend/lib/cskh/runtime');
const { extractDocx, extractXlsx } = require('../backend/lib/cskh/docExtract');

/** Minimal valid ZIP builder (store=0) for testing .docx and .xlsx without external tools. */
function makeZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = zlib.deflateRawSync(Buffer.from(content, 'utf8'));
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(Buffer.byteLength(content, 'utf8'), 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(Buffer.byteLength(content, 'utf8'), 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

test('docExtract extracts text from .docx and .xlsx buffers', () => {
  const docx = makeZip({
    'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Gối cổ DOCTORLOAN N85</w:t></w:r></w:p><w:p><w:r><w:t>Giá 1.250.000đ</w:t></w:r></w:p></w:body></w:document>',
  });
  const docText = extractDocx(docx);
  assert.match(docText, /Gối cổ DOCTORLOAN N85/);
  assert.match(docText, /Giá 1\.250\.000đ/);

  const xlsx = makeZip({
    'xl/sharedStrings.xml': '<sst><si><t>Mã SP</t></si><si><t>DL-GOI-CO-N85</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>1250000</v></c></row></sheetData></worksheet>',
  });
  const xlsText = extractXlsx(xlsx);
  assert.match(xlsText, /Mã SP \| DL-GOI-CO-N85 \| 1250000/);
});

test('mirror indexes images without copying binaries, extracts docx, and enforces image path security', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zagi-v040-'));
  const proj = path.join(tmp, 'proj');
  const dataDir = path.join(tmp, 'data');
  const outside = path.join(tmp, 'secret.png');
  fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'images'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'private'), { recursive: true });
  fs.writeFileSync(outside, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  fs.writeFileSync(path.join(proj, 'images', 'goi-co.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  fs.writeFileSync(path.join(proj, 'private', 'hidden.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]));
  fs.writeFileSync(path.join(proj, 'docs', 'catalog.docx'), makeZip({
    'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Danh mục gối DOCTORLOAN</w:t></w:r></w:p></w:body></w:document>',
  }));

  const assistant = model.normalizeAssistant({
    id: 'anti-test',
    name: 'Anti Test',
    allowSendImages: true,
    maxImagesPerTurn: 4,
    folders: [{ shortName: 'doctorloan', path: proj, modules: ['docs', 'images'] }],
  });

  const stats = mirror.syncMirror(dataDir, assistant);
  assert.equal(stats.docs, 1);
  assert.equal(stats.images, 1);

  // Image binary was NOT copied into mirror, only indexed in _images-index.md
  assert.equal(fs.existsSync(path.join(stats.root, 'doctorloan', 'images', 'goi-co.png')), false);
  const idx = fs.readFileSync(path.join(stats.root, 'doctorloan', mirror.IMAGE_INDEX_FILE), 'utf8');
  assert.match(idx, /doctorloan\/images\/goi-co\.png/);
  assert.doesNotMatch(idx, /hidden\.png/);

  // Extracted docx is readable as .md inside mirror
  const extractedMd = fs.readFileSync(path.join(stats.root, 'doctorloan', 'docs', 'catalog.docx.md'), 'utf8');
  assert.match(extractedMd, /Danh mục gối DOCTORLOAN/);

  // Path security checks on resolveAssistantImage
  const ok = mirror.resolveAssistantImage(assistant, 'doctorloan/images/goi-co.png');
  assert.ok(ok && ok.mime === 'image/png' && ok.name === 'goi-co.png');
  assert.equal(mirror.resolveAssistantImage(assistant, 'doctorloan/private/hidden.png'), null);
  assert.equal(mirror.resolveAssistantImage(assistant, 'doctorloan/../secret.png'), null);
  assert.equal(mirror.resolveAssistantImage(assistant, outside), null);
  assert.equal(mirror.resolveAssistantImage(assistant, 'doctorloan/docs/catalog.docx'), null);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('format parses ẢNH GỬI KÈM and injects image instructions when allowSendImages is true', () => {
  const a = model.normalizeAssistant({ name: 'Anti', allowSendImages: true, maxImagesPerTurn: 3 });
  const sys = format.systemPrompt(a, { exposure: 'cskh', trees: {} });
  assert.match(sys, /_images-index\.md/);
  assert.match(sys, /ẢNH GỬI KÈM/);

  const parsed = format.parseAnswer([
    'Đây là ảnh gối cổ N85 cho anh xem nhé.',
    '[NỘI BỘ]',
    'LOẠI: hướng dẫn',
    'ĐỘ CHẮC: 95',
    'TÓM TẮT: Gửi ảnh gối cổ N85',
    'ẢNH GỬI KÈM:',
    '- doctorloan/images/goi-co.png',
    '- `doctorloan/images/goi-lung.jpg`',
    '- not-an-image.txt',
  ].join('\n'));
  assert.deepEqual(parsed.images, ['doctorloan/images/goi-co.png', 'doctorloan/images/goi-lung.jpg']);
});

test('isLowValueMessage filters stickers and short acknowledgements but keeps real questions', () => {
  assert.equal(isLowValueMessage({ msg_type: 'sticker', text: '[sticker]' }), true);
  assert.equal(isLowValueMessage({ msg_type: 'text', text: 'Dạ' }), true);
  assert.equal(isLowValueMessage({ msg_type: 'text', text: 'Vâng ạ' }), true);
  assert.equal(isLowValueMessage({ msg_type: 'text', text: 'Ok em' }), true);
  assert.equal(isLowValueMessage({ msg_type: 'text', text: '👍👍' }), true);
  assert.equal(isLowValueMessage({ msg_type: 'text', text: 'Gối cổ giá bao nhiêu?' }), false);
  assert.equal(isLowValueMessage({ msg_type: 'text', text: 'Chiều gửi bộ gối chỗ Dung nhé' }), false);
  assert.equal(isLowValueMessage({ msg_type: 'photo', text: '' }), false);
});

test('conversationSession invalidates session when assistant configHash changes', () => {
  const rt = new CskhRuntime({ engine: { log() {} }, zagi: {}, dataDir: os.tmpdir(), timers: false });
  rt.convSessions = {};
  const binding = { id: 'g_test1' };
  rt.convSessions[binding.id] = { sessionId: 'agy:11111111-1111-1111-1111-111111111111', at: Date.now(), turns: 1, configHash: 'oldhash123456789' };
  assert.equal(rt.conversationSession(binding, 'antigravity', 'oldhash123456789'), 'agy:11111111-1111-1111-1111-111111111111');
  assert.equal(rt.conversationSession(binding, 'antigravity', 'newhash987654321'), null);
});

test('lookup.preload({ awaitAll: true }) returns visual descriptions for attached images', async () => {
  const { startLookup } = require('../backend/lib/cskh/lookup');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zagi-v041-'));
  const mirrorDir = path.join(tmp, 'mirror');
  const inputDir = path.join(tmp, 'input');
  fs.mkdirSync(mirrorDir, { recursive: true });
  fs.mkdirSync(inputDir, { recursive: true });
  // Realistic JPEG photo (> INLINE_BYTES so preload views and inlines it)
  const jpeg = Buffer.alloc(20 * 1024, 0xaa);
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).copy(jpeg, 0);
  fs.writeFileSync(path.join(inputDir, '01-img.jpg'), jpeg);
  const lookup = await startLookup({
    mirrorRoot: mirrorDir,
    inputDir,
    view: async ({ name }) => `Ảnh minh hoạ chú hổ đu dây (${name})`,
  });
  try {
    const described = await lookup.preload({ awaitAll: true, timeoutMs: 5000 });
    assert.equal(described.length, 1);
    assert.match(described[0].name, /01-img\.jpg$/);
    assert.match(described[0].text, /chú hổ đu dây/);
  } finally {
    lookup.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
