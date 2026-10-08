import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { extractAttachment, MAX_INPUT_FILE } from '../src/attachments.mjs';

test('text/CSV, DOCX and XLSX yield bounded text without executing formulas', async () => {
  assert.equal((await extractAttachment({ name: 'data.csv', bytes: Buffer.from('name,value\n张三,42') })).text, 'name,value\n张三,42');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>报告正文</w:t></w:r></w:p></w:body></w:document>');
  assert.match((await extractAttachment({ name: 'report.docx', bytes: await zip.generateAsync({ type: 'nodebuffer' }) })).text, /报告正文/);
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('报告');
  sheet.addRow(['姓名', '数值']); sheet.addRow(['张三', 42]); sheet.getCell('C2').value = { formula: '1+1', result: 2 };
  const text = (await extractAttachment({ name: 'report.xlsx', bytes: Buffer.from(await book.xlsx.writeBuffer()) })).text;
  assert.match(text, /工作表：报告/); assert.match(text, /张三\t42\t2/);
});
test('PDF text extraction handles a real document', async () => {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const content = 'BT /F1 12 Tf 20 100 Td (Hello gateway) Tj ET';
  objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  let pdf = '%PDF-1.4\n', offsets = [0];
  for (const [i, object] of objects.entries()) { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  assert.match((await extractAttachment({ name: 'report.pdf', bytes: Buffer.from(pdf) })).text, /Hello gateway/);
});
test('invalid, oversized, ZIP expansion, truncation and cancellation are bounded', async () => {
  for (const file of [{ name: 'bad.exe', bytes: Buffer.from('x') }, { name: '../a.txt', bytes: Buffer.from('x') }, { name: 'a.txt', bytes: Buffer.alloc(MAX_INPUT_FILE + 1) }, { name: 'a.txt', bytes: Buffer.alloc(0) }]) assert.throws(() => extractAttachment(file));
  await assert.rejects(extractAttachment({ name: 'bad.pdf', bytes: Buffer.from('not PDF') }));
  await assert.rejects(extractAttachment({ name: 'bad.txt', bytes: Buffer.from([0xff]) }));
  const result = await extractAttachment({ name: 'long.txt', bytes: Buffer.from('a'.repeat(100001)) });
  assert.equal(result.text.length, 100000); assert.equal(result.truncated, true);
  const zip = new JSZip(); zip.file('bomb', 'a'.repeat(33 * 1024 * 1024));
  await assert.rejects(extractAttachment({ name: 'bomb.docx', bytes: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) }));
  const controller = new AbortController(), pending = extractAttachment({ name: 'a.txt', bytes: Buffer.from('x') }, { signal: controller.signal });
  controller.abort(); await assert.rejects(pending, /取消/);
  await assert.rejects(extractAttachment({ name: 'a.txt', bytes: Buffer.from('x') }, { timeoutMs: 1 }), /超时/);
});
