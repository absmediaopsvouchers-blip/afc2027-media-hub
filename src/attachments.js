'use strict';

/**
 * Document attachments for News items: PDF, legacy Word (.doc) and modern
 * Word (.docx).
 *
 * Everything here is pure — no storage, no Express — so the rules can be unit
 * tested without a server or a database.
 *
 * The point of this module is that a declared content type is a claim by the
 * uploader, not a fact. Every file is sniffed, and the bytes have to agree with
 * both the declared type and the file extension before it is stored. That
 * matters because these files are handed back out to every accredited
 * journalist: an "innocent" extension over the wrong bytes is the oldest trick
 * for getting a browser to run something it shouldn't.
 */

const crypto = require('crypto');

/** 8 MB per file, decoded. Base64 inflates by ~4/3, so one upload stays well
 *  inside the server's 16 MB JSON body limit with room for the envelope. */
const MAX_BYTES = 8 * 1024 * 1024;

/** At most this many documents on one news item. */
const MAX_PER_NEWS = 6;

/**
 * The only three document types accepted, each with the extensions it may
 * carry and the signature its bytes must start with.
 *
 * `contains` is a second, structural requirement: a .docx is a ZIP container,
 * and every ZIP starts with the same four bytes, so the signature alone would
 * also admit an .xlsx, a .pptx, a .jar or a plain archive of anything at all.
 * Requiring the Word document part inside it is what makes the check mean
 * "this is a Word document" rather than "this is a zip".
 */
const TYPES = [
  {
    mime: 'application/pdf',
    label: 'PDF',
    extensions: ['pdf'],
    // "%PDF-"
    signature: Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]),
  },
  {
    mime: 'application/msword',
    label: 'Word document (.doc)',
    extensions: ['doc'],
    // OLE2 / Compound File Binary, which is what a pre-2007 .doc really is.
    signature: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  },
  {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    label: 'Word document (.docx)',
    extensions: ['docx'],
    // ZIP local file header, "PK\x03\x04".
    signature: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    contains: Buffer.from('word/document.xml', 'latin1'),
  },
];

const BY_MIME = new Map(TYPES.map((t) => [t.mime, t]));

/** Accepted MIME types, for an API response or a file picker's accept list. */
const ALLOWED_MIME_TYPES = TYPES.map((t) => t.mime);

/** Accepted extensions, in the ".pdf, .doc, .docx" form a message can use. */
const ALLOWED_EXTENSIONS = TYPES.flatMap((t) => t.extensions);

/** Lower-cased extension of a filename, without the dot. '' when there is none. */
function extensionOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || '').trim());
  return m ? m[1].toLowerCase() : '';
}

/**
 * Identify a buffer by its bytes alone, ignoring any claim made about it.
 * @returns {object|null} the TYPES entry, or null if it is none of them
 */
function sniff(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  for (const type of TYPES) {
    if (buf.length < type.signature.length) continue;
    if (!buf.subarray(0, type.signature.length).equals(type.signature)) continue;
    if (type.contains && buf.indexOf(type.contains) === -1) continue;
    return type;
  }
  return null;
}

/**
 * Strip a client-supplied filename down to something safe to store, echo in a
 * header and offer as a download.
 *
 * Removes any directory part (a browser can send "..\\..\\evil.pdf"), control
 * characters, and the quote and newline characters that would otherwise let a
 * filename break out of the Content-Disposition header it is placed in.
 */
function safeFileName(name, fallbackExtension) {
  let s = String(name == null ? '' : name);
  // Take the last path segment, whichever separator was used.
  s = s.split(/[\\/]/).pop();
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/["\r\n]/g, '');
  s = s.trim().slice(0, 120).trim();
  // A leading dot would make a hidden file and gives the name no stem.
  s = s.replace(/^\.+/, '');
  if (!s) s = fallbackExtension ? `document.${fallbackExtension}` : 'document';
  return s;
}

/**
 * Validate one uploaded document.
 *
 * @param {object} input
 * @param {string} input.name        the filename as the browser reported it
 * @param {string} [input.type]      the declared MIME type (optional)
 * @param {string} input.dataBase64  the file, base64-encoded (a data: URL is
 *                                   accepted too, and its prefix is stripped)
 * @returns {{ok: true, attachment: {name, mimeType, byteSize, sha256, content}}
 *          |{ok: false, code: string, error: string}}
 */
function validateDocumentUpload(input) {
  const raw = input || {};
  const declared = String(raw.type || '').trim().toLowerCase().split(';')[0];

  let base64 = String(raw.dataBase64 == null ? '' : raw.dataBase64).trim();
  if (!base64) {
    return { ok: false, code: 'FILE_REQUIRED', error: 'Please choose a file to upload.' };
  }
  // Accept a data: URL as well as bare base64, since that is what a
  // FileReader.readAsDataURL() gives the browser for free.
  const dataUrl = /^data:([^;,]*)(;[^,]*)?,/.exec(base64);
  if (dataUrl) {
    if (!/;base64/i.test(dataUrl[2] || '')) {
      return { ok: false, code: 'NOT_BASE64', error: 'The file must be base64-encoded.' };
    }
    base64 = base64.slice(dataUrl[0].length);
  }
  base64 = base64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    return { ok: false, code: 'NOT_BASE64', error: 'The file must be base64-encoded.' };
  }

  // Check the encoded length before decoding, so an oversized upload is
  // refused without first materialising it in memory.
  if (Math.floor((base64.length * 3) / 4) > MAX_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      error: `Files must be ${Math.floor(MAX_BYTES / (1024 * 1024))} MB or smaller.`,
    };
  }

  const content = Buffer.from(base64, 'base64');
  if (!content.length) {
    return { ok: false, code: 'FILE_EMPTY', error: 'That file is empty.' };
  }
  if (content.length > MAX_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      error: `Files must be ${Math.floor(MAX_BYTES / (1024 * 1024))} MB or smaller.`,
    };
  }

  // The bytes decide what this is.
  const sniffed = sniff(content);
  if (!sniffed) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FILE_TYPE',
      error: `Only ${ALLOWED_EXTENSIONS.map((e) => '.' + e).join(', ')} files can be attached.`,
    };
  }

  // A declared type that disagrees with the bytes is a rejection, not something
  // to quietly correct: whichever of the two is wrong, the upload is not what
  // it says it is.
  if (declared && declared !== sniffed.mime) {
    // .doc and .docx are both "Word" to some browsers, which send the wrong one
    // of the pair. That is a browser quirk rather than a mismatch worth
    // refusing, so the pair is tolerated and the sniffed type wins.
    const wordPair = BY_MIME.has(declared) && declared !== 'application/pdf' && sniffed.mime !== 'application/pdf';
    if (!wordPair) {
      return {
        ok: false,
        code: 'FILE_TYPE_MISMATCH',
        error: `That file is a ${sniffed.label}, but it was sent as ${declared}.`,
      };
    }
  }

  const name = safeFileName(raw.name, sniffed.extensions[0]);
  const ext = extensionOf(name);

  // The extension is what a desktop uses to pick an application, so a .pdf
  // holding a Word document would open in the wrong one — or in something
  // unexpected. Renaming it for the uploader would be worse than refusing.
  if (!sniffed.extensions.includes(ext)) {
    return {
      ok: false,
      code: 'EXTENSION_MISMATCH',
      error: `That file is a ${sniffed.label}, so it must be named ${sniffed.extensions.map((e) => '.' + e).join(' or ')}.`,
    };
  }

  return {
    ok: true,
    attachment: {
      name,
      mimeType: sniffed.mime,
      byteSize: content.length,
      // Lets a client skip a re-download, and makes a corrupted row obvious.
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
      content,
    },
  };
}

/**
 * The value for a Content-Disposition header, with the filename given twice:
 * a plain ASCII form for old clients and the RFC 5987 encoded form for
 * everything else, which is how a non-Latin filename survives the trip.
 */
function contentDisposition(name, inline) {
  const safe = safeFileName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

module.exports = {
  MAX_BYTES,
  MAX_PER_NEWS,
  ALLOWED_MIME_TYPES,
  ALLOWED_EXTENSIONS,
  sniff,
  safeFileName,
  extensionOf,
  validateDocumentUpload,
  contentDisposition,
};
