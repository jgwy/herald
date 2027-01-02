import {t as tr} from '../i18n/context.ts';
import {readFileSync, statSync} from 'node:fs';

const SUBSET_PREFIX_RE = /^[A-Z]{6}\+/;
const CJK_FONT_RE = /(?:Noto|SourceHan|Song|SimSun|SimHei|FangSong|KaiTi|PingFang|Hiragino|CJK|Ming|Hei|Kai|GB|SC|TC|JP|KR|#20)/i;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;

export type PdfCheckResult = {ok: true} | {ok: false; code: string; error: string};

/**
 * Fast pure-JS structural check on generated PDF attachments before sending to chat.
 * Catches truncated/invalid PDFs and unprefixed CFF/OpenType CJK font embeds (CID Type 0C without a 6-letter
 * subset prefix) that render blank or garbled on macOS Quartz, iOS, and Feishu viewers even when Poppler tolerates them.
 */
export function inspectPdfBuffer(buf: Buffer, name = 'document.pdf', totalBytes = buf.length): PdfCheckResult {
 if (totalBytes < 100 || !buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
  return {
   ok: false,
   code: 'PDF_INVALID',
   error: tr(
    'PDF attachment "{name}" is empty or has an invalid PDF header. Regenerate it cleanly before sending.',
    'PDF 附件「{name}」为空或文件头损坏，请重新生成后再发送。',
    {name},
   ),
  };
 }

 // Only scan the PDF dictionary/metadata bytes (or full buffer up to MAX_SCAN_BYTES).
 const text = buf.subarray(0, Math.min(buf.length, MAX_SCAN_BYTES)).toString('latin1');
 const hasFontFile3 = /\/FontFile3\b/.test(text);
 const hasIdentityH = /\/Identity-H\b|\/Type0\b/.test(text);

 if (hasFontFile3 && hasIdentityH) {
  const baseFonts = [...text.matchAll(/\/BaseFont\s*\/([^\s/<>\[\]()]+)/g)].map(m => m[1]);
  const brokenCjkFonts = [...new Set(baseFonts.filter(f => !SUBSET_PREFIX_RE.test(f) && CJK_FONT_RE.test(f)))];
  if (brokenCjkFonts.length > 0) {
   return {
    ok: false,
    code: 'PDF_UNPREFIXED_CFF_CJK',
    error: tr(
     'PDF "{name}" embeds CFF/OpenType CJK font(s) ({fonts}) without a valid subset prefix, which renders blank or garbled on macOS, iOS, and Feishu previews. Export with TrueType (.ttf) subsetting (e.g. LibreOffice `soffice --headless --convert-to pdf` or ReportLab TTFont) instead of manually subsetting .otf/CFF fonts.',
     'PDF「{name}」嵌入了未带标准子集前缀的 CFF/OpenType 中文字体（{fonts}），在 macOS、iOS 与飞书预览中会显示空白或乱码（即使 Linux pdftoppm 看似正常）。请改用 LibreOffice（`soffice --headless --convert-to pdf`）或 ReportLab + TrueType（.ttf）正常导出子集后重发，切勿对 .otf 字体手工 pyftsubset 拼装。',
     {name, fonts: brokenCjkFonts.slice(0, 3).join(', ')},
    ),
   };
  }
 }

 return {ok: true};
}

export function checkPdfAttachment(filePath: string, name?: string): PdfCheckResult {
 if (!/\.pdf$/i.test(name || filePath)) return {ok: true};
 try {
  const st = statSync(filePath);
  const buf = readFileSync(filePath);
  return inspectPdfBuffer(buf, name || filePath, st.size);
 } catch {
  return {ok: true};
 }
}
