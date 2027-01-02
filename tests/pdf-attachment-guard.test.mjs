import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectPdfBuffer} from '../core/container/pdf-check.ts';

test('inspectPdfBuffer accepts valid TrueType and properly subsetted CFF PDFs', () => {
 const validTtf = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /BaseFont /AAAAAA+STSongti-SC-Regular /FontFile2 2 0 R >> endobj\n' + 'x'.repeat(200),
  'latin1',
 );
 assert.deepEqual(inspectPdfBuffer(validTtf, 'contract.pdf'), {ok: true});

 const validSubsetCff = Buffer.from(
  '%PDF-1.5\n1 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /BaseFont /ABCDEF+NotoSerifCJKsc-Regular /FontFile3 2 0 R >> endobj\n' + 'x'.repeat(200),
  'latin1',
 );
 assert.deepEqual(inspectPdfBuffer(validSubsetCff, 'paper.pdf'), {ok: true});
});

test('inspectPdfBuffer rejects unprefixed CFF/OpenType CJK embeds and truncated PDFs', () => {
 const brokenCff = Buffer.from(
  '%PDF-1.7\n1 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /BaseFont /NotoSerifCJKsc-Regular /FontFile3 5 0 R >> endobj\n' + 'x'.repeat(200),
  'latin1',
 );
 const r1 = inspectPdfBuffer(brokenCff, 'broken.pdf');
 assert.equal(r1.ok, false);
 if (!r1.ok) {
  assert.equal(r1.code, 'PDF_UNPREFIXED_CFF_CJK');
  assert.match(r1.error, /TrueType|LibreOffice/i);
 }

 const truncated = Buffer.from('not a pdf', 'latin1');
 const r2 = inspectPdfBuffer(truncated, 'empty.pdf');
 assert.equal(r2.ok, false);
 if (!r2.ok) assert.equal(r2.code, 'PDF_INVALID');
});
