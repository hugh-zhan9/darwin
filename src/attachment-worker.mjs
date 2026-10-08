import { parentPort, workerData } from 'node:worker_threads';
import { extname } from 'node:path';
import yauzl from 'yauzl';

const LIMIT = 100000;
// Check actual decompressed bytes, not just ZIP metadata, before document parsers allocate.
async function validateZip(bytes) {
  await new Promise((resolve, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
    if (error) return reject(error);
    let count = 0, total = 0;
    const fail = error => { zip.close(); reject(error); };
    zip.on('error', fail); zip.on('end', resolve);
    zip.on('entry', entry => {
      if (++count > 1000 || entry.uncompressedSize > 32 * 1024 * 1024 || entry.generalPurposeBitFlag & 1) return fail(new Error('ZIP limit'));
      zip.openReadStream(entry, (error, stream) => {
        if (error) return fail(error);
        stream.on('error', fail);
        stream.on('data', bytes => { total += bytes.length; if (total > 32 * 1024 * 1024) { stream.destroy(); fail(new Error('ZIP limit')); } });
        stream.on('end', () => zip.readEntry());
      });
    });
    zip.readEntry();
  }));
}
async function extract() {
  const bytes = Buffer.from(workerData.bytes), extension = extname(workerData.name).toLowerCase();
  let text = '', truncated = false;
  const append = value => { const next = String(value); if (text.length + next.length > LIMIT) truncated = true; text += next.slice(0, Math.max(0, LIMIT - text.length)); };
  if (['.docx', '.xlsx'].includes(extension)) await validateZip(bytes);
  if (extension === '.docx') {
    const mammoth = (await import('mammoth')).default;
    append((await mammoth.extractRawText({ buffer: bytes }, { externalFileAccess: false })).value);
  } else if (extension === '.xlsx') {
    const ExcelJS = (await import('exceljs')).default;
    const book = new ExcelJS.Workbook(); await book.xlsx.load(bytes);
    for (const sheet of book.worksheets) {
      append(`\n工作表：${sheet.name}\n`);
      sheet.eachRow(row => { if (text.length >= LIMIT) { truncated = true; return; } const values = []; row.eachCell({ includeEmpty: true }, cell => values.push(cell.text)); append(values.join('\t') + '\n'); });
    }
  } else if (extension === '.pdf') {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loading = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 });
    const doc = await loading.promise;
    try {
      for (let page = 1; page <= doc.numPages; page++) {
        if (text.length >= LIMIT) { truncated = true; break; }
        const content = await (await doc.getPage(page)).getTextContent();
        const words = content.items.map(item => item.str ?? '').join(' ').trim();
        if (words) append(`\n第 ${page} 页\n${words}\n`);
      }
    } finally { await loading.destroy(); }
  } else {
    if (bytes.includes(0)) throw new Error('Not text');
    append(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }
  return { text: text.trim().toWellFormed(), truncated };
}
if (parentPort) extract().then(result => parentPort.postMessage(result), () => parentPort.postMessage({ error: true }));
