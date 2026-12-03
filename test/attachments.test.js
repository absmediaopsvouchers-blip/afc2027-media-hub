'use strict';

/**
 * News documents are handed back out to every accredited journalist, so the
 * question these tests answer is not "did the upload work" but "can an upload
 * be something other than what it claims to be".
 *
 * A declared content type and a file extension are both claims made by the
 * uploader. Only the bytes are evidence, and the rule enforced here is that all
 * three have to agree before anything is stored.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const docs = require('../src/attachments');

// ---- fixtures ---------------------------------------------------------------

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from('body'), Buffer.from('\n%%EOF')]);
const DOC = Buffer.concat([
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  Buffer.alloc(64, 0),
]);
/** A ZIP that holds the Word document part — what a real .docx looks like. */
const DOCX = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from('....word/document.xml....', 'latin1'),
]);
/** A ZIP that does not: an .xlsx, a .jar, or an archive of anything at all. */
const ZIP = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from('....xl/workbook.xml....', 'latin1'),
]);

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const upload = (name, type, buf) => docs.validateDocumentUpload({
  name, type, dataBase64: Buffer.from(buf).toString('base64'),
});

/** The failure code, or 'OK' — keeps the assertions readable. */
const code = (r) => (r.ok ? 'OK' : r.code);

// ---- the happy path ---------------------------------------------------------

test('the three accepted formats go through, and are identified from the bytes', () => {
  const pdf = upload('Match notes.pdf', 'application/pdf', PDF);
  assert.equal(code(pdf), 'OK');
  assert.equal(pdf.attachment.mimeType, 'application/pdf');
  assert.equal(pdf.attachment.byteSize, PDF.length);
  assert.equal(pdf.attachment.sha256.length, 64, 'a checksum is recorded');
  assert.ok(Buffer.isBuffer(pdf.attachment.content));

  assert.equal(code(upload('Old release.doc', 'application/msword', DOC)), 'OK');
  assert.equal(code(upload('Release.docx', DOCX_MIME, DOCX)), 'OK');
});

test('a declared type is optional — the bytes are enough', () => {
  const r = upload('Match notes.pdf', '', PDF);
  assert.equal(code(r), 'OK');
  assert.equal(r.attachment.mimeType, 'application/pdf');
});

test('a data: URL is accepted, since that is what a FileReader produces', () => {
  const r = docs.validateDocumentUpload({
    name: 'Match notes.pdf',
    dataBase64: `data:application/pdf;base64,${PDF.toString('base64')}`,
  });
  assert.equal(code(r), 'OK');
  assert.equal(r.attachment.byteSize, PDF.length);
});

test('a charset parameter on the declared type does not break the comparison', () => {
  assert.equal(code(upload('notes.pdf', 'application/pdf; charset=binary', PDF)), 'OK');
});

// ---- the bytes are the authority -------------------------------------------

test('a Word document named .pdf is refused, not renamed', () => {
  // The extension is what a desktop uses to choose an application, so this
  // file would open in the wrong one. Silently correcting the name would hide
  // from the editor that the upload was wrong.
  assert.equal(code(upload('Release.pdf', 'application/pdf', DOCX)), 'FILE_TYPE_MISMATCH');
  assert.equal(code(upload('Release.pdf', '', DOCX)), 'EXTENSION_MISMATCH');
});

test('a plain ZIP cannot pass as a .docx on its signature alone', () => {
  // Every ZIP starts with the same four bytes, so the signature alone would
  // also admit an .xlsx, a .pptx or a .jar. The Word document part inside is
  // what makes the check mean "this is a Word document".
  assert.equal(code(upload('Release.docx', DOCX_MIME, ZIP)), 'UNSUPPORTED_FILE_TYPE');
});

test('an executable, a script and an image are all refused', () => {
  assert.equal(code(upload('setup.pdf', 'application/pdf', Buffer.from('MZ\x90\x00payload', 'latin1'))), 'UNSUPPORTED_FILE_TYPE');
  assert.equal(code(upload('notes.pdf', 'application/pdf', Buffer.from('#!/bin/sh\nrm -rf /\n'))), 'UNSUPPORTED_FILE_TYPE');
  assert.equal(code(upload('photo.pdf', 'application/pdf', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))), 'UNSUPPORTED_FILE_TYPE');
});

test('a PDF is not accepted under a Word type, or the other way round', () => {
  assert.equal(code(upload('notes.doc', 'application/msword', PDF)), 'FILE_TYPE_MISMATCH');
  assert.equal(code(upload('release.pdf', 'application/pdf', DOC)), 'FILE_TYPE_MISMATCH');
});

test('the .doc/.docx browser mix-up is tolerated, because the bytes still decide', () => {
  // Some browsers send either Word type for either Word file. That is a
  // browser quirk rather than a file pretending to be something else, so the
  // pair is accepted and the sniffed type wins — but the extension must still
  // match the real format.
  const r = upload('Release.docx', 'application/msword', DOCX);
  assert.equal(code(r), 'OK');
  assert.equal(r.attachment.mimeType, DOCX_MIME, 'stored as what it actually is');

  const r2 = upload('Old release.doc', DOCX_MIME, DOC);
  assert.equal(code(r2), 'OK');
  assert.equal(r2.attachment.mimeType, 'application/msword');

  // The tolerance does not extend to the extension.
  assert.equal(code(upload('Release.doc', 'application/msword', DOCX)), 'EXTENSION_MISMATCH');
});

// ---- size and encoding ------------------------------------------------------

test('nothing sent, and something that decodes to nothing, are both refused', () => {
  assert.equal(code(docs.validateDocumentUpload({ name: 'a.pdf' })), 'FILE_REQUIRED');
  assert.equal(code(docs.validateDocumentUpload({ name: 'a.pdf', dataBase64: '   ' })), 'FILE_REQUIRED');
  // A zero-byte file encodes to an empty string, so it is indistinguishable
  // from an empty body and reports FILE_REQUIRED.
  assert.equal(code(upload('a.pdf', 'application/pdf', Buffer.alloc(0))), 'FILE_REQUIRED');
  // Padding alone is well-formed base64 that decodes to no bytes.
  assert.equal(code(docs.validateDocumentUpload({ name: 'a.pdf', dataBase64: '==' })), 'FILE_EMPTY');
});

test('something that is not base64 is refused before anything is decoded', () => {
  assert.equal(code(docs.validateDocumentUpload({ name: 'a.pdf', dataBase64: 'not base64!!' })), 'NOT_BASE64');
  // A data: URL that is not declared base64 carries percent-encoded text.
  assert.equal(code(docs.validateDocumentUpload({ name: 'a.pdf', dataBase64: 'data:application/pdf,%25PDF-' })), 'NOT_BASE64');
});

test('an oversized upload is refused from its encoded length, before decoding', () => {
  // The point is that the server never materialises the file to find out it is
  // too big. A string of base64 is enough to know.
  const encoded = 'A'.repeat(Math.ceil(((docs.MAX_BYTES + 1024 * 1024) * 4) / 3));
  const r = docs.validateDocumentUpload({ name: 'big.pdf', type: 'application/pdf', dataBase64: encoded });
  assert.equal(code(r), 'FILE_TOO_LARGE');
  assert.match(r.error, /8 MB/);
});

// ---- filenames --------------------------------------------------------------

test('a filename cannot carry a path, and cannot break out of a header', () => {
  assert.equal(docs.safeFileName('..\\..\\windows\\system32\\evil.pdf'), 'evil.pdf');
  assert.equal(docs.safeFileName('/etc/passwd'), 'passwd');
  assert.equal(docs.safeFileName('re"port.pdf'), 'report.pdf');
  assert.equal(docs.safeFileName('re\r\nport.pdf'), 'report.pdf');
  assert.equal(docs.safeFileName('\u0000\u001fnotes.pdf'), 'notes.pdf');
  // A leading dot would make a hidden file and leave the name no stem.
  assert.equal(docs.safeFileName('...hidden.pdf'), 'hidden.pdf');
  assert.equal(docs.safeFileName('', 'pdf'), 'document.pdf');
  assert.equal(docs.safeFileName(null), 'document');
  assert.ok(docs.safeFileName('x'.repeat(400) + '.pdf').length <= 120);
});

test('the stored name is the sanitized one, and it still has to match the bytes', () => {
  const r = upload('..\\..\\Release notes.pdf', 'application/pdf', PDF);
  assert.equal(code(r), 'OK');
  assert.equal(r.attachment.name, 'Release notes.pdf');

  // Stripping the path must not be a way to smuggle the extension past the
  // check: what is left is what gets validated.
  assert.equal(code(upload('notes.pdf\\release.docx', 'application/pdf', PDF)), 'EXTENSION_MISMATCH');
});

test('Content-Disposition gives the name twice, so a non-Latin one survives', () => {
  const ascii = docs.contentDisposition('Release notes.pdf', true);
  assert.match(ascii, /^inline; filename="Release notes\.pdf"/);
  assert.match(ascii, /filename\*=UTF-8''Release%20notes\.pdf$/);

  const arabic = docs.contentDisposition('بيان.pdf', false);
  assert.match(arabic, /^attachment; /);
  // The ASCII copy is transliterated to underscores; the encoded copy carries
  // the real name.
  assert.match(arabic, /filename="_{4}\.pdf"/);
  assert.match(arabic, /filename\*=UTF-8''%D8/);

  // A quote in the name must not escape the quoted ASCII form.
  assert.ok(!docs.contentDisposition('a"b.pdf').includes('"a"b.pdf"'));
});

test('extensionOf reads the last extension, lower-cased', () => {
  assert.equal(docs.extensionOf('Report.PDF'), 'pdf');
  assert.equal(docs.extensionOf('a.tar.gz'), 'gz');
  assert.equal(docs.extensionOf('no-extension'), '');
  assert.equal(docs.extensionOf(''), '');
});

test('sniff identifies nothing it has not been taught', () => {
  assert.equal(docs.sniff(Buffer.from('%PDF-1.4')).mime, 'application/pdf');
  assert.equal(docs.sniff(Buffer.from('%PD')), null, 'a truncated signature is not a match');
  assert.equal(docs.sniff(Buffer.from('plain text')), null);
  assert.equal(docs.sniff('%PDF-1.4'), null, 'a string is not a buffer');
  assert.equal(docs.sniff(null), null);
});
