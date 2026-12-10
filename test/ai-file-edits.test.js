'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { zipSync, unzipSync } = require('fflate');
const { editBytes, captureAttachment, readAttachment, buildEditedFiles } = require('../src/ai/ai-file-edits');
const archive = files => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, Buffer.from(text)]))));
const workbook = () => archive({
  'xl/workbook.xml': '<workbook xmlns:r="urn:relationships"><sheets><sheet name="목록" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': '<worksheet><dimension ref="A1:D3"/><sheetData><row r="1"><c r="A1" s="4" t="s"><v>0</v></c><c r="C1" s="8"/></row><row r="2"><c r="A2" s="5"><f>SUM(B2:C2)</f><v>3</v></c></row><row r="3"/></sheetData><mergeCells><mergeCell ref="C1:D1"/></mergeCells></worksheet>',
  'xl/sharedStrings.xml': '<sst><si><t>담당자</t></si></sst>',
  'xl/styles.xml': '<styleSheet><fonts/></styleSheet>',
  'xl/drawings/drawing1.xml': '<drawing>preserved</drawing>'
});

test('code replacements are literal, preserve untouched text and reject missing or ambiguous matches', () => {
  const original = Buffer.from('\ufeffconst value = 1;\r\nconst untouched = true;\r\n');
  const edited = editBytes('app.js', original, [{ type: 'replace', find: 'value = 1', replace: 'value = 2' }]);
  assert.equal(edited.toString(), '\ufeffconst value = 2;\r\nconst untouched = true;\r\n');
  assert(original.toString().includes('value = 1'));
  assert.throws(() => editBytes('app.js', original, [{ type: 'replace', find: 'absent', replace: 'new' }]), /문구/u);
  assert.throws(() => editBytes('a.txt', Buffer.from('x x'), [{ type: 'replace', find: 'x', replace: 'y' }]), /여러/u);
  assert.equal(editBytes('a.txt', Buffer.from('x x'), [{ type: 'replace', find: 'x', replace: '$&', all: true }]).toString(), '$& $&');
  const utf16 = Buffer.concat([Buffer.from([255, 254]), Buffer.from('기존 이름', 'utf16le')]);
  assert.equal(editBytes('a.txt', utf16, [{ type: 'replace', find: '기존', replace: '새' }]).subarray(2).toString('utf16le'), '새 이름');
});

test('Word edits cross split runs while retaining run formatting, drawings and unrelated package parts', () => {
  const xml = '<w:document xmlns:w="urn:word"><w:body><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>품질</w:t></w:r><w:r><w:t>담당자</w:t></w:r></w:p><w:p><w:r><w:t>보존할 본문</w:t></w:r></w:p></w:body></w:document>';
  const original = archive({ 'word/document.xml': xml, 'word/styles.xml': '<styles/>', 'word/media/image1.png': 'unchanged bytes' });
  const files = unzipSync(editBytes('report.docx', original, [{ type: 'replace', find: '품질담당자', replace: '지도교수 선승상' }]));
  const result = Buffer.from(files['word/document.xml']).toString();
  assert(result.includes('<w:rPr><w:b/></w:rPr>'));
  assert(result.includes('지도교수 선승상'));
  assert(result.includes('보존할 본문'));
  assert.equal(Buffer.from(files['word/styles.xml']).toString(), '<styles/>');
  assert.equal(Buffer.from(files['word/media/image1.png']).toString(), 'unchanged bytes');
  assert.throws(() => editBytes('report.docx', original, [{ type: 'replace', find: '품질담당자', replace: 'one\ntwo' }]), /문단/u);
});

test('spreadsheet cell edits retain styles, formulas and shared strings and cannot target merge children', () => {
  const original = workbook();
  const files = unzipSync(editBytes('programs.xlsx', original, [
    { type: 'setCell', sheet: '목록', cell: 'C1', value: '최우혁' },
    { type: 'setCell', sheet: '목록', cell: 'B2', value: '=not a formula' },
    { type: 'setCell', sheet: '목록', cell: 'A3', value: 12 }
  ]));
  const xml = Buffer.from(files['xl/worksheets/sheet1.xml']).toString();
  assert(xml.includes('r="C1" s="8" t="inlineStr"'));
  assert(xml.includes('최우혁'));
  assert(xml.includes('<f>SUM(B2:C2)</f>'));
  assert(xml.includes('<t xml:space="preserve">=not a formula</t>'));
  assert(xml.includes('<c r="A3"><v>12</v></c>'));
  for (const name of ['xl/sharedStrings.xml', 'xl/styles.xml', 'xl/drawings/drawing1.xml']) assert.deepEqual(files[name], unzipSync(original)[name]);
  assert.throws(() => editBytes('programs.xlsx', original, [{ type: 'setCell', sheet: '목록', cell: 'D1', value: 'bad' }]), /병합/u);
  assert.throws(() => editBytes('programs.xlsx', original, [{ type: 'setCell', sheet: '다른 시트', cell: 'A1', value: 'bad' }]), /시트/u);
  assert.throws(() => editBytes('programs.xlsx', original, [{ type: 'setCell', sheet: '목록', cell: 'A99999999', value: 'bad' }]), /주소/u);
  const expanded = unzipSync(editBytes('programs.xlsx', original, [{ type: 'setCell', sheet: '목록', cell: 'F3', value: '추가' }]));
  assert(Buffer.from(expanded['xl/worksheets/sheet1.xml']).toString().includes('dimension ref="A1:F3"'));
});

test('save handler requires a generated file in the current chat and never overwrites an existing file', async t => {
  const vm = require('node:vm');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-ai-save-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'copy.txt');
  const handlers = {};
  const account = { chatHistory: { chats: [{ id: 'chat', messages: [{ role: 'assistant', files: [{ id: 'file', name: 'copy.txt' }] }] }] } };
  let current = account, canceled = false, dialogs = 0;
  const source = await fs.readFile(require.resolve('../src/main.js'), 'utf8');
  const start = source.indexOf("  bind('aiSaveFile'");
  vm.runInNewContext(source.slice(start, source.indexOf("  bind('aiChat'", start)), {
    bind: (name, callback) => { handlers[name] = callback; }, needAiAccount: () => current,
    aiFilesDirectory: () => directory, app: { getPath: () => directory }, window: null, path, fs,
    aiFiles: { readAttachment: async () => ({ bytes: Buffer.from('edited content') }) },
    dialog: { showSaveDialog: async () => { dialogs++; return { canceled, filePath: output }; } }
  });
  await assert.rejects(handlers.aiSaveFile('other', 'file'), /수정본/u);
  await assert.rejects(handlers.aiSaveFile('chat', 'unknown'), /수정본/u);
  assert.equal(dialogs, 0);
  assert.equal(await handlers.aiSaveFile('chat', 'file'), 'copy.txt');
  assert.equal(await fs.readFile(output, 'utf8'), 'edited content');
  await assert.rejects(handlers.aiSaveFile('chat', 'file'), /덮어쓰지/u);
  assert.equal(await fs.readFile(output, 'utf8'), 'edited content');
  canceled = true;
  assert.equal(await handlers.aiSaveFile('chat', 'file'), null);
  current = { chatHistory: { chats: [] } };
  await assert.rejects(handlers.aiSaveFile('chat', 'file'), /수정본/u);
});

test('captured attachments and generated copies persist independently without exposing or changing the original', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-ai-edits-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = await captureAttachment(root, 'hello.py', Buffer.from('print("old")\n'));
  const reply = '문구를 수정합니다.\n```sonac-file-edits\n' + JSON.stringify({ files: [
    { attachmentId: source.id, operations: [{ type: 'replace', find: 'old', replace: 'new' }] }
  ] }) + '\n```';
  const result = await buildEditedFiles(root, reply, new Set([source.id]));
  assert.equal(result.answer, '문구를 수정합니다.');
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].name, 'hello_수정본.py');
  assert.equal((await readAttachment(root, source.id)).bytes.toString(), 'print("old")\n');
  assert.equal((await readAttachment(root, result.files[0].id)).bytes.toString(), 'print("new")\n');
  await assert.rejects(readAttachment(root, '../outside'), /ID/u);
  assert.equal((await buildEditedFiles(root, reply, new Set())).files.length, 0);
  const incomplete = await buildEditedFiles(root, '```sonac-file-edits\n{"files":', new Set([source.id]));
  assert.equal(incomplete.files.length, 0);
  assert.match(incomplete.warnings[0], /완성/u);
});

test('spreadsheet attachment context provides actual sheet names and addresses for editing', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sonac-ai-sheet-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const descriptor = await captureAttachment(root, '목록.xlsx', workbook());
  assert.match(descriptor.text, /시트 "목록"/u);
  assert.match(descriptor.text, /A1="담당자"/u);
  assert.equal(descriptor.editable, true);
  assert.throws(() => editBytes('legacy.hwp', Buffer.from(''), [{ type: 'replace', find: 'x', replace: 'y' }]), /읽기/u);
});
