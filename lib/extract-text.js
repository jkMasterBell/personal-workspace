/**
 * 本地文档正文抽取：PDF / PPTX / DOCX / XLSX / 文本文件
 * 零构建，运行时按需加载 pdf-parse 与 jszip；仅由 8081 本地桥接调用。
 */
'use strict';
const fs = require('fs');
const path = require('path');

// 与前端/桥接的拖放上限保持一致（120MB），避免大文件能归档却无法做 AI 正文抽取
const MAX_FILE_BYTES = 120 * 1024 * 1024;
const CACHE_LIMIT = 24;
const cache = new Map();

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
function stripTags(s) { return decodeEntities(String(s || '').replace(/<[^>]+>/g, '')); }
function cleanLines(text) {
  return String(text || '').replace(/\r\n?/g, '\n')
    .split('\n').map(x => x.replace(/[\t\u00a0]+/g, ' ').replace(/ {2,}/g, ' ').trim())
    .filter(Boolean).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function zipEntries(zip) {
  return Object.keys(zip.files).filter(k => !zip.files[k].dir).sort();
}
function numOf(name) {
  const m = /(\d+)\.(?:xml|rels)$/i.exec(name);
  return m ? Number(m[1]) : 0;
}

async function extractPdf(buf) {
  // 直接引用实现文件，避开 pdf-parse 1.x index.js 的示例测试文件读取
  const parse = require('pdf-parse/lib/pdf-parse.js');
  const out = await parse(buf, { max: 60 });
  return { text: cleanLines(out.text || ''), meta: { pages: out.numpages || 0 } };
}
async function extractPptx(zip) {
  const slides = zipEntries(zip).filter(k => /^ppt\/slides\/slide\d+\.xml$/i.test(k)).sort((a, b) => numOf(a) - numOf(b));
  const parts = [];
  for (let i = 0; i < slides.length; i++) {
    const xml = await zip.file(slides[i]).async('string');
    const paras = [];
    const re = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let m;
    while ((m = re.exec(xml))) {
      const ts = [];
      const tre = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
      let t;
      while ((t = tre.exec(m[1]))) ts.push(decodeEntities(t[1]));
      const line = ts.join('').trim();
      if (line) paras.push(line);
    }
    if (paras.length) parts.push('[幻灯片 ' + (i + 1) + ']\n' + paras.join('\n'));
  }
  return { text: cleanLines(parts.join('\n\n')), meta: { slides: slides.length } };
}
async function extractDocx(zip) {
  const files = zipEntries(zip).filter(k => /^word\/(document|header\d*|footer\d*)\.xml$/i.test(k));
  const parts = [];
  for (const f of files) {
    const xml = await zip.file(f).async('string');
    const paras = [];
    const re = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
    let m;
    while ((m = re.exec(xml))) {
      const ts = [];
      const tre = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
      let t;
      while ((t = tre.exec(m[1]))) ts.push(decodeEntities(t[1]));
      const line = ts.join('').trim();
      if (line) paras.push(line);
    }
    if (paras.length) parts.push(paras.join('\n'));
  }
  return { text: cleanLines(parts.join('\n\n')), meta: {} };
}
async function extractXlsx(zip) {
  const ssXml = zip.file('xl/sharedStrings.xml') ? await zip.file('xl/sharedStrings.xml').async('string') : '';
  const shared = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let si;
  while ((si = siRe.exec(ssXml))) {
    const ts = [];
    const tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tre.exec(si[1]))) ts.push(decodeEntities(t[1]));
    shared.push(ts.join(''));
  }
  const sheets = zipEntries(zip).filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => numOf(a) - numOf(b));
  const parts = [];
  for (const f of sheets) {
    const xml = await zip.file(f).async('string');
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let r;
    while ((r = rowRe.exec(xml))) {
      const cells = [];
      const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let c;
      while ((c = cRe.exec(r[1]))) {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(c[2]);
        const inline = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(c[2]);
        let val = inline ? stripTags(inline[1]) : (v ? decodeEntities(v[1]) : '');
        if (/\bt="s"/.test(c[1]) && val !== '') val = shared[Number(val)] || '';
        cells.push(val.trim());
      }
      const line = cells.join('\t').replace(/\t+$/, '').trim();
      if (line) rows.push(line);
    }
    if (rows.length) parts.push(rows.join('\n'));
  }
  return { text: cleanLines(parts.join('\n\n')), meta: { sheets: sheets.length } };
}

async function extractTextFromFile(absPath, maxChars) {
  const stat = await fs.promises.stat(absPath);
  if (!stat.isFile()) throw new Error('不是文件');
  if (stat.size > MAX_FILE_BYTES) throw new Error('文件超过 120MB 上限');
  const key = path.resolve(absPath);
  const hit = cache.get(key);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.result;

  const ext = path.extname(absPath).toLowerCase();
  let result;
  if (ext === '.pdf') {
    result = await extractPdf(await fs.promises.readFile(absPath));
  } else if (['.pptx', '.docx', '.xlsx'].includes(ext)) {
    const JSZip = require('jszip');
    const zip = await JSZip.loadAsync(await fs.promises.readFile(absPath));
    if (ext === '.pptx') result = await extractPptx(zip);
    else if (ext === '.docx') result = await extractDocx(zip);
    else result = await extractXlsx(zip);
  } else if (/^\.(md|markdown|txt|text|log|json|jsonl|yaml|yml|toml|ini|cfg|conf|csv|jsx?|tsx?|py|java|c|h|cpp|hpp|cs|go|rs|php|rb|sh|bat|ps1|sql|html?|css|scss|less|xml|svg)$/.test(ext)) {
    result = { text: cleanLines(await fs.promises.readFile(absPath, 'utf8')), meta: {} };
  } else if (['.ppt', '.doc', '.xls'].includes(ext)) {
    throw new Error('旧版二进制 Office 格式不支持，请另存为 .pptx / .docx / .xlsx');
  } else {
    throw new Error('暂不支持的格式：' + (ext || '无扩展名'));
  }
  const limit = Math.max(1000, Math.min(200000, Number(maxChars) || 60000));
  if (result.text.length > limit) {
    result.truncated = true;
    result.text = result.text.slice(0, limit);
  }
  result.ext = ext;
  result.chars = result.text.length;
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, result });
  return result;
}

module.exports = { extractTextFromFile };
