/*
 * Portability: dependency-free ZIP archives, import planning for common docs
 * generators, and backup export / validate / restore planning (Phase 14).
 *
 * Everything here is pure TypeScript that runs in the browser and in Node:
 * no `node:zlib`, no `Buffer`, no DOM. Deflate-compressed ZIP entries need an
 * injected inflater (sync `inflateRawSync`) or `readZipAsync`, which uses the
 * platform `DecompressionStream('deflate-raw')` when available. Our own
 * archives are written with method 0 (stored), so reading them never needs
 * an inflater.
 *
 * Safety rules:
 * - archives are validated (paths, duplicates, symlinks, encryption, entry
 *   count/size/ratio limits) before any entry is extracted;
 * - imports and restored pages/assets only ever plan creates (expected blob
 *   SHA null); restore merges CMS JSON and projects.json without replacing
 *   existing entries, using the pinned existing blob SHA for updates and
 *   skipping/reporting collisions.
 */
import { parseDocument, stringify } from 'yaml';
import { CMS_PATHS } from './models.ts';
import type {
  BlocksData,
  CmsSnippet,
  CmsTemplate,
  FolderMetadata,
  FoldersData,
  RedirectRule,
  RedirectsData,
  ReusableBlock,
  SnippetsData,
  TemplatesData,
} from './models.ts';
import {
  customTemplatesOnly,
  isRecord,
  validateBlocksData,
  validateFolderMetadataPath,
  validateFoldersData,
  validateSnippetsData,
  validateTemplatesData,
} from './content.ts';
import { normalizeRedirectSource, validateRedirectRules, validateRedirectsData } from './redirects.ts';
import { joinPage, parseFrontmatter, splitPage } from '../editor/frontmatter.ts';
import { validateProjectSlug } from '../console/page-paths.ts';
import { FALLBACK_ACCENT, FALLBACK_ACCENT_LIGHT, hexColor } from '../project-meta.ts';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8');
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });

function encodeText(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

function decodeText(data: string | Uint8Array): string {
  return typeof data === 'string' ? data : UTF8_DECODER.decode(data);
}

/* ===================================================================== base64 */

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP: Record<string, number> = {};
for (let index = 0; index < B64_ALPHABET.length; index += 1) B64_LOOKUP[B64_ALPHABET[index]] = index;

/** Encode bytes as standard base64 without relying on Buffer or btoa. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const c = index + 2 < bytes.length ? bytes[index + 2] : 0;
    out += B64_ALPHABET[a >> 2] + B64_ALPHABET[((a & 3) << 4) | (b >> 4)];
    out += index + 1 < bytes.length ? B64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    out += index + 2 < bytes.length ? B64_ALPHABET[c & 63] : '=';
  }
  return out;
}

/** Decode standard base64. Throws a clear error on malformed input. */
export function base64ToBytes(text: string): Uint8Array {
  const clean = String(text ?? '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new Error('Invalid base64 data.');
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const length = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(length);
  let position = 0;
  for (let index = 0; index < clean.length; index += 4) {
    const c0 = B64_LOOKUP[clean[index]];
    const c1 = B64_LOOKUP[clean[index + 1]];
    const c2 = clean[index + 2] === '=' ? 0 : B64_LOOKUP[clean[index + 2]];
    const c3 = clean[index + 3] === '=' ? 0 : B64_LOOKUP[clean[index + 3]];
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (position < length) out[position++] = (triple >> 16) & 0xff;
    if (position < length) out[position++] = (triple >> 8) & 0xff;
    if (position < length) out[position++] = triple & 0xff;
  }
  return out;
}

/* ======================================================================== zip */

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CENTRAL_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_UNIX_REGULAR_FILE = ((0o100644 << 16) >>> 0);

export type ZipErrorCode =
  | 'invalid-format'
  | 'unsupported'
  | 'encrypted'
  | 'zip64'
  | 'limit'
  | 'path'
  | 'duplicate'
  | 'crc'
  | 'size'
  | 'inflate';

export class ZipError extends Error {
  readonly code: ZipErrorCode;

  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Standard CRC-32 (IEEE) of bytes or the UTF-8 bytes of a string. */
export function crc32(data: Uint8Array | string): number {
  const bytes = typeof data === 'string' ? UTF8_ENCODER.encode(data) : data;
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = Math.min(12, Math.max(1, date.getUTCMonth() + 1));
  const day = Math.min(31, Math.max(1, date.getUTCDate()));
  const hours = Math.min(23, Math.max(0, date.getUTCHours()));
  const minutes = Math.min(59, Math.max(0, date.getUTCMinutes()));
  const seconds = Math.min(59, Math.max(0, date.getUTCSeconds()));
  return {
    time: (hours << 11) | (minutes << 5) | Math.floor(seconds / 2),
    date: ((year - 1980) << 9) | (month << 5) | day,
  };
}

/** Validate and normalise a relative archive path. Backslashes become slashes. */
function normaliseZipPath(raw: unknown, allowTrailingSlash = false): string {
  if (typeof raw !== 'string') throw new ZipError('path', 'ZIP entry path must be text.');
  const slashed = raw.replace(/\\/g, '/');
  if (!slashed) throw new ZipError('path', 'ZIP entries need a non-empty path.');
  if (/[\u0000-\u001f\u007f]/.test(slashed)) throw new ZipError('path', 'ZIP entry path contains control characters.');
  if (slashed.length > 1024) throw new ZipError('path', 'ZIP entry path is too long.');
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
    throw new ZipError('path', 'Absolute ZIP entry paths are not allowed: ' + JSON.stringify(raw));
  }
  const body = allowTrailingSlash ? slashed.replace(/\/+$/, '') : slashed;
  if (allowTrailingSlash && !body) throw new ZipError('path', 'Invalid ZIP directory entry.');
  if (body.endsWith('/')) throw new ZipError('path', 'ZIP file entry paths cannot end with a slash: ' + JSON.stringify(raw));
  const parts = body.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new ZipError('path', 'ZIP entry path contains an unsafe segment: ' + JSON.stringify(raw));
    }
    if (part.length > 255) throw new ZipError('path', 'ZIP entry path segment is too long.');
  }
  return parts.join('/');
}

export interface ZipEntryInput {
  path: string;
  data: Uint8Array | string;
}

export interface ZipCreateOptions {
  /** Modification time stored in headers. Defaults to 1980-01-01 00:00:00 UTC for reproducible archives. */
  date?: Date;
}

/**
 * Create a stored (method 0) ZIP archive with UTF-8 names and a central
 * directory. Paths are validated; duplicate and case-insensitive colliding
 * paths are rejected. ZIP64 is not supported.
 */
export function createZip(entries: readonly ZipEntryInput[], options: ZipCreateOptions = {}): Uint8Array {
  if (!Array.isArray(entries)) throw new ZipError('invalid-format', 'ZIP entries must be a list.');
  if (entries.length > 0xfffe) throw new ZipError('limit', 'Too many files for a non-ZIP64 archive.');
  const stamp = dosDateTime(options.date instanceof Date && !Number.isNaN(options.date.getTime()) ? options.date : new Date(Date.UTC(1980, 0, 1)));
  const seen = new Map<string, string>();
  const prepared: Array<{ path: string; nameBytes: Uint8Array; data: Uint8Array; crc: number; offset: number }> = [];
  let offset = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new ZipError('invalid-format', 'ZIP entry must be an object.');
    const path = normaliseZipPath(entry.path);
    const lower = path.toLowerCase();
    const existing = seen.get(lower);
    if (existing !== undefined) {
      throw new ZipError('duplicate', 'Duplicate ZIP entry path "' + path + '"' + (existing !== path ? ' collides with "' + existing + '"' : '') + '.');
    }
    for (let slash = lower.indexOf('/'); slash >= 0; slash = lower.indexOf('/', slash + 1)) {
      const ancestor = seen.get(lower.slice(0, slash));
      if (ancestor !== undefined) throw new ZipError('duplicate', 'ZIP entry "' + path + '" conflicts with file "' + ancestor + '".');
    }
    for (const existingLower of seen.keys()) {
      if (existingLower.startsWith(lower + '/')) {
        throw new ZipError('duplicate', 'ZIP entry "' + path + '" conflicts with "' + seen.get(existingLower) + '" used as a folder.');
      }
    }
    seen.set(lower, path);
    const nameBytes = encodeText(path);
    if (nameBytes.length > 0xffff) throw new ZipError('path', 'ZIP entry path is too long.');
    const data = typeof entry.data === 'string' ? encodeText(entry.data) : entry.data;
    if (!(data instanceof Uint8Array)) throw new ZipError('invalid-format', 'ZIP entry "' + path + '" data must be bytes or text.');
    if (data.length > 0xfffffffe) throw new ZipError('unsupported', 'ZIP entry "' + path + '" is too large (ZIP64 is not supported).');
    if (offset + 30 + nameBytes.length + data.length > 0xfffffffe) {
      throw new ZipError('unsupported', 'Archive is too large (ZIP64 is not supported).');
    }
    prepared.push({ path, nameBytes, data, crc: crc32(data), offset });
    offset += 30 + nameBytes.length + data.length;
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const entry of prepared) centralSize += 46 + entry.nameBytes.length;
  const total = centralStart + centralSize + 22;
  if (total > 0xffffffff) throw new ZipError('unsupported', 'Archive is too large (ZIP64 is not supported).');

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  const writeU16 = (at: number, value: number): void => view.setUint16(at, value & 0xffff, true);
  const writeU32 = (at: number, value: number): void => view.setUint32(at, value >>> 0, true);

  for (const entry of prepared) {
    writeU32(entry.offset, ZIP_LOCAL_SIG);
    writeU16(entry.offset + 4, 20);
    writeU16(entry.offset + 6, ZIP_UTF8_FLAG);
    writeU16(entry.offset + 8, 0);
    writeU16(entry.offset + 10, stamp.time);
    writeU16(entry.offset + 12, stamp.date);
    writeU32(entry.offset + 14, entry.crc);
    writeU32(entry.offset + 18, entry.data.length);
    writeU32(entry.offset + 22, entry.data.length);
    writeU16(entry.offset + 26, entry.nameBytes.length);
    writeU16(entry.offset + 28, 0);
    out.set(entry.nameBytes, entry.offset + 30);
    out.set(entry.data, entry.offset + 30 + entry.nameBytes.length);
  }

  let cursor = centralStart;
  for (const entry of prepared) {
    writeU32(cursor, ZIP_CENTRAL_SIG);
    writeU16(cursor + 4, (3 << 8) | 20);
    writeU16(cursor + 6, 20);
    writeU16(cursor + 8, ZIP_UTF8_FLAG);
    writeU16(cursor + 10, 0);
    writeU16(cursor + 12, stamp.time);
    writeU16(cursor + 14, stamp.date);
    writeU32(cursor + 16, entry.crc);
    writeU32(cursor + 20, entry.data.length);
    writeU32(cursor + 24, entry.data.length);
    writeU16(cursor + 28, entry.nameBytes.length);
    writeU16(cursor + 30, 0);
    writeU16(cursor + 32, 0);
    writeU16(cursor + 34, 0);
    writeU16(cursor + 36, 0);
    writeU32(cursor + 38, ZIP_UNIX_REGULAR_FILE);
    writeU32(cursor + 42, entry.offset);
    out.set(entry.nameBytes, cursor + 46);
    cursor += 46 + entry.nameBytes.length;
  }

  writeU32(cursor, ZIP_EOCD_SIG);
  writeU16(cursor + 4, 0);
  writeU16(cursor + 6, 0);
  writeU16(cursor + 8, prepared.length);
  writeU16(cursor + 10, prepared.length);
  writeU32(cursor + 12, centralSize);
  writeU32(cursor + 16, centralStart);
  writeU16(cursor + 20, 0);
  return out;
}

export interface ZipReadLimits {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  maxCompressionRatio?: number;
}

export interface ZipReadOptions {
  limits?: ZipReadLimits;
  /** Synchronous raw-deflate inflater. Required by `readZip` for method-8 entries. */
  inflateRawSync?: (data: Uint8Array) => Uint8Array;
}

export interface ZipEntry {
  path: string;
  data: Uint8Array;
  method: 0 | 8;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
}

export const ZIP_DEFAULT_LIMITS = Object.freeze({
  maxEntries: 500,
  maxTotalBytes: 50 * 1024 * 1024,
  maxEntryBytes: 10 * 1024 * 1024,
  maxCompressionRatio: 100,
});

interface ResolvedZipLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
  maxCompressionRatio: number;
}

function resolveZipLimits(limits?: ZipReadLimits): ResolvedZipLimits {
  const pick = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  return {
    maxEntries: Math.floor(pick(limits?.maxEntries, ZIP_DEFAULT_LIMITS.maxEntries)),
    maxTotalBytes: Math.floor(pick(limits?.maxTotalBytes, ZIP_DEFAULT_LIMITS.maxTotalBytes)),
    maxEntryBytes: Math.floor(pick(limits?.maxEntryBytes, ZIP_DEFAULT_LIMITS.maxEntryBytes)),
    maxCompressionRatio: pick(limits?.maxCompressionRatio, ZIP_DEFAULT_LIMITS.maxCompressionRatio),
  };
}

interface ParsedZipEntry {
  path: string;
  method: 0 | 8;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  dataStart: number;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

/** Parse and validate the central directory. Nothing is inflated here. */
function inspectZip(bytes: Uint8Array, rawLimits?: ZipReadLimits): { entries: ParsedZipEntry[]; limits: ResolvedZipLimits } {
  if (!(bytes instanceof Uint8Array)) throw new ZipError('invalid-format', 'ZIP archive must be a Uint8Array.');
  const limits = resolveZipLimits(rawLimits);
  if (bytes.length < 22) throw new ZipError('invalid-format', 'The file is too small to be a ZIP archive.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let eocd = -1;
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  for (let position = bytes.length - 22; position >= lowest; position -= 1) {
    if (readU32(view, position) === ZIP_EOCD_SIG && position + 22 + readU16(view, position + 20) === bytes.length) {
      eocd = position;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('invalid-format', 'The file is not a ZIP archive (end of central directory not found).');

  const diskNumber = readU16(view, eocd + 4);
  const centralDisk = readU16(view, eocd + 6);
  const entriesOnDisk = readU16(view, eocd + 8);
  const totalEntries = readU16(view, eocd + 10);
  const centralSize = readU32(view, eocd + 12);
  const centralOffset = readU32(view, eocd + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipError('unsupported', 'Multi-disk ZIP archives are not supported.');
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new ZipError('zip64', 'ZIP64 archives are not supported.');
  }
  if (totalEntries > limits.maxEntries) {
    throw new ZipError('limit', 'Archive has ' + totalEntries + ' entries, which exceeds the limit of ' + limits.maxEntries + '.');
  }
  if (centralOffset + centralSize > eocd) {
    throw new ZipError('invalid-format', 'ZIP central directory lies outside the archive.');
  }

  const entries: ParsedZipEntry[] = [];
  const seenLower = new Map<string, string>();
  const directoryPrefixes = new Set<string>();
  let totalUncompressed = 0;
  let cursor = centralOffset;
  const centralEnd = centralOffset + centralSize;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralEnd) throw new ZipError('invalid-format', 'ZIP central directory is truncated.');
    if (readU32(view, cursor) !== ZIP_CENTRAL_SIG) throw new ZipError('invalid-format', 'ZIP central directory entry is corrupt.');
    const versionMadeBy = readU16(view, cursor + 4);
    const flags = readU16(view, cursor + 8);
    const method = readU16(view, cursor + 10);
    const crc = readU32(view, cursor + 16);
    const compressedSize = readU32(view, cursor + 20);
    const uncompressedSize = readU32(view, cursor + 24);
    const nameLength = readU16(view, cursor + 28);
    const extraLength = readU16(view, cursor + 30);
    const commentLength = readU16(view, cursor + 32);
    const diskStart = readU16(view, cursor + 34);
    const externalAttrs = readU32(view, cursor + 38);
    const localOffset = readU32(view, cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > centralEnd) throw new ZipError('invalid-format', 'ZIP central directory entry is truncated.');
    if (diskStart !== 0) throw new ZipError('unsupported', 'Multi-disk ZIP archives are not supported.');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('zip64', 'ZIP64 entries are not supported.');
    }
    if (nameLength === 0) throw new ZipError('path', 'ZIP entry has an empty name.');
    const rawName = bytes.slice(cursor + 46, cursor + 46 + nameLength);
    cursor = next;

    let decodedName: string;
    try {
      decodedName = UTF8_STRICT_DECODER.decode(rawName);
    } catch {
      throw new ZipError('path', 'ZIP entry name is not valid UTF-8.');
    }

    if ((versionMadeBy >> 8) === 3) {
      const mode = (externalAttrs >>> 16) & 0xffff;
      if ((mode & 0xf000) === 0xa000) {
        throw new ZipError('path', 'Symbolic link entries are not allowed: ' + decodedName);
      }
    }
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0 || method === 99) {
      throw new ZipError('encrypted', 'Encrypted ZIP entries are not supported: ' + decodedName);
    }
    if ((flags & 0x2000) !== 0) throw new ZipError('unsupported', 'Masked ZIP header values are not supported.');

    if (decodedName.endsWith('/')) {
      // Directory entry: validate its path and skip it, but only when it carries no data.
      normaliseZipPath(decodedName, true);
      if (compressedSize !== 0 || uncompressedSize !== 0) {
        throw new ZipError('invalid-format', 'ZIP directory entry "' + decodedName + '" carries data.');
      }
      continue;
    }
    if (method !== 0 && method !== 8) {
      throw new ZipError('unsupported', 'Unsupported compression method ' + method + ' for "' + decodedName + '" (only stored and deflate are supported).');
    }

    const path = normaliseZipPath(decodedName);
    const lower = path.toLowerCase();
    const existing = seenLower.get(lower);
    if (existing !== undefined) {
      throw new ZipError('duplicate', 'Duplicate ZIP entry path "' + path + '"' + (existing !== path ? ' collides with "' + existing + '"' : '') + '.');
    }
    if (directoryPrefixes.has(lower)) {
      throw new ZipError('duplicate', 'ZIP entry "' + path + '" conflicts with another entry used as a folder.');
    }
    for (let slash = lower.indexOf('/'); slash >= 0; slash = lower.indexOf('/', slash + 1)) {
      if (seenLower.has(lower.slice(0, slash))) {
        throw new ZipError('duplicate', 'ZIP entry "' + path + '" conflicts with file "' + seenLower.get(lower.slice(0, slash)) + '".');
      }
    }
    seenLower.set(lower, path);
    for (let slash = lower.indexOf('/'); slash >= 0; slash = lower.indexOf('/', slash + 1)) {
      directoryPrefixes.add(lower.slice(0, slash));
    }

    if (uncompressedSize > limits.maxEntryBytes) {
      throw new ZipError('limit', 'ZIP entry "' + path + '" declares ' + uncompressedSize + ' bytes, above the ' + limits.maxEntryBytes + ' byte limit.');
    }
    if (compressedSize > limits.maxTotalBytes) {
      throw new ZipError('limit', 'ZIP entry "' + path + '" is too large for the configured archive limits.');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > limits.maxTotalBytes) {
      throw new ZipError('limit', 'Archive expands to more than ' + limits.maxTotalBytes + ' bytes.');
    }
    if (uncompressedSize > 0) {
      const ratio = compressedSize === 0 ? Infinity : uncompressedSize / compressedSize;
      if (ratio > limits.maxCompressionRatio) {
        throw new ZipError(
          'limit',
          'ZIP entry "' + path + '" has a compression ratio of ' + (Number.isFinite(ratio) ? ratio.toFixed(1) : 'infinity') + ':1, above the allowed ' + limits.maxCompressionRatio + ':1.'
        );
      }
    }
    if (method === 0 && compressedSize !== uncompressedSize) {
      throw new ZipError('size', 'Stored ZIP entry "' + path + '" has mismatched compressed and uncompressed sizes.');
    }
    if (localOffset + 30 > centralOffset) {
      throw new ZipError('invalid-format', 'ZIP entry "' + path + '" points outside the archive data area.');
    }
    if (readU32(view, localOffset) !== ZIP_LOCAL_SIG) throw new ZipError('invalid-format', 'ZIP local header for "' + path + '" is corrupt.');
    const localFlags = readU16(view, localOffset + 6);
    const localMethod = readU16(view, localOffset + 8);
    const localNameLength = readU16(view, localOffset + 26);
    const localExtraLength = readU16(view, localOffset + 28);
    if ((localFlags & 0x0001) !== 0) throw new ZipError('encrypted', 'Encrypted ZIP entries are not supported: ' + path);
    if (localMethod !== method) throw new ZipError('invalid-format', 'ZIP local header for "' + path + '" disagrees with the central directory.');
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > centralOffset) {
      throw new ZipError('invalid-format', 'ZIP entry "' + path + '" data extends outside the archive data area.');
    }
    entries.push({ path, method: method as 0 | 8, crc32: crc, compressedSize, uncompressedSize, localOffset, dataStart });
  }
  if (cursor !== centralEnd) throw new ZipError('invalid-format', 'ZIP central directory size is inconsistent.');
  return { entries, limits };
}

function verifyEntry(entry: ParsedZipEntry, data: Uint8Array, limits: ResolvedZipLimits): ZipEntry {
  if (data.length > limits.maxEntryBytes) {
    throw new ZipError('limit', 'ZIP entry "' + entry.path + '" expands beyond the ' + limits.maxEntryBytes + ' byte limit.');
  }
  if (data.length !== entry.uncompressedSize) {
    throw new ZipError('size', 'ZIP entry "' + entry.path + '" size mismatch: expected ' + entry.uncompressedSize + ' bytes, got ' + data.length + '.');
  }
  const actual = crc32(data);
  if (actual !== entry.crc32) {
    throw new ZipError('crc', 'ZIP entry "' + entry.path + '" failed its CRC-32 check.');
  }
  return {
    path: entry.path,
    data,
    method: entry.method,
    crc32: entry.crc32,
    compressedSize: entry.compressedSize,
    uncompressedSize: entry.uncompressedSize,
  };
}

/**
 * Read and validate a ZIP archive synchronously. Stored entries work with no
 * options; deflate entries require an injected `inflateRawSync`. Everything is
 * validated (paths, duplicates, symlinks, encryption, limits, CRC-32) before
 * an entry is returned.
 */
export function readZip(bytes: Uint8Array, options: ZipReadOptions = {}): ZipEntry[] {
  const { entries, limits } = inspectZip(bytes, options.limits);
  const out: ZipEntry[] = [];
  for (const entry of entries) {
    const raw = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
    let data: Uint8Array;
    if (entry.method === 0) {
      data = raw.slice();
    } else {
      if (typeof options.inflateRawSync !== 'function') {
        throw new ZipError('unsupported', 'ZIP entry "' + entry.path + '" is deflate-compressed; this reader needs an inflateRawSync function for method 8.');
      }
      try {
        const inflated = options.inflateRawSync(raw.slice());
        if (!(inflated instanceof Uint8Array)) throw new Error('inflater did not return bytes');
        data = inflated;
      } catch (err) {
        throw new ZipError('inflate', 'ZIP entry "' + entry.path + '" could not be inflated: ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    out.push(verifyEntry(entry, data, limits));
  }
  return out;
}

type DecompressionStreamCtor = new (format: string) => {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
};

async function inflateWithPlatform(data: Uint8Array, entryPath: string, maxBytes: number): Promise<Uint8Array> {
  const Ctor = (globalThis as { DecompressionStream?: DecompressionStreamCtor }).DecompressionStream;
  if (typeof Ctor !== 'function') {
    throw new ZipError('unsupported', 'ZIP entry "' + entryPath + '" is deflate-compressed and this environment has no DecompressionStream; pass inflateRaw.');
  }
  const stream = new Ctor('deflate-raw');
  const writer = stream.writable.getWriter();
  const readPromise = (async (): Promise<Uint8Array> => {
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      const chunk = result.value;
      if (!chunk) continue;
      total += chunk.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Cancelling after a limit breach is best effort.
        }
        throw new ZipError('limit', 'ZIP entry "' + entryPath + '" expands beyond the ' + maxBytes + ' byte limit.');
      }
      chunks.push(chunk);
    }
    const out = new Uint8Array(total);
    let position = 0;
    for (const chunk of chunks) {
      out.set(chunk, position);
      position += chunk.length;
    }
    return out;
  })();
  // Avoid an unhandled rejection if writing fails before the read promise is awaited.
  readPromise.catch(() => undefined);
  try {
    await writer.write(data);
    await writer.close();
  } catch (err) {
    try {
      await writer.abort(err);
    } catch {
      // The read side reports the decompression failure.
    }
  }
  try {
    return await readPromise;
  } catch (err) {
    if (err instanceof ZipError) throw err;
    throw new ZipError('inflate', 'ZIP entry "' + entryPath + '" could not be inflated: ' + (err instanceof Error ? err.message : String(err)));
  }
}

export interface ZipReadAsyncOptions {
  limits?: ZipReadLimits;
  /** Optional raw-deflate inflater (sync or async). Defaults to `DecompressionStream('deflate-raw')`. */
  inflateRaw?: (data: Uint8Array) => Uint8Array | Promise<Uint8Array>;
}

/** Async ZIP reader that can inflate method-8 entries using the platform DecompressionStream. */
export async function readZipAsync(bytes: Uint8Array, options: ZipReadAsyncOptions = {}): Promise<ZipEntry[]> {
  const { entries, limits } = inspectZip(bytes, options.limits);
  const out: ZipEntry[] = [];
  for (const entry of entries) {
    const raw = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
    let data: Uint8Array;
    if (entry.method === 0) {
      data = raw.slice();
    } else if (typeof options.inflateRaw === 'function') {
      try {
        const inflated = await options.inflateRaw(raw.slice());
        if (!(inflated instanceof Uint8Array)) throw new Error('inflater did not return bytes');
        data = inflated;
      } catch (err) {
        if (err instanceof ZipError) throw err;
        throw new ZipError('inflate', 'ZIP entry "' + entry.path + '" could not be inflated: ' + (err instanceof Error ? err.message : String(err)));
      }
    } else {
      data = await inflateWithPlatform(raw.slice(), entry.path, limits.maxEntryBytes);
    }
    out.push(verifyEntry(entry, data, limits));
  }
  return out;
}

/* ============================================================ path helpers */

function normaliseRepoPath(path: string): string {
  return String(path ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

function posixDirname(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '' : path.slice(0, cut);
}

function posixBasename(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? path : path.slice(cut + 1);
}

/** Resolve `.` and `..` in a relative POSIX path; null when it escapes the root. */
function posixNormalise(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join('/');
}

/** Relative file path from a directory to a target file, e.g. `./images/a.png` or `../images/a.png`. */
function relativeAssetHref(fromDir: string, targetRel: string): string {
  const from = fromDir ? fromDir.split('/') : [];
  const to = targetRel.split('/');
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common += 1;
  const up = from.length - common;
  return (up > 0 ? '../'.repeat(up) : './') + to.slice(common).join('/');
}

function routeDirOfPage(projectRelPage: string): string {
  let rel = projectRelPage.replace(/\.mdx?$/i, '');
  if (rel === 'index') return '';
  if (rel.endsWith('/index')) rel = rel.slice(0, -'/index'.length);
  return rel;
}

/** Site-relative route href between two project-relative pages (`./blocks/`, `../blocks/`). */
function relativeRouteHref(fromRelPage: string, toRelPage: string): string {
  const from = routeDirOfPage(fromRelPage);
  const to = routeDirOfPage(toRelPage);
  const fromParts = from ? from.split('/') : [];
  const toParts = to ? to.split('/') : [];
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common += 1;
  const up = fromParts.length - common;
  const rest = toParts.slice(common);
  return (up > 0 ? '../'.repeat(up) : './') + (rest.length ? rest.join('/') + '/' : '');
}

function safeSourcePath(raw: string): string | null {
  const slashed = String(raw ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!slashed || slashed.endsWith('/') || slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) return null;
  if (/[\u0000-\u001f\u007f]/.test(slashed)) return null;
  const parts = slashed.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/* ============================================================= import plan */

export type ImportFormat =
  | 'markdown'
  | 'mdx'
  | 'docusaurus'
  | 'mkdocs'
  | 'vuepress'
  | 'vitepress'
  | 'gitbook'
  | 'generic';

export interface ImportInputFile {
  path: string;
  content: string | Uint8Array;
}

export type ImportAction = 'create' | 'collision' | 'skip';
export type ImportFileKind = 'page' | 'asset' | 'metadata' | 'unsupported';

export interface ImportPlannedFile {
  sourcePath: string;
  /** Target repository path; empty for metadata and unsupported files. */
  targetPath: string;
  action: ImportAction;
  kind: ImportFileKind;
  convertedFrom?: ImportFormat;
  content?: string | Uint8Array;
  warnings: string[];
  title?: string;
}

export interface ImportWarning {
  path: string;
  code: string;
  message: string;
}

export interface ImportSummary {
  pages: number;
  assets: number;
  collisions: number;
  skipped: number;
  unsupported: number;
  warnings: number;
  totalFiles: number;
}

export interface ImportPlan {
  format: ImportFormat;
  targetProjectSlug: string;
  targetFolder: string;
  summary: ImportSummary;
  files: ImportPlannedFile[];
  warnings: ImportWarning[];
  unsupported: Array<{ path: string; reason: string }>;
  missingAssets: string[];
  brokenLinks: string[];
}

export interface ImportPlanOptions {
  /** Repository content root, usually `src/content/docs`. */
  contentRoot: string;
  targetProjectSlug: string;
  targetFolder?: string;
  /** Repository paths that already exist; colliding targets are reported and never overwritten. */
  existingPaths?: Iterable<string>;
  projects?: ReadonlyArray<{ slug: string } | string>;
  targetProjectExists?: boolean;
  /** Safety cap on the number of input files. Defaults to 2000. */
  maxFiles?: number;
}

const PAGE_EXT_RE = /\.(md|mdx)$/i;
const ASSET_EXT_RE = /\.(png|jpe?g|gif|svg|webp|avif|ico|bmp)$/i;
const SAFE_TARGET_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const DANGEROUS_FM_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_IMPORT_FILES = 2000;

function rootConfigBasename(lowerPath: string): string {
  return lowerPath.slice(lowerPath.lastIndexOf('/') + 1);
}

function metadataSkipReason(path: string, format: ImportFormat): string | null {
  const lower = path.toLowerCase();
  const base = rootConfigBasename(lower);
  const topLevel = !lower.includes('/');
  if (/^docusaurus\.config\.[a-z0-9]+$/.test(base)) return 'Docusaurus configuration is not imported; pages and images are migrated.';
  if (format === 'docusaurus' && /^sidebars?\.[a-z0-9]+$/.test(base) && topLevel) {
    return 'Docusaurus sidebar configuration is not imported; use sidebar.order and sidebar.label in frontmatter.';
  }
  if (/^mkdocs\.ya?ml$/.test(base) && topLevel) return 'MkDocs configuration is not imported; nav titles were applied to page frontmatter where possible.';
  if (base === 'book.json' && topLevel) return 'GitBook configuration is not imported.';
  if (base === 'summary.md' && (format === 'gitbook' || topLevel)) return 'SUMMARY.md navigation was applied to page frontmatter where possible.';
  if (/(^|\/)\.vitepress\/config\.[a-z0-9]+$/.test(lower)) return 'VitePress configuration is not imported; pages and images are migrated.';
  if (/(^|\/)\.vuepress\/config\.[a-z0-9]+$/.test(lower)) return 'VuePress configuration is not imported; pages and images are migrated.';
  if (base === '_category_.json') return 'Docusaurus category metadata is not imported; describe folders in folder metadata after import.';
  if (topLevel && ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json', 'jsconfig.json', 'babel.config.js', 'babel.config.cjs'].includes(base)) {
    return 'Project configuration is not imported.';
  }
  if (base === 'docusaurus.config.js' || base === 'docusaurus.config.ts') return 'Docusaurus configuration is not imported.';
  return null;
}

function readTextFile(file: ImportInputFile): string {
  return typeof file.content === 'string' ? file.content : UTF8_DECODER.decode(file.content);
}

/** Detect the source documentation generator from file names and a few marker files. */
export function detectImportFormat(files: readonly ImportInputFile[]): ImportFormat {
  const records = (files ?? []).map((file) => ({ path: normaliseRepoPath(String(file?.path ?? '')), file }));
  const paths = records.map((record) => record.path);
  const any = (re: RegExp): boolean => paths.some((path) => re.test(path));
  const rootFile = (name: string): ImportInputFile | undefined =>
    records.find((record) => record.path.toLowerCase() === name)?.file;

  const pkg = rootFile('package.json');
  const pkgText = pkg ? readTextFile(pkg) : '';
  if (
    any(/(^|\/)docusaurus\.config\.[a-z0-9]+$/i) ||
    pkgText.includes('@docusaurus/') ||
    (any(/(^|\/)sidebars?\.[a-z0-9]+$/i) && paths.some((path) => /^docs\//i.test(path)))
  ) {
    return 'docusaurus';
  }
  if (any(/(^|\/)mkdocs\.ya?ml$/i)) return 'mkdocs';
  if (any(/(^|\/)\.vitepress\/config\.[a-z0-9]+$/i)) return 'vitepress';
  if (any(/(^|\/)\.vuepress\/config\.[a-z0-9]+$/i)) return 'vuepress';
  if (paths.some((path) => /^book\.json$/i.test(path) || /^summary\.md$/i.test(path))) return 'gitbook';
  const pages = paths.filter((path) => PAGE_EXT_RE.test(path));
  if (!pages.length) return 'generic';
  return pages.some((path) => /\.mdx$/i.test(path)) ? 'mdx' : 'markdown';
}

interface NavEntry {
  label: string;
  order: number;
}

interface MkDocsInfo {
  docsDir: string;
  nav: Map<string, NavEntry>;
  warnings: string[];
}

function parseMkDocsConfig(text: string): { docsDir: string | null; nav: Map<string, NavEntry>; warnings: string[] } {
  const warnings: string[] = [];
  const nav = new Map<string, NavEntry>();
  let docsDir: string | null = null;
  let data: unknown;
  try {
    const doc = parseDocument(text);
    if (doc.errors.length) throw new Error(doc.errors[0].message);
    data = doc.toJS();
  } catch (err) {
    return { docsDir: null, nav, warnings: ['mkdocs.yml could not be parsed (' + (err instanceof Error ? err.message : String(err)) + '); nav titles were not applied.'] };
  }
  if (!isRecord(data)) return { docsDir, nav, warnings };
  if (typeof data.docs_dir === 'string' && data.docs_dir.trim()) {
    const normalised = normaliseRepoPath(data.docs_dir.trim());
    if (normalised && !normalised.startsWith('/') && !normalised.split('/').includes('..')) docsDir = normalised;
    else warnings.push('mkdocs.yml docs_dir is not a safe relative path; the default docs folder was used.');
  }
  let order = 0;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (typeof value === 'string') {
        const target = value.trim().replace(/\\/g, '/').replace(/^\.?\//, '').split('#')[0];
        if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const resolved = posixNormalise(target);
        if (!resolved || !PAGE_EXT_RE.test(resolved)) continue;
        order += 1;
        const lower = resolved.toLowerCase();
        if (!nav.has(lower)) nav.set(lower, { label: String(key).trim() || key, order });
      } else if (Array.isArray(value) || isRecord(value)) {
        visit(value);
      }
    }
  };
  if (data.nav !== undefined) {
    if (Array.isArray(data.nav)) visit(data.nav);
    else warnings.push('mkdocs.yml nav is not a list; nav titles were not applied.');
  }
  return { docsDir, nav, warnings };
}

function parseSummaryNav(text: string, summaryPath: string): Map<string, NavEntry> {
  const nav = new Map<string, NavEntry>();
  const dir = posixDirname(summaryPath);
  let order = 0;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const match = /^\s*[*+-]\s+\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(line);
    if (!match) continue;
    let target = match[2].trim().replace(/\\/g, '/');
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
    target = target.split('#')[0];
    const joined = dir ? dir + '/' + target.replace(/^\.?\//, '') : target.replace(/^\.?\//, '');
    const resolved = posixNormalise(joined);
    if (!resolved || !PAGE_EXT_RE.test(resolved)) continue;
    order += 1;
    const lower = resolved.toLowerCase();
    if (!nav.has(lower)) nav.set(lower, { label: match[1].trim(), order });
  }
  return nav;
}

function sanitiseImportSegment(segment: string): string {
  let out = segment
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-.]+$/, '');
  if (!out) out = 'page';
  return out;
}

function sanitiseImportRelPath(rel: string, page: boolean): string {
  const parts = rel.split('/').filter((part) => part !== '');
  const out = parts.map((part, index) => {
    if (page && index === parts.length - 1) {
      const base = part.replace(/\.mdx?$/i, '');
      return sanitiseImportSegment(base) + '.mdx';
    }
    return sanitiseImportSegment(part);
  });
  return out.join('/');
}

function normaliseTargetFolder(targetFolder: string | undefined): string {
  const raw = String(targetFolder ?? '').trim();
  if (!raw) return '';
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  for (const part of cleaned.split('/')) {
    if (!SAFE_TARGET_SEGMENT_RE.test(part) || part === '.' || part === '..' || part === 'images' || ['admin', '_astro', 'pagefind', 'assets', 'mark', '404'].includes(part)) {
      throw new Error('Target folder "' + raw + '" is not allowed: use lowercase letters, numbers, dots, dashes and underscores, and avoid reserved names.');
    }
  }
  return cleaned;
}

function titleFromFilename(sourcePath: string): string {
  const base = posixBasename(sourcePath).replace(PAGE_EXT_RE, '');
  const words = base
    .replace(/^\d+[-_.\s]*/, '')
    .split(/[-_.\s]+/)
    .filter(Boolean);
  if (!words.length) return 'Untitled';
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

function firstHeading(body: string): string {
  // Headings inside fenced code blocks (for example `# comment` in a shell snippet) are not titles.
  const match = /^ {0,3}#\s+(.+?)\s*#*\s*$/m.exec(stripFencedCode(body));
  if (!match) return '';
  return match[1].replace(/[*_`]/g, '').trim();
}

function stripFencedCode(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && line.trim().replace(/[`~]/g, '') === '') {
        fence = null;
      }
      continue;
    }
    if (open) {
      fence = open[1];
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function safeFrontmatterObject(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isRecord(value)) return out;
  for (const key of Object.keys(value)) {
    if (DANGEROUS_FM_KEYS.has(key)) continue;
    out[key] = value[key];
  }
  return out;
}

function parseSidebarNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

interface ResolvedLink {
  kind: 'external' | 'page' | 'asset' | 'absolute-missing' | 'missing' | 'escaped';
  targetRel?: string;
}

interface PageRewriteContext {
  sourcePath: string;
  targetRel: string;
  pageRoot: string;
  pagesBySource: Map<string, { targetRel: string; sourcePath: string }>;
  assetsBySource: Map<string, { targetRel: string; sourcePath: string }>;
  missingAssets: Set<string>;
  brokenLinks: Set<string>;
}

const LINK_RE = /(!?\[[^\]\n]*\]\(\s*)(<[^>\n]+>|[^()\s]+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\))/g;
const IMG_TAG_RE = /<img\b[^>]*>/gi;
const IMG_SRC_RE = /(\bsrc\s*=\s*)(["'])([^"']*)\2/i;

function resolveLink(rawTarget: string, ctx: PageRewriteContext, wantAsset: boolean): ResolvedLink {
  const target = rawTarget.trim();
  if (!target || target.startsWith('#') || target.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
    return { kind: 'external' };
  }
  const cut = target.search(/[?#]/);
  const pathPart = cut >= 0 ? target.slice(0, cut) : target;
  if (!pathPart) return { kind: 'external' };
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    decoded = pathPart;
  }
  const lookup = (resolvedBase: string): ResolvedLink => {
    const candidates: string[] = [resolvedBase];
    if (/\.md$/i.test(resolvedBase)) candidates.push(resolvedBase.replace(/\.md$/i, '.mdx'));
    if (!/\.[a-z0-9]+$/i.test(resolvedBase)) candidates.push(resolvedBase + '.md', resolvedBase + '.mdx');
    const stripped = resolvedBase.replace(/\/+$/, '');
    candidates.push(stripped + '/index.md', stripped + '/index.mdx', stripped + '/README.md', stripped + '/README.mdx');
    for (const candidate of candidates) {
      const normalised = posixNormalise(candidate);
      if (!normalised) continue;
      const key = normalised.toLowerCase();
      if (!wantAsset) {
        const page = ctx.pagesBySource.get(key);
        if (page) return { kind: 'page', targetRel: page.targetRel };
      }
      const asset = ctx.assetsBySource.get(key);
      if (asset) return { kind: 'asset', targetRel: asset.targetRel };
      if (wantAsset) {
        const page = ctx.pagesBySource.get(key);
        if (page) return { kind: 'page', targetRel: page.targetRel };
      }
    }
    return { kind: 'missing' };
  };

  if (decoded.startsWith('/')) {
    let rel = decoded.replace(/^\/+/, '');
    let underPageRoot = false;
    if (ctx.pageRoot) {
      const rootNoSlash = ctx.pageRoot.replace(/\/+$/, '');
      if (rel.toLowerCase().startsWith(rootNoSlash.toLowerCase() + '/')) {
        rel = rel.slice(rootNoSlash.length + 1);
        underPageRoot = true;
      }
    }
    // Lookups use full source paths, so absolute links are resolved back under the docs root.
    const resolved = lookup(ctx.pageRoot + rel);
    if (resolved.kind === 'page' || resolved.kind === 'asset') return resolved;
    return underPageRoot ? { kind: 'absolute-missing' } : { kind: 'external' };
  }

  const dir = posixDirname(ctx.sourcePath);
  const joined = dir ? dir + '/' + decoded : decoded;
  if (posixNormalise(joined) === null) return { kind: 'escaped' };
  return lookup(joined);
}

function rewriteLinkTarget(rawTarget: string, ctx: PageRewriteContext, wantAsset: boolean): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) return rawTarget;
  const cut = trimmed.search(/[?#]/);
  const suffix = cut >= 0 ? trimmed.slice(cut) : '';
  const resolved = resolveLink(trimmed, ctx, wantAsset);
  if (resolved.kind === 'page' && resolved.targetRel) {
    return relativeRouteHref(ctx.targetRel, resolved.targetRel) + suffix;
  }
  if (resolved.kind === 'asset' && resolved.targetRel) {
    return relativeAssetHref(posixDirname(ctx.targetRel), resolved.targetRel) + suffix;
  }
  if (resolved.kind === 'missing' || resolved.kind === 'escaped' || resolved.kind === 'absolute-missing') {
    const entry = ctx.sourcePath + ' -> ' + trimmed;
    if (wantAsset) ctx.missingAssets.add(entry);
    else ctx.brokenLinks.add(entry);
  }
  return rawTarget;
}

function transformMarkdownChunk(chunk: string, ctx: PageRewriteContext): string {
  let out = chunk.replace(LINK_RE, (full: string, head: string, dest: string, tail: string) => {
    const isImage = head.startsWith('!');
    const angled = dest.startsWith('<') && dest.endsWith('>');
    const rawDest = angled ? dest.slice(1, -1) : dest;
    const mapped = rewriteLinkTarget(rawDest, ctx, isImage);
    if (mapped === rawDest) return full;
    return head + (angled ? '<' + mapped + '>' : mapped) + tail;
  });
  out = out.replace(IMG_TAG_RE, (tag: string) => {
    const attr = IMG_SRC_RE.exec(tag);
    if (!attr) return tag;
    const rawSrc = attr[3];
    const mapped = rewriteLinkTarget(rawSrc, ctx, true);
    if (mapped === rawSrc) return tag;
    return tag.replace(IMG_SRC_RE, (_whole: string, prefix: string, quote: string) => prefix + quote + mapped + quote);
  });
  return out;
}

function transformOutsideCode(text: string, ctx: PageRewriteContext): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  let buffer: string[] = [];
  const flush = (): void => {
    if (!buffer.length) return;
    const chunk = buffer.join('\n');
    buffer = [];
    const parts = chunk.split(/(`+[^`\n]*`+)/g);
    const mapped = parts.map((part, index) => (index % 2 === 1 ? part : transformMarkdownChunk(part, ctx))).join('');
    out.push(...mapped.split('\n'));
  };
  for (const line of lines) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      out.push(line);
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && line.trim().replace(/[`~]/g, '') === '') {
        fence = null;
      }
      continue;
    }
    if (open) {
      flush();
      fence = open[1];
      out.push(line);
      continue;
    }
    buffer.push(line);
  }
  flush();
  return out.join('\n');
}

const DOCUSAURUS_UNMAPPED_KEYS = [
  'id',
  'slug',
  'sidebar_class',
  'hide_title',
  'hide_table_of_contents',
  'pagination_label',
  'custom_edit_url',
  'parse_number_prefixes',
  'displayed_sidebar',
  'draft',
];
const VUEPRESS_UNMAPPED_KEYS = ['sidebarDepth', 'sidebar', 'navbar', 'next', 'prev', 'head', 'pageClass', 'editLink'];
const STARLIGHT_IMPORT_PREFIX = '@astrojs/starlight/components';

interface PageConversionInput {
  sourcePath: string;
  targetRel: string;
  format: ImportFormat;
  pageRoot: string;
  navEntry: NavEntry | undefined;
  raw: string;
  fallbackTitle: string;
}

function convertImportedPage(input: PageConversionInput): { source: string; title: string; warnings: ImportWarning[] } {
  const { sourcePath, format } = input;
  const warnings: ImportWarning[] = [];
  const warn = (code: string, message: string): void => {
    warnings.push({ path: sourcePath, code, message });
  };
  const text = input.raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const parts = splitPage(text);
  const bodyRaw = parts.body;
  let data: Record<string, unknown> = {};
  let invalidFrontmatter = false;
  let originalFrontmatter = '';
  if (parts.hasFrontmatter) {
    try {
      data = safeFrontmatterObject(parseFrontmatter(parts.frontmatter));
    } catch {
      invalidFrontmatter = true;
      originalFrontmatter = parts.frontmatter;
      warn('frontmatter-invalid', 'Frontmatter is not valid YAML; a title was generated and the original frontmatter text was kept at the top of the body.');
    }
  }

  // Title: keep a usable frontmatter title, otherwise derive one (nav label, first heading, filename).
  let title = typeof data.title === 'string' ? data.title.trim() : '';
  if (!title) {
    const docusaurusLabel = format === 'docusaurus' && typeof data.sidebar_label === 'string' ? data.sidebar_label.trim() : '';
    title = (input.navEntry?.label || '').trim() || docusaurusLabel || firstHeading(bodyRaw) || input.fallbackTitle;
    warn('title-added', 'No title in frontmatter; added title "' + title + '".');
  }
  data.title = title;

  const ensureSidebar = (): Record<string, unknown> => {
    if (isRecord(data.sidebar)) return { ...data.sidebar };
    if (data.sidebar !== undefined) warn('sidebar-replaced', 'Frontmatter field "sidebar" was not a mapping and was replaced with Starlight sidebar fields.');
    return {};
  };
  const setSidebar = (sidebar: Record<string, unknown>): void => {
    if (Object.keys(sidebar).length) data.sidebar = sidebar;
    else delete data.sidebar;
  };

  if (format === 'docusaurus') {
    const sidebar = ensureSidebar();
    if ('sidebar_position' in data) {
      const order = parseSidebarNumber(data.sidebar_position);
      if (order !== null) sidebar.order = order;
      else warn('sidebar-position', 'sidebar_position is not a number and was not mapped to sidebar.order.');
      delete data.sidebar_position;
    }
    if ('sidebar_label' in data) {
      const label = typeof data.sidebar_label === 'string' ? data.sidebar_label.trim() : '';
      if (label) sidebar.label = label;
      else warn('sidebar-label', 'sidebar_label is empty and was not mapped to sidebar.label.');
      delete data.sidebar_label;
    }
    setSidebar(sidebar);
    for (const key of DOCUSAURUS_UNMAPPED_KEYS) {
      if (key in data) {
        warn('frontmatter-preserved', 'Docusaurus frontmatter field "' + key + '" is not interpreted by Starlight; preserved as-is.');
      }
    }
  } else if (format === 'mkdocs' || format === 'gitbook') {
    if (input.navEntry) {
      const sidebar = ensureSidebar();
      if (input.navEntry.label) sidebar.label = input.navEntry.label;
      sidebar.order = input.navEntry.order;
      setSidebar(sidebar);
    }
  } else if (format === 'vuepress' || format === 'vitepress') {
    if (data.home === true || data.layout === 'home') {
      delete data.home;
      delete data.layout;
      data.template = 'splash';
      warn('home-mapped', 'Home page layout was mapped to the Starlight splash template; hero and feature blocks need manual configuration.');
    }
    for (const key of VUEPRESS_UNMAPPED_KEYS) {
      if (key in data) {
        warn('frontmatter-preserved', 'VuePress/VitePress frontmatter field "' + key + '" is not interpreted by Starlight; preserved as-is.');
      }
    }
  }

  if (data.template === 'splash' && format !== 'vuepress' && format !== 'vitepress') {
    warn('splash-template', 'Frontmatter uses the splash template; check that hero fields match Starlight.');
  }

  // MDX / component warnings. Nothing is stripped: unsupported MDX stays in place.
  const bodyProse = stripFencedCode(bodyRaw);
  const importSources: string[] = [];
  const importRe = /^\s*import\s+[^;\n]*?\sfrom\s+['"]([^'"]+)['"]/gm;
  let importMatch: RegExpExecArray | null;
  while ((importMatch = importRe.exec(bodyRaw)) !== null) {
    const source = importMatch[1];
    if (source === STARLIGHT_IMPORT_PREFIX || source.startsWith(STARLIGHT_IMPORT_PREFIX + '/')) continue;
    if (!importSources.includes(source)) importSources.push(source);
  }
  if (importSources.length) {
    warn(
      'mdx-imports',
      'Page imports modules that are not migrated (' + importSources.join(', ') + '); the import statements and MDX are preserved, so review them before building.'
    );
  }
  const components: string[] = [];
  const componentRe = /<([A-Z][A-Za-z0-9_]*)\b/g;
  let componentMatch: RegExpExecArray | null;
  while ((componentMatch = componentRe.exec(bodyProse)) !== null) {
    if (!components.includes(componentMatch[1])) components.push(componentMatch[1]);
  }
  if (components.length) {
    warn(
      'mdx-components',
      'Page uses JSX components (' + components.join(', ') + '); they are preserved as-is and need imports or replacement before they render in Starlight.'
    );
  }
  if (format === 'docusaurus') {
    if (/^ {0,3}:::(?:info|warning)\b/m.test(bodyProse) || /^ {0,3}:::(?:note|tip|caution|danger)\s+[^\s\[]/m.test(bodyProse)) {
      warn('admonitions', 'Page uses Docusaurus admonition syntax; Starlight supports :::note, :::tip, :::caution and :::danger with an optional [Title].');
    }
  }

  const frontmatter = stringify(data, { lineWidth: 0 }).trimEnd();
  let body = bodyRaw;
  if (invalidFrontmatter) {
    const quoted = originalFrontmatter
      .split('\n')
      .map((line) => '> ' + line)
      .join('\n');
    body = '> Original frontmatter (could not be parsed as YAML):\n>\n' + quoted + '\n\n' + body;
  }
  const source = joinPage(frontmatter, body, { eol: 'lf' });
  return { source, title, warnings };
}

/**
 * Plan an import from another docs system (Docusaurus, MkDocs, VuePress,
 * VitePress, GitBook or plain Markdown/MDX). Never writes anything: returns
 * planned creates, collisions (skipped, never overwritten), unsupported files,
 * warnings, missing assets and broken internal links.
 */
export function planImport(files: readonly ImportInputFile[], options: ImportPlanOptions): ImportPlan {
  if (!Array.isArray(files)) throw new Error('Import files must be a list.');
  if (!options || typeof options !== 'object') throw new Error('Import options are required.');
  const maxFiles = typeof options.maxFiles === 'number' && options.maxFiles > 0 ? Math.floor(options.maxFiles) : MAX_IMPORT_FILES;
  if (files.length > maxFiles) throw new Error('Too many files to import (' + files.length + '); the limit is ' + maxFiles + '.');
  const contentRoot = normaliseRepoPath(String(options.contentRoot ?? ''));
  if (!contentRoot || contentRoot.startsWith('/') || contentRoot.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('A valid contentRoot is required for import (for example src/content/docs).');
  }
  const slugCheck = validateProjectSlug(options.targetProjectSlug);
  if (!slugCheck.ok) throw new Error(slugCheck.error);
  const targetSlug = slugCheck.rel;
  const targetFolder = normaliseTargetFolder(options.targetFolder);
  const projectDir = contentRoot + '/' + targetSlug;
  const targetBase = targetFolder ? projectDir + '/' + targetFolder : projectDir;
  const existing = new Set<string>();
  for (const path of options.existingPaths ?? []) existing.add(normaliseRepoPath(String(path)).toLowerCase());

  const format = detectImportFormat(files);
  const warnings: ImportWarning[] = [];
  const warn = (path: string, code: string, message: string): void => {
    warnings.push({ path, code, message });
  };
  if (options.targetProjectExists === false) {
    warn('', 'project-missing', 'Project "' + targetSlug + '" does not exist in projects.json yet; create it before the imported pages appear on the site.');
  } else if (options.projects) {
    const slugs = options.projects.map((entry) => (typeof entry === 'string' ? entry : entry?.slug)).filter((slug): slug is string => typeof slug === 'string');
    if (!slugs.includes(targetSlug)) {
      warn('', 'project-missing', 'Project "' + targetSlug + '" was not found in projects.json; add it so the imported pages appear in the console.');
    }
  }

  interface SourceRecord {
    path: string;
    content: string | Uint8Array;
    lower: string;
  }
  const records: SourceRecord[] = [];
  const unsafeFiles: string[] = [];
  const seenSource = new Set<string>();
  for (const file of files) {
    const rawPath = typeof file?.path === 'string' ? file.path : '';
    const safe = safeSourcePath(rawPath);
    if (!safe) {
      unsafeFiles.push(rawPath || '(empty path)');
      continue;
    }
    // Exact-case duplicates are dropped here; paths that differ only by case are kept and
    // surface as visible target collisions in the case-insensitive repository tree.
    if (seenSource.has(safe)) {
      unsafeFiles.push(safe + ' (duplicate source path)');
      continue;
    }
    seenSource.add(safe);
    records.push({ path: safe, content: file.content, lower: safe.toLowerCase() });
  }

  const pageLike = records.filter((record) => PAGE_EXT_RE.test(record.path) && metadataSkipReason(record.path, format) === null);

  // Locate the docs root for generators that have one.
  let mkdocs: MkDocsInfo | null = null;
  let pageRoot = '';
  if (format === 'mkdocs') {
    const config = records.find((record) => /^mkdocs\.ya?ml$/i.test(record.path));
    const parsed = config ? parseMkDocsConfig(readTextFile({ path: config.path, content: config.content })) : { docsDir: null, nav: new Map<string, NavEntry>(), warnings: ['mkdocs.yml was not found; nav titles were not applied.'] };
    mkdocs = { docsDir: parsed.docsDir ?? 'docs', nav: parsed.nav, warnings: parsed.warnings };
    const configured = (mkdocs.docsDir || 'docs') + '/';
    if (pageLike.some((record) => record.lower.startsWith(configured.toLowerCase()))) pageRoot = configured;
    else if (pageLike.some((record) => record.lower.startsWith('docs/'))) pageRoot = 'docs/';
    else warn('mkdocs.yml', 'nav-unmapped', 'No Markdown pages were found under the MkDocs docs folder; pages were imported from the archive root instead.');
  } else if (format === 'docusaurus') {
    if (pageLike.some((record) => record.lower.startsWith('docs/'))) pageRoot = 'docs/';
    else if (pageLike.some((record) => record.lower.startsWith('website/docs/'))) pageRoot = 'website/docs/';
  } else {
    for (const prefix of ['docs/', 'src/', 'content/', 'pages/']) {
      if (pageLike.length && pageLike.every((record) => record.lower.startsWith(prefix))) {
        pageRoot = prefix;
        break;
      }
    }
  }

  const summaryInfo = new Map<string, NavEntry>();
  if (format === 'gitbook') {
    const summaryRecord = records.find((record) => /(^|\/)summary\.md$/i.test(record.path));
    if (summaryRecord) {
      for (const [key, value] of parseSummaryNav(readTextFile({ path: summaryRecord.path, content: summaryRecord.content }), summaryRecord.path)) {
        summaryInfo.set(key, value);
      }
      warn(summaryRecord.path, 'gitbook-summary', 'GitBook SUMMARY.md navigation was mapped to sidebar.label and sidebar.order.');
    } else {
      warn('SUMMARY.md', 'gitbook-summary', 'No SUMMARY.md was found; GitBook navigation labels were not applied.');
    }
  }

  const filesPlan: ImportPlannedFile[] = [];
  const unsupported: Array<{ path: string; reason: string }> = [];
  const missingAssets = new Set<string>();
  const brokenLinks = new Set<string>();

  for (const rawPath of unsafeFiles) {
    const reason = 'Unsafe or duplicate path; the file was skipped.';
    filesPlan.push({ sourcePath: rawPath, targetPath: '', action: 'skip', kind: 'unsupported', warnings: [reason] });
    unsupported.push({ path: rawPath, reason });
  }

  const inScopePages = pageLike.filter((record) => !pageRoot || record.lower.startsWith(pageRoot.toLowerCase()));
  const outOfScopePages = pageLike.filter((record) => pageRoot && !record.lower.startsWith(pageRoot.toLowerCase()));
  const hasIndexPage = inScopePages.some((record) => /^index\.mdx?$/i.test(record.path.slice(pageRoot.length)));

  // First pass: classify files and assign targets.
  interface PageDraft {
    record: SourceRecord;
    targetRel: string; // relative to project directory (includes targetFolder)
    targetPath: string;
    action: ImportAction;
    title: string;
    navEntry: NavEntry | undefined;
  }
  interface AssetDraft {
    record: SourceRecord;
    targetRel: string; // relative to project directory, always under images/
    targetPath: string;
    action: ImportAction;
  }
  const pageDrafts: PageDraft[] = [];
  const assetDrafts: AssetDraft[] = [];
  const metadataRecords: Array<{ record: SourceRecord; reason: string }> = [];
  const unsupportedRecords: Array<{ record: SourceRecord; reason: string }> = [];
  const usedTargets = new Set<string>();
  const existingCollisionChecked = new Set<string>();

  const reserveTarget = (targetPath: string, arrival: 'existing' | 'intra'): ImportAction => {
    const lower = targetPath.toLowerCase();
    if (existingCollisionChecked.has(lower) || existing.has(lower)) {
      existingCollisionChecked.add(lower);
      return 'collision';
    }
    if (arrival === 'intra' && usedTargets.has(lower)) return 'collision';
    usedTargets.add(lower);
    return 'create';
  };

  for (const record of records) {
    if (metadataSkipReason(record.path, format) !== null) {
      metadataRecords.push({ record, reason: metadataSkipReason(record.path, format) as string });
      continue;
    }
    if (outOfScopePages.includes(record)) {
      const reason = /(^|\/)versioned_docs\//i.test(record.path)
        ? 'Versioned documentation is not imported automatically.'
        : 'Page is outside the ' + pageRoot + ' folder and is not imported.';
      unsupportedRecords.push({ record, reason });
      continue;
    }
    if (inScopePages.includes(record)) {
      let rel = record.path.slice(pageRoot.length);
      if (!rel || rel.endsWith('/')) {
        unsupportedRecords.push({ record, reason: 'Page path does not name a file.' });
        continue;
      }
      if (/^readme\.mdx?$/i.test(rel)) rel = hasIndexPage ? 'readme.mdx' : 'index.mdx';
      const mapped = sanitiseImportRelPath(rel, true);
      const targetRel = (targetFolder ? targetFolder + '/' : '') + mapped;
      const targetPath = projectDir + '/' + targetRel;
      const action = reserveTarget(targetPath, 'intra');
      const fullSourcePath = record.path;
      let navEntry: NavEntry | undefined;
      // MkDocs nav paths are relative to docs_dir; GitBook SUMMARY.md paths are resolved from the archive root.
      if (format === 'mkdocs') navEntry = mkdocs?.nav.get(record.path.slice(pageRoot.length).toLowerCase());
      else if (format === 'gitbook') navEntry = summaryInfo.get(fullSourcePath.toLowerCase());
      pageDrafts.push({
        record,
        targetRel,
        targetPath,
        action,
        title: titleFromFilename(record.path),
        navEntry,
      });
      continue;
    }
    if (ASSET_EXT_RE.test(record.path)) {
      let rel = record.path;
      if (pageRoot && rel.toLowerCase().startsWith(pageRoot.toLowerCase())) rel = rel.slice(pageRoot.length);
      else if (/^static\//i.test(rel)) rel = rel.slice('static/'.length);
      else if (/^public\//i.test(rel)) rel = rel.slice('public/'.length);
      if (/^images\//i.test(rel)) rel = rel.slice('images/'.length);
      const mapped = sanitiseImportRelPath(rel, false);
      let targetRel = 'images/' + mapped;
      // Uniquify asset-asset collisions so no image is dropped.
      let attempt = 1;
      const lowerExisting = (candidate: string): boolean => {
        const target = (projectDir + '/' + candidate).toLowerCase();
        return usedTargets.has(target) || assetDrafts.some((draft) => draft.targetRel.toLowerCase() === candidate.toLowerCase()) || pageDrafts.some((draft) => draft.targetRel.toLowerCase() === candidate.toLowerCase());
      };
      while (lowerExisting(targetRel) && !existing.has((projectDir + '/' + targetRel).toLowerCase())) {
        attempt += 1;
        const cut = mapped.lastIndexOf('.');
        const stem = cut > 0 ? mapped.slice(0, cut) : mapped;
        const ext = cut > 0 ? mapped.slice(cut) : '';
        targetRel = 'images/' + stem + '-' + attempt + ext;
        if (attempt > 1000) break;
      }
      const targetPath = projectDir + '/' + targetRel;
      const lowerTarget = targetPath.toLowerCase();
      let action: ImportAction;
      if (existing.has(lowerTarget)) {
        existingCollisionChecked.add(lowerTarget);
        action = 'collision';
      } else if (usedTargets.has(lowerTarget)) {
        action = 'collision';
      } else {
        usedTargets.add(lowerTarget);
        action = 'create';
      }
      assetDrafts.push({ record, targetRel, targetPath, action });
      continue;
    }
    const extMatch = /\.[a-z0-9]+$/i.exec(posixBasename(record.path));
    const reason = 'Unsupported file type for import (' + (extMatch ? extMatch[0].toLowerCase() : 'no extension') + '); the file was not copied.';
    unsupportedRecords.push({ record, reason });
  }

  // Existing-path collisions for pages.
  for (const draft of pageDrafts) {
    if (draft.action === 'collision') {
      const lower = draft.targetPath.toLowerCase();
      if (existing.has(lower)) {
        warn(draft.record.path, 'collision', 'Target ' + draft.targetPath + ' already exists; the page was not overwritten.');
      } else {
        warn(draft.record.path, 'collision', 'Another imported page maps to the same target ' + draft.targetPath + '; this page was skipped.');
      }
      continue;
    }
    if (existingCollisionChecked.has(draft.targetPath.toLowerCase())) draft.action = 'collision';
  }

  // Maps used for link and image rewriting.
  const pagesBySource = new Map<string, { targetRel: string; sourcePath: string }>();
  for (const draft of pageDrafts) pagesBySource.set(draft.record.lower, { targetRel: draft.targetRel, sourcePath: draft.record.path });
  const assetsBySource = new Map<string, { targetRel: string; sourcePath: string }>();
  for (const draft of assetDrafts) assetsBySource.set(draft.record.lower, { targetRel: draft.targetRel, sourcePath: draft.record.path });

  for (const draft of pageDrafts) {
    const raw = readTextFile({ path: draft.record.path, content: draft.record.content });
    const conversionWarnings: ImportWarning[] = [];
    const ctx: PageRewriteContext = {
      sourcePath: draft.record.path,
      targetRel: draft.targetRel,
      pageRoot,
      pagesBySource,
      assetsBySource,
      missingAssets,
      brokenLinks,
    };
    const split = splitPage(raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
    const rewrittenBody = transformOutsideCode(split.body, ctx);
    const rebuiltRaw = split.hasFrontmatter
      ? joinPage(split.frontmatter, rewrittenBody, { eol: 'lf', bom: false })
      : rewrittenBody;
    const converted = convertImportedPage({
      sourcePath: draft.record.path,
      targetRel: draft.targetRel,
      format,
      pageRoot,
      navEntry: draft.navEntry,
      raw: rebuiltRaw,
      fallbackTitle: draft.title,
    });
    draft.title = converted.title;
    const pageWarnings = [...conversionWarnings, ...converted.warnings];
    for (const item of pageWarnings) {
      if (!warnings.some((existingWarning) => existingWarning.path === item.path && existingWarning.code === item.code && existingWarning.message === item.message)) {
        warnings.push(item);
      }
    }
    if (draft.action === 'collision') {
      const collisionWarning = warnings.find((item) => item.path === draft.record.path && item.code === 'collision');
      if (collisionWarning && !pageWarnings.some((item) => item.code === 'collision')) pageWarnings.push(collisionWarning);
      filesPlan.push({
        sourcePath: draft.record.path,
        targetPath: draft.targetPath,
        action: 'collision',
        kind: 'page',
        convertedFrom: format,
        warnings: pageWarnings.map((item) => item.message),
        title: draft.title,
      });
    } else {
      filesPlan.push({
        sourcePath: draft.record.path,
        targetPath: draft.targetPath,
        action: 'create',
        kind: 'page',
        convertedFrom: format,
        content: converted.source,
        warnings: pageWarnings.map((item) => item.message),
        title: draft.title,
      });
    }
  }

  for (const draft of assetDrafts) {
    const bytes = typeof draft.record.content === 'string' ? encodeText(draft.record.content) : draft.record.content;
    if (draft.action === 'collision') {
      warn(draft.record.path, 'collision', 'Target ' + draft.targetPath + ' already exists; the asset was not overwritten.');
      filesPlan.push({ sourcePath: draft.record.path, targetPath: draft.targetPath, action: 'collision', kind: 'asset', convertedFrom: format, warnings: ['Target already exists; not overwritten.'] });
    } else {
      filesPlan.push({ sourcePath: draft.record.path, targetPath: draft.targetPath, action: 'create', kind: 'asset', convertedFrom: format, content: bytes, warnings: [] });
    }
  }

  for (const { record, reason } of metadataRecords) {
    if (format === 'mkdocs' && /^mkdocs\.ya?ml$/i.test(record.path)) {
      for (const message of mkdocs?.warnings ?? []) warn(record.path, 'mkdocs-config', message);
    }
    filesPlan.push({ sourcePath: record.path, targetPath: '', action: 'skip', kind: 'metadata', warnings: [reason] });
  }
  for (const { record, reason } of unsupportedRecords) {
    unsupported.push({ path: record.path, reason });
    filesPlan.push({ sourcePath: record.path, targetPath: '', action: 'skip', kind: 'unsupported', warnings: [reason] });
  }

  // Stable, readable ordering: pages, assets, metadata, unsupported.
  const kindRank: Record<ImportFileKind, number> = { page: 0, asset: 1, metadata: 2, unsupported: 3 };
  filesPlan.sort((a, b) => kindRank[a.kind] - kindRank[b.kind] || a.sourcePath.localeCompare(b.sourcePath));

  const summary: ImportSummary = {
    pages: filesPlan.filter((file) => file.kind === 'page' && file.action === 'create').length,
    assets: filesPlan.filter((file) => file.kind === 'asset' && file.action === 'create').length,
    collisions: filesPlan.filter((file) => file.action === 'collision').length,
    skipped: filesPlan.filter((file) => file.action === 'skip').length,
    unsupported: unsupported.length,
    warnings: warnings.length,
    totalFiles: files.length,
  };

  return {
    format,
    targetProjectSlug: targetSlug,
    targetFolder,
    summary,
    files: filesPlan,
    warnings,
    unsupported,
    missingAssets: [...missingAssets].sort((a, b) => a.localeCompare(b)),
    brokenLinks: [...brokenLinks].sort((a, b) => a.localeCompare(b)),
  };
}

/** Alias for callers that describe the operation as inspecting before importing. */
export const inspectImport = planImport;

export interface ImportCommitFile {
  path: string;
  content: string | { base64: string };
  encoding: 'utf-8' | 'base64';
}

export interface ImportCommitPlan {
  message: string;
  files: ImportCommitFile[];
  /** Every imported path is a create (expected blob SHA null); existing files are never overwritten. */
  expectedShas: Record<string, string | null>;
  skipped: Array<{ sourcePath: string; targetPath: string; reason: string }>;
  warnings: ImportWarning[];
  missingAssets: string[];
  brokenLinks: string[];
}

function toCommitFile(path: string, content: string | Uint8Array): ImportCommitFile {
  if (typeof content === 'string') return { path, content, encoding: 'utf-8' };
  return { path, content: { base64: bytesToBase64(content) }, encoding: 'base64' };
}

/**
 * Turn an import plan into commit-ready files. Only planned creates are
 * included, every expected SHA is null, and collisions/skips are excluded, so
 * applying the plan cannot overwrite an existing repository file.
 */
export function buildImportCommit(plan: ImportPlan, options: { message?: string } = {}): ImportCommitPlan {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.files)) throw new Error('An import plan is required.');
  const files: ImportCommitFile[] = [];
  const expectedShas: Record<string, string | null> = {};
  const skipped: ImportCommitPlan['skipped'] = [];
  const seen = new Set<string>();
  for (const file of plan.files) {
    if (file.action !== 'create' || (file.kind !== 'page' && file.kind !== 'asset') || file.content === undefined) {
      skipped.push({
        sourcePath: file.sourcePath,
        targetPath: file.targetPath,
        reason: file.action === 'collision' ? 'Target path already exists; collisions are never overwritten.' : file.warnings[0] ?? 'Not an importable file.',
      });
      continue;
    }
    const lower = file.targetPath.toLowerCase();
    if (seen.has(lower)) throw new Error('Import plan contains two creates for ' + file.targetPath + '.');
    seen.add(lower);
    files.push(toCommitFile(file.targetPath, file.content));
    expectedShas[file.targetPath] = null;
  }
  const defaultMessage =
    files.length === 1
      ? 'docs: import ' + posixBasename(files[0].path) + ' into ' + plan.targetProjectSlug
      : 'docs: import ' + plan.summary.pages + ' pages and ' + plan.summary.assets + ' images into ' + plan.targetProjectSlug;
  return {
    message: options.message?.trim() || defaultMessage,
    files,
    expectedShas,
    skipped,
    warnings: plan.warnings.slice(),
    missingAssets: plan.missingAssets.slice(),
    brokenLinks: plan.brokenLinks.slice(),
  };
}

/* ============================================================ backup export */

export const BACKUP_FORMAT = 'voxelworld-docs-backup';
export const BACKUP_VERSION = 1;

export type BackupFileKind = 'page' | 'asset' | 'cms';

export interface BackupFileEntry {
  path: string;
  kind: BackupFileKind;
  size: number;
  crc32: number;
}

export interface BackupCounts {
  pages: number;
  assets: number;
  templates: number;
  snippets: number;
  blocks: number;
  folders: number;
  redirects: number;
}

/** Optional project registration metadata stored in the manifest for restore. */
export interface BackupProject {
  name: string;
  description?: string;
  accent?: string;
  accentLight?: string;
  order?: number;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  generator: 'voxelworld-docs-cms';
  exportedAt: string;
  projectSlug: string;
  contentRoot: string;
  /** Optional; older archives omit it and restore derives safe defaults from projectSlug. */
  project?: BackupProject;
  counts: BackupCounts;
  files: BackupFileEntry[];
}

export interface BackupImage {
  /** Repository path, project-relative `images/...` path, or file name. */
  path: string;
  base64: string;
}

export interface ExportInput {
  projectSlug: string;
  /** Optional registration metadata written to the manifest for complete restore. */
  project?: BackupProject;
  pages: ReadonlyArray<{ path: string; text: string }>;
  /** Repository content root. Defaults to `src/content/docs`. */
  contentRoot?: string;
  images?: ReadonlyArray<BackupImage>;
  templates?: readonly CmsTemplate[];
  snippets?: readonly CmsSnippet[];
  blocks?: readonly ReusableBlock[];
  folders?: readonly FolderMetadata[];
  redirects?: readonly RedirectRule[];
  settings?: unknown;
  exportedAt?: string;
}

export interface ExportResult {
  filename: string;
  bytes: Uint8Array;
  manifest: BackupManifest;
}

const COUNT_KEYS: Array<keyof BackupCounts> = ['pages', 'assets', 'templates', 'snippets', 'blocks', 'folders', 'redirects'];

function isoOrNow(value: unknown): string {
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function archiveDateStamp(exportedAt: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(exportedAt);
  return match ? match[1] : 'archive';
}

function safeFileSlug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'documents';
}

/** Validate optional project metadata; returns a clean copy or null after pushing errors. */
function parseBackupProject(raw: unknown, label: string, errors: string[]): BackupProject | null {
  if (!isRecord(raw)) {
    errors.push(label + ' must be an object.');
    return null;
  }
  const before = errors.length;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) errors.push(label + '.name must be non-empty text.');
  else if (name.length > 120) errors.push(label + '.name must be 120 characters or fewer.');
  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') errors.push(label + '.description must be text.');
    else description = raw.description;
  }
  let accent: string | undefined;
  if (raw.accent !== undefined) {
    accent = hexColor(raw.accent);
    if (!accent) errors.push(label + '.accent must be a six-digit hex colour such as #a8c0e8.');
  }
  let accentLight: string | undefined;
  if (raw.accentLight !== undefined) {
    accentLight = hexColor(raw.accentLight);
    if (!accentLight) errors.push(label + '.accentLight must be a six-digit hex colour such as #3f5f8a.');
  }
  let order: number | undefined;
  if (raw.order !== undefined) {
    if (typeof raw.order !== 'number' || !Number.isInteger(raw.order) || raw.order < 0 || raw.order > 9999) {
      errors.push(label + '.order must be a whole number between 0 and 9999.');
    } else {
      order = raw.order;
    }
  }
  if (errors.length > before) return null;
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    ...(accent !== undefined ? { accent } : {}),
    ...(accentLight !== undefined ? { accentLight } : {}),
    ...(order !== undefined ? { order } : {}),
  };
}

function projectRelativeAssetRel(path: string, contentRoot: string, projectSlug: string): string {
  const normalised = normaliseRepoPath(path);
  const projectPrefix = contentRoot + '/' + projectSlug + '/';
  const rootPrefix = contentRoot + '/';
  if (normalised.startsWith(projectPrefix)) return normalised.slice(projectPrefix.length);
  if (normalised.startsWith(rootPrefix)) {
    const rel = normalised.slice(rootPrefix.length);
    return rel.startsWith('images/') ? rel : 'images/' + posixBasename(rel);
  }
  if (normalised.startsWith('images/')) return normalised;
  return 'images/' + posixBasename(normalised);
}

interface BackupEntryDraft {
  path: string;
  kind: BackupFileKind;
  data: Uint8Array;
}

function buildBackupFromDrafts(input: {
  projectSlug: string;
  contentRoot: string;
  exportedAt: string;
  drafts: BackupEntryDraft[];
  counts: BackupCounts;
  filenameBase: string;
  project?: BackupProject;
}): ExportResult {
  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    generator: 'voxelworld-docs-cms',
    exportedAt: input.exportedAt,
    projectSlug: input.projectSlug,
    contentRoot: input.contentRoot,
    ...(input.project ? { project: input.project } : {}),
    counts: input.counts,
    files: input.drafts.map((draft) => ({
      path: draft.path,
      kind: draft.kind,
      size: draft.data.length,
      crc32: crc32(draft.data),
    })),
  };
  const stamp = new Date(input.exportedAt);
  const zipEntries: ZipEntryInput[] = [
    { path: 'manifest.json', data: JSON.stringify(manifest, null, 2) + '\n' },
    ...input.drafts.map((draft) => ({ path: draft.path, data: draft.data })),
  ];
  const bytes = createZip(zipEntries, { date: Number.isNaN(stamp.getTime()) ? undefined : stamp });
  return {
    filename: input.filenameBase + '-' + archiveDateStamp(input.exportedAt) + '.zip',
    bytes,
    manifest,
  };
}

/**
 * Build a complete project backup archive: content pages, images, custom
 * templates, snippets, reusable blocks, folder metadata, redirects and
 * settings, plus a manifest with sizes and CRC-32 checksums.
 */
export function exportProjectArchive(input: ExportInput): ExportResult {
  if (!input || typeof input !== 'object') throw new Error('Export input is required.');
  const slugCheck = validateProjectSlug(input.projectSlug);
  if (!slugCheck.ok) throw new Error(slugCheck.error);
  const projectSlug = slugCheck.rel;
  const projectErrors: string[] = [];
  const project = input.project === undefined ? undefined : parseBackupProject(input.project, 'Export project', projectErrors);
  if (projectErrors.length) throw new Error(projectErrors[0]);
  const contentRoot = normaliseRepoPath(input.contentRoot ?? 'src/content/docs');
  if (!contentRoot || contentRoot.startsWith('/') || contentRoot.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('Export contentRoot must be a safe repository-relative folder.');
  }
  const exportedAt = isoOrNow(input.exportedAt);
  const drafts: BackupEntryDraft[] = [];
  const seen = new Set<string>();
  const add = (path: string, kind: BackupFileKind, data: Uint8Array | string): void => {
    const clean = normaliseZipPath(path);
    const lower = clean.toLowerCase();
    if (seen.has(lower)) throw new Error('Export contains more than one file for ' + clean + '.');
    seen.add(lower);
    drafts.push({ path: clean, kind, data: typeof data === 'string' ? encodeText(data) : data });
  };

  const pages = Array.isArray(input.pages) ? input.pages : [];
  for (const page of pages) {
    if (!page || typeof page.path !== 'string' || typeof page.text !== 'string') {
      throw new Error('Every exported page needs a path and text.');
    }
    const repoPath = normaliseZipPath(normaliseRepoPath(page.path));
    const rootPrefix = contentRoot + '/';
    const archiveRel = repoPath.startsWith(rootPrefix) ? repoPath.slice(rootPrefix.length) : repoPath;
    add('content/' + archiveRel, 'page', page.text);
  }

  const images = Array.isArray(input.images) ? input.images : [];
  for (const image of images) {
    if (!image || typeof image.path !== 'string' || typeof image.base64 !== 'string') {
      throw new Error('Every exported image needs a path and base64 data.');
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(image.base64);
    } catch {
      throw new Error('Image ' + image.path + ' has invalid base64 data.');
    }
    const rel = projectRelativeAssetRel(image.path, contentRoot, projectSlug);
    add('assets/' + normaliseZipPath(rel), 'asset', bytes);
  }

  const customTemplates = customTemplatesOnly(Array.isArray(input.templates) ? input.templates : []);
  const snippets = Array.isArray(input.snippets) ? input.snippets.slice() : [];
  const blocks = Array.isArray(input.blocks) ? input.blocks.map((block) => ({ ...block })) : [];
  const projectPrefix = contentRoot + '/' + projectSlug + '/';
  const folderList: FolderMetadata[] = [];
  for (const folder of Array.isArray(input.folders) ? input.folders : []) {
    if (!folder || typeof folder.path !== 'string') continue;
    const normalised = normaliseRepoPath(folder.path);
    if (!normalised) continue;
    // Only folder metadata belonging to this project is exported; archive paths are project-relative.
    if (normalised.startsWith(projectPrefix)) {
      folderList.push({ ...folder, path: normalised.slice(projectPrefix.length) });
    } else if (!normalised.startsWith(contentRoot + '/') && !normalised.startsWith('/')) {
      folderList.push({ ...folder, path: normalised });
    }
  }
  const redirects = Array.isArray(input.redirects) ? input.redirects.slice() : [];

  if (input.templates !== undefined) {
    add('cms/templates.json', 'cms', JSON.stringify({ version: 1, templates: customTemplates }, null, 2) + '\n');
  }
  if (input.snippets !== undefined) {
    add('cms/snippets.json', 'cms', JSON.stringify({ version: 1, snippets }, null, 2) + '\n');
  }
  if (input.blocks !== undefined) {
    add('cms/blocks.json', 'cms', JSON.stringify({ version: 1, blocks }, null, 2) + '\n');
  }
  if (input.folders !== undefined) {
    add('cms/folders.json', 'cms', JSON.stringify({ version: 1, folders: folderList }, null, 2) + '\n');
  }
  if (input.redirects !== undefined) {
    add('cms/redirects.json', 'cms', JSON.stringify({ version: 1, redirects }, null, 2) + '\n');
  }
  if (input.settings !== undefined) {
    add('cms/settings.json', 'cms', JSON.stringify(input.settings, null, 2) + '\n');
  }

  return buildBackupFromDrafts({
    projectSlug,
    contentRoot,
    exportedAt,
    ...(project ? { project } : {}),
    drafts,
    counts: {
      pages: pages.length,
      assets: images.length,
      templates: input.templates !== undefined ? customTemplates.length : 0,
      snippets: input.snippets !== undefined ? snippets.length : 0,
      blocks: input.blocks !== undefined ? blocks.length : 0,
      folders: input.folders !== undefined ? folderList.length : 0,
      redirects: input.redirects !== undefined ? redirects.length : 0,
    },
    filenameBase: safeFileSlug(projectSlug) + '-backup',
  });
}

/** Alias kept for callers that name the operation after the backup archive. */
export const buildBackupArchive = exportProjectArchive;

export interface DocumentsArchiveOptions {
  /** Folder prefix stripped from archive paths (for example the project folder). */
  folderPrefix?: string;
  filenameBase?: string;
  exportedAt?: string;
}

/** Export only selected pages (no CMS data or images) as a small portable archive. */
export function exportDocumentsArchive(
  pages: ReadonlyArray<{ path: string; text: string }>,
  options: string | DocumentsArchiveOptions = {}
): ExportResult {
  const opts: DocumentsArchiveOptions = typeof options === 'string' ? { folderPrefix: options } : options ?? {};
  const exportedAt = isoOrNow(opts.exportedAt);
  const prefix = opts.folderPrefix ? normaliseRepoPath(opts.folderPrefix) + '/' : '';
  const drafts: BackupEntryDraft[] = [];
  const seen = new Set<string>();
  for (const page of pages ?? []) {
    if (!page || typeof page.path !== 'string' || typeof page.text !== 'string') {
      throw new Error('Every exported document needs a path and text.');
    }
    const repoPath = normaliseZipPath(normaliseRepoPath(page.path));
    const rel = prefix && repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : repoPath;
    const path = normaliseZipPath('content/' + rel);
    const lower = path.toLowerCase();
    if (seen.has(lower)) throw new Error('Export contains more than one file for ' + path + '.');
    seen.add(lower);
    drafts.push({ path, kind: 'page', data: encodeText(page.text) });
  }
  return buildBackupFromDrafts({
    projectSlug: 'documents',
    contentRoot: '',
    exportedAt,
    drafts,
    counts: { pages: drafts.length, assets: 0, templates: 0, snippets: 0, blocks: 0, folders: 0, redirects: 0 },
    filenameBase: safeFileSlug(opts.filenameBase ?? 'documents-export'),
  });
}

/* ==================================================== backup validation/restore */

export interface BackupValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  manifest: BackupManifest | null;
  entries: string[];
  summary: BackupCounts | null;
}

interface BackupCmsState {
  templates: TemplatesData;
  snippets: SnippetsData;
  blocks: BlocksData;
  folders: FoldersData;
  redirects: RedirectsData;
  settings: unknown | null;
  present: {
    templates: boolean;
    snippets: boolean;
    blocks: boolean;
    folders: boolean;
    redirects: boolean;
    settings: boolean;
  };
}

function emptyCmsState(): BackupCmsState {
  return {
    templates: { version: 1, templates: [] },
    snippets: { version: 1, snippets: [] },
    blocks: { version: 1, blocks: [] },
    folders: { version: 1, folders: [] },
    redirects: { version: 1, redirects: [] },
    settings: null,
    present: { templates: false, snippets: false, blocks: false, folders: false, redirects: false, settings: false },
  };
}

interface BackupInspection {
  errors: string[];
  warnings: string[];
  manifest: BackupManifest | null;
  entries: Map<string, Uint8Array>;
  cms: BackupCmsState;
}

const KIND_PREFIX: Record<BackupFileKind, string> = { page: 'content/', asset: 'assets/', cms: 'cms/' };

function parseManifest(raw: unknown, errors: string[]): BackupManifest | null {
  if (!isRecord(raw)) {
    errors.push('Backup manifest is not a JSON object.');
    return null;
  }
  if (raw.format !== BACKUP_FORMAT) errors.push('Unsupported backup format (expected "' + BACKUP_FORMAT + '").');
  if (raw.version !== BACKUP_VERSION) errors.push('Unsupported backup version (expected ' + BACKUP_VERSION + ').');
  if (typeof raw.exportedAt !== 'string' || !raw.exportedAt.trim()) errors.push('Backup manifest is missing exportedAt.');
  if (typeof raw.projectSlug !== 'string') errors.push('Backup manifest is missing projectSlug.');
  if (typeof raw.contentRoot !== 'string') errors.push('Backup manifest is missing contentRoot.');
  let project: BackupProject | undefined;
  if (raw.project !== undefined) {
    const parsedProject = parseBackupProject(raw.project, 'Backup manifest project', errors);
    if (parsedProject) project = parsedProject;
  }
  const counts: Record<string, number> = {};
  let countsOk = true;
  if (!isRecord(raw.counts)) {
    errors.push('Backup manifest is missing counts.');
    countsOk = false;
  } else {
    for (const key of COUNT_KEYS) {
      const value = raw.counts[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        errors.push('Backup manifest counts.' + key + ' is invalid.');
        countsOk = false;
      } else {
        counts[key] = value;
      }
    }
  }
  const files: BackupFileEntry[] = [];
  if (!Array.isArray(raw.files)) {
    errors.push('Backup manifest is missing files.');
    return null;
  }
  raw.files.forEach((entry, index) => {
    const label = 'Backup manifest file ' + (index + 1);
    if (!isRecord(entry)) {
      errors.push(label + ' is not an object.');
      return;
    }
    const path = typeof entry.path === 'string' ? entry.path : '';
    if (!path) {
      errors.push(label + ' is missing path.');
      return;
    }
    if (entry.kind !== 'page' && entry.kind !== 'asset' && entry.kind !== 'cms') {
      errors.push(label + ' has an invalid kind.');
      return;
    }
    if (typeof entry.size !== 'number' || !Number.isInteger(entry.size) || entry.size < 0) {
      errors.push(label + ' has an invalid size.');
      return;
    }
    if (typeof entry.crc32 !== 'number' || !Number.isInteger(entry.crc32) || entry.crc32 < 0 || entry.crc32 > 0xffffffff) {
      errors.push(label + ' has an invalid crc32.');
      return;
    }
    files.push({ path, kind: entry.kind, size: entry.size, crc32: entry.crc32 });
  });
  if (errors.length || !countsOk) return null;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    generator: 'voxelworld-docs-cms',
    exportedAt: raw.exportedAt as string,
    projectSlug: raw.projectSlug as string,
    contentRoot: raw.contentRoot as string,
    ...(project ? { project } : {}),
    counts: counts as unknown as BackupCounts,
    files,
  };
}

function parseJsonEntry(entries: Map<string, Uint8Array>, path: string, errors: string[]): unknown | undefined {
  const data = entries.get(path);
  if (!data) return undefined;
  try {
    return JSON.parse(decodeText(data));
  } catch {
    errors.push(path + ' is not valid JSON.');
    return undefined;
  }
}

function readCmsEntry<T>(entries: Map<string, Uint8Array>, path: string, label: string, validate: (value: unknown) => T, errors: string[]): T | undefined {
  const raw = parseJsonEntry(entries, path, errors);
  if (raw === undefined) return undefined;
  try {
    return validate(raw);
  } catch (err) {
    errors.push(path + ' is invalid: ' + (err instanceof Error ? err.message : String(err)));
    return undefined;
  }
}

function inspectBackup(bytes: Uint8Array, zipOptions?: ZipReadOptions): BackupInspection {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cms = emptyCmsState();
  const entries = new Map<string, Uint8Array>();
  let zipEntries: ZipEntry[];
  try {
    zipEntries = readZip(bytes, zipOptions);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    return { errors, warnings, manifest: null, entries, cms };
  }
  for (const entry of zipEntries) entries.set(entry.path, entry.data);
  const manifestData = entries.get('manifest.json');
  if (!manifestData) {
    errors.push('Backup archive does not contain manifest.json.');
    return { errors, warnings, manifest: null, entries, cms };
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(decodeText(manifestData));
  } catch {
    errors.push('manifest.json is not valid JSON.');
    return { errors, warnings, manifest: null, entries, cms };
  }
  const manifest = parseManifest(rawManifest, errors);
  if (!manifest) return { errors, warnings, manifest: null, entries, cms };

  const declared = new Set<string>();
  for (const file of manifest.files) {
    if (declared.has(file.path)) {
      errors.push('Backup manifest lists "' + file.path + '" more than once.');
      continue;
    }
    declared.add(file.path);
    let safePath: string | null = null;
    try {
      safePath = normaliseZipPath(file.path);
    } catch {
      safePath = null;
    }
    if (!safePath || !file.path.startsWith(KIND_PREFIX[file.kind])) {
      errors.push('Backup manifest entry "' + file.path + '" has kind "' + file.kind + '" but is not under ' + KIND_PREFIX[file.kind] + '.');
      continue;
    }
    if (file.kind === 'page' && !/\.mdx?$/i.test(file.path)) {
      errors.push('Backup manifest page entry "' + file.path + '" is not a Markdown file.');
    }
    const data = entries.get(file.path);
    if (!data) {
      errors.push('Backup manifest lists "' + file.path + '" but the archive does not contain it.');
      continue;
    }
    if (data.length !== file.size) {
      errors.push('Backup file "' + file.path + '" has size ' + data.length + ' but the manifest declares ' + file.size + '.');
    }
    const actualCrc = crc32(data);
    if (actualCrc !== file.crc32) {
      errors.push('Backup file "' + file.path + '" failed its checksum (manifest ' + file.crc32 + ', archive ' + actualCrc + ').');
    }
  }
  for (const name of entries.keys()) {
    if (name !== 'manifest.json' && !declared.has(name)) {
      warnings.push('Archive entry "' + name + '" is not listed in the manifest and will be ignored.');
    }
  }

  const countKind = (kind: BackupFileKind): number => manifest.files.filter((file) => file.kind === kind).length;
  if (manifest.counts.pages !== countKind('page')) {
    errors.push('Backup manifest counts.pages (' + manifest.counts.pages + ') does not match its file list (' + countKind('page') + ').');
  }
  if (manifest.counts.assets !== countKind('asset')) {
    errors.push('Backup manifest counts.assets (' + manifest.counts.assets + ') does not match its file list (' + countKind('asset') + ').');
  }

  if (entries.has('cms/templates.json')) {
    cms.present.templates = true;
    const parsed = readCmsEntry(entries, 'cms/templates.json', 'templates', validateTemplatesData, errors);
    if (parsed) cms.templates = parsed;
  }
  if (entries.has('cms/snippets.json')) {
    cms.present.snippets = true;
    const parsed = readCmsEntry(entries, 'cms/snippets.json', 'snippets', validateSnippetsData, errors);
    if (parsed) cms.snippets = parsed;
  }
  if (entries.has('cms/blocks.json')) {
    cms.present.blocks = true;
    const parsed = readCmsEntry(entries, 'cms/blocks.json', 'blocks', validateBlocksData, errors);
    if (parsed) cms.blocks = parsed;
  }
  if (entries.has('cms/folders.json')) {
    cms.present.folders = true;
    const parsed = readCmsEntry(entries, 'cms/folders.json', 'folders', validateFoldersData, errors);
    if (parsed) cms.folders = parsed;
  }
  if (entries.has('cms/redirects.json')) {
    cms.present.redirects = true;
    const parsed = readCmsEntry(entries, 'cms/redirects.json', 'redirects', validateRedirectsData, errors);
    if (parsed) cms.redirects = parsed;
  }
  if (entries.has('cms/settings.json')) {
    cms.present.settings = true;
    const parsed = parseJsonEntry(entries, 'cms/settings.json', errors);
    if (parsed !== undefined) cms.settings = parsed;
  }

  const cmsCounts: Array<[keyof BackupCounts, number]> = [
    ['templates', cms.templates.templates.length],
    ['snippets', cms.snippets.snippets.length],
    ['blocks', cms.blocks.blocks.length],
    ['folders', cms.folders.folders.length],
    ['redirects', cms.redirects.redirects.length],
  ];
  for (const [key, actual] of cmsCounts) {
    if (manifest.counts[key] !== actual) {
      errors.push('Backup manifest counts.' + key + ' (' + manifest.counts[key] + ') does not match the CMS data in the archive (' + actual + ').');
    }
  }

  return { errors, warnings, manifest, entries, cms };
}

/** Validate a backup archive without changing anything. Checks structure, manifest, checksums and CMS JSON. */
export function validateBackupArchive(bytes: Uint8Array, zipOptions?: ZipReadOptions): BackupValidation {
  const inspection = inspectBackup(bytes, zipOptions);
  const valid = inspection.errors.length === 0 && inspection.manifest !== null;
  return {
    valid,
    errors: inspection.errors,
    warnings: inspection.warnings,
    manifest: inspection.manifest,
    entries: [...inspection.entries.keys()].sort((a, b) => a.localeCompare(b)),
    summary: inspection.manifest ? { ...inspection.manifest.counts } : null,
  };
}

export interface RestoreOptions {
  targetProjectSlug: string;
  /** Repository content root. Defaults to `src/content/docs`. */
  contentRoot?: string;
  existingPaths?: Iterable<string>;
  zip?: ZipReadOptions;
}

export interface RestorePlannedFile {
  archivePath: string;
  targetPath: string;
  kind: 'page' | 'asset';
  action: 'create' | 'collision';
  /** Omitted for collisions (nothing to write); pages are text, assets are bytes. */
  content?: string | Uint8Array;
  warnings: string[];
}

export interface RestoreCms {
  /** Custom templates only (built-ins are merged at read time). */
  templates: CmsTemplate[];
  snippets: CmsSnippet[];
  blocks: ReusableBlock[];
  /** Folder paths already remapped under the target project directory. */
  folders: FolderMetadata[];
  redirects: RedirectRule[];
  settings: unknown | null;
  /** Which CMS files were present in the archive. */
  present: {
    templates: boolean;
    snippets: boolean;
    blocks: boolean;
    folders: boolean;
    redirects: boolean;
    settings: boolean;
  };
}

export interface RestorePlan {
  valid: boolean;
  errors: string[];
  warnings: string[];
  projectSlug: string;
  /** Original project slug from the backup manifest (used for fallback registration name). */
  originalProjectSlug: string;
  /** Optional project registration metadata from the backup manifest. */
  project: BackupProject | null;
  contentRoot: string;
  files: RestorePlannedFile[];
  cms: RestoreCms;
  summary: {
    pages: number;
    assets: number;
    collisions: number;
    templates: number;
    snippets: number;
    blocks: number;
    folders: number;
    redirects: number;
  };
}

/** Plan restoring a validated backup into a (possibly different) project folder without overwriting anything. */
export function restoreBackupPlan(bytes: Uint8Array, options: RestoreOptions): RestorePlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const emptyCms: RestoreCms = {
    templates: [],
    snippets: [],
    blocks: [],
    folders: [],
    redirects: [],
    settings: null,
    present: { templates: false, snippets: false, blocks: false, folders: false, redirects: false, settings: false },
  };
  const emptySummary = { pages: 0, assets: 0, collisions: 0, templates: 0, snippets: 0, blocks: 0, folders: 0, redirects: 0 };
  const contentRootRaw = normaliseRepoPath(options?.contentRoot ?? 'src/content/docs');
  const slugCheck = validateProjectSlug(options?.targetProjectSlug);
  const targetSlug = slugCheck.ok ? slugCheck.rel : '';
  const fail = (): RestorePlan => ({
    valid: false,
    errors,
    warnings,
    projectSlug: targetSlug,
    originalProjectSlug: '',
    project: null,
    contentRoot: contentRootRaw,
    files: [],
    cms: emptyCms,
    summary: emptySummary,
  });
  if (!slugCheck.ok) {
    errors.push(slugCheck.error);
    return fail();
  }
  if (!contentRootRaw || contentRootRaw.startsWith('/') || contentRootRaw.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    errors.push('Restore contentRoot must be a safe repository-relative folder.');
    return fail();
  }

  const inspection = inspectBackup(bytes, options?.zip);
  errors.push(...inspection.errors);
  warnings.push(...inspection.warnings);
  if (inspection.errors.length || !inspection.manifest) return fail();
  const manifest = inspection.manifest;

  const existing = new Set<string>();
  for (const path of options?.existingPaths ?? []) existing.add(normaliseRepoPath(String(path)).toLowerCase());
  const contentRoot = contentRootRaw;
  const projectDir = contentRoot + '/' + targetSlug;
  const files: RestorePlannedFile[] = [];
  const usedTargets = new Set<string>();
  const originalSlug = manifest.projectSlug;

  for (const entry of manifest.files) {
    if (entry.kind === 'cms') continue;
    const data = inspection.entries.get(entry.path);
    if (!data) continue;
    let rel: string;
    if (entry.kind === 'page') {
      rel = entry.path.slice('content/'.length);
      if (originalSlug && rel.toLowerCase().startsWith(originalSlug.toLowerCase() + '/')) {
        rel = rel.slice(originalSlug.length + 1);
      }
    } else {
      rel = entry.path.slice('assets/'.length);
      const prefix = originalSlug + '/';
      if (originalSlug && rel.toLowerCase().startsWith(prefix.toLowerCase()) && !rel.toLowerCase().startsWith('images/')) {
        rel = rel.slice(prefix.length);
      }
    }
    const relSafe = posixNormalise(rel);
    if (!relSafe) {
      errors.push('Backup entry "' + entry.path + '" does not map to a safe project path.');
      continue;
    }
    const targetPath = projectDir + '/' + relSafe;
    const lowerTarget = targetPath.toLowerCase();
    const collision = existing.has(lowerTarget) || usedTargets.has(lowerTarget);
    const symbol = targetPath;
    if (collision) {
      const reason = existing.has(lowerTarget)
        ? 'Target ' + symbol + ' already exists; it will not be overwritten.'
        : 'Another restored file maps to ' + symbol + '; this file was skipped.';
      warnings.push(reason);
      files.push({ archivePath: entry.path, targetPath, kind: entry.kind, action: 'collision', warnings: [reason] });
      continue;
    }
    usedTargets.add(lowerTarget);
    const content = entry.kind === 'page' ? decodeText(data) : data.slice();
    files.push({ archivePath: entry.path, targetPath, kind: entry.kind, action: 'create', content, warnings: [] });
  }
  files.sort((a, b) => a.targetPath.localeCompare(b.targetPath));

  const cms: RestoreCms = {
    templates: customTemplatesOnly(inspection.cms.templates.templates),
    snippets: inspection.cms.snippets.snippets.slice(),
    blocks: inspection.cms.blocks.blocks.slice(),
    folders: [],
    redirects: inspection.cms.redirects.redirects.slice(),
    settings: inspection.cms.settings,
    present: { ...inspection.cms.present },
  };
  for (const folder of inspection.cms.folders.folders) {
    const normalised = normaliseRepoPath(folder.path);
    let mapped: string;
    if (normalised === contentRoot || normalised.startsWith(contentRoot + '/')) {
      const rel = normalised === contentRoot ? '' : normalised.slice(contentRoot.length + 1);
      // Archive folder paths are project-relative; if they already include the old project folder, remap that too.
      const withoutOld = originalSlug && rel.toLowerCase().startsWith(originalSlug.toLowerCase() + '/') ? rel.slice(originalSlug.length + 1) : rel;
      mapped = withoutOld ? projectDir + '/' + withoutOld : projectDir;
    } else {
      mapped = normalised ? projectDir + '/' + normalised : projectDir;
    }
    cms.folders.push({ ...folder, path: mapped });
  }

  const pages = files.filter((file) => file.kind === 'page');
  const assets = files.filter((file) => file.kind === 'asset');
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    projectSlug: targetSlug,
    originalProjectSlug: originalSlug,
    project: manifest.project ?? null,
    contentRoot,
    files,
    cms,
    summary: {
      pages: pages.filter((file) => file.action === 'create').length,
      assets: assets.filter((file) => file.action === 'create').length,
      collisions: files.filter((file) => file.action === 'collision').length,
      templates: cms.templates.length,
      snippets: cms.snippets.length,
      blocks: cms.blocks.length,
      folders: cms.folders.length,
      redirects: cms.redirects.length,
    },
  };
}

/* ------------------------------------------------- restore merge planning */

export interface RestoreExistingFile {
  /** Existing file text at the pinned head, or null when the file does not exist. */
  text: string | null;
  /** Existing blob SHA at the pinned head, or null when the file does not exist. */
  sha: string | null;
}

export interface RestoreExistingState {
  templates?: RestoreExistingFile | null;
  snippets?: RestoreExistingFile | null;
  blocks?: RestoreExistingFile | null;
  folders?: RestoreExistingFile | null;
  redirects?: RestoreExistingFile | null;
  settings?: RestoreExistingFile | null;
  projects?: RestoreExistingFile | null;
  /** Repository path of projects.json. Defaults to `src/data/projects.json`. */
  projectsFile?: string;
}

export type RestoreMergeKind = 'template' | 'snippet' | 'block' | 'folder' | 'redirect' | 'settings' | 'project';

export interface RestoreMergeChange {
  kind: RestoreMergeKind;
  /** Template/snippet/block/redirect id, folder path, settings path or project slug. */
  key: string;
  label: string;
  reason?: string;
}

export interface RestoreMergedJsonFile {
  path: string;
  action: 'create' | 'update';
  /** Current blob SHA at the pinned head for updates, null for creates. */
  expectedSha: string | null;
  content: string;
  data: unknown;
}

export interface RestoreProjectRegistration {
  slug: string;
  name: string;
  description: string;
  accent: string;
  accentLight: string;
  order: number;
  /** True when fields came from manifest.project; false when defaults were derived from the original slug. */
  fromManifest: boolean;
}

export interface RestoreMergeResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  projectSlug: string;
  contentRoot: string;
  files: RestorePlannedFile[];
  cms: RestoreCms;
  /** Items added to existing/new CMS files and the projects registry. */
  added: RestoreMergeChange[];
  /** Archived items that were not written (collisions, preserved settings, invalid redirect rules). */
  skipped: RestoreMergeChange[];
  /** Skipped items that conflicted with an existing entry (or existing settings). */
  collisions: RestoreMergeChange[];
  /** JSON files to create or update; updates carry the pinned head blob SHA as expectedSha. */
  jsonFiles: RestoreMergedJsonFile[];
  registration: RestoreProjectRegistration | null;
  counts: {
    pages: number;
    assets: number;
    fileCollisions: number;
    added: number;
    skipped: number;
    collisions: number;
    jsonCreate: number;
    jsonUpdate: number;
  };
}

interface ExistingRead {
  status: 'absent' | 'present' | 'invalid';
  raw?: unknown;
  sha?: string;
}

interface RestoreMergeCollector {
  jsonFiles: RestoreMergedJsonFile[];
  added: RestoreMergeChange[];
  skipped: RestoreMergeChange[];
  collisions: RestoreMergeChange[];
  warnings: string[];
}

function readExistingFile(value: RestoreExistingFile | null | undefined, path: string, errors: string[]): ExistingRead {
  if (value === null || value === undefined) return { status: 'absent' };
  if (!isRecord(value)) {
    errors.push(path + ': existing file state is invalid; restore refused.');
    return { status: 'invalid' };
  }
  const text = value.text;
  const sha = value.sha;
  if (text !== null && typeof text !== 'string') {
    errors.push(path + ': existing file state must include text or null; restore refused.');
    return { status: 'invalid' };
  }
  if (sha !== null && typeof sha !== 'string') {
    errors.push(path + ': existing file state must include a blob SHA or null; restore refused.');
    return { status: 'invalid' };
  }
  if (text === null) {
    if (typeof sha === 'string' && sha.trim()) {
      errors.push(path + ': existing file state has a blob SHA but no text; restore refused.');
      return { status: 'invalid' };
    }
    return { status: 'absent' };
  }
  const cleanSha = typeof sha === 'string' ? sha.trim() : '';
  if (!cleanSha) {
    errors.push(path + ' exists at the pinned head but its blob SHA was not supplied; restore refused.');
    return { status: 'invalid' };
  }
  try {
    return { status: 'present', raw: JSON.parse(text), sha: cleanSha };
  } catch {
    errors.push(path + ' is not valid JSON. Fix it before restoring; the existing file was not changed.');
    return { status: 'invalid' };
  }
}

function validateExistingSettings(raw: unknown): unknown {
  if (!isRecord(raw)) throw new Error('Settings must be a JSON object.');
  if (raw.version !== 1) throw new Error('Settings has an unsupported version (expected 1).');
  return raw;
}

function validateExistingJson<T>(read: ExistingRead, path: string, label: string, validate: (value: unknown) => T, errors: string[]): T | null {
  if (read.status !== 'present') return null;
  try {
    return validate(read.raw);
  } catch (err) {
    errors.push(path + ' is invalid (' + label + '): ' + (err instanceof Error ? err.message : String(err)) + ' Existing file was not changed.');
    return null;
  }
}

function safeRepoFilePath(path: string): boolean {
  if (!path || path.startsWith('/') || /^[a-zA-Z]:/.test(path)) return false;
  return !path.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function prettifyProjectSlug(slug: string): string {
  const words = String(slug ?? '')
    .split(/[-_\s]+/)
    .filter(Boolean);
  if (!words.length) return 'Restored project';
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

function nextProjectOrder(projects: readonly unknown[]): number {
  let max = 0;
  for (const entry of projects) {
    if (!isRecord(entry) || typeof entry.order !== 'number' || !Number.isFinite(entry.order)) continue;
    if (entry.order > max) max = entry.order;
  }
  return Math.min(9999, Math.floor(max) + 1);
}

function recordMergeSkip(collector: RestoreMergeCollector, change: RestoreMergeChange, collision: boolean): void {
  const reason = change.reason ?? 'Skipped.';
  const entry = { ...change, reason };
  collector.skipped.push(entry);
  if (collision) collector.collisions.push(entry);
  collector.warnings.push(reason);
}

function mergeIdCollection<T>(args: {
  collector: RestoreMergeCollector;
  kind: 'template' | 'snippet' | 'block';
  path: string;
  field: 'templates' | 'snippets' | 'blocks';
  archive: readonly T[];
  existingRead: ExistingRead;
  existingRaw: Record<string, unknown> | null;
  existingIds: readonly string[];
  idOf: (item: T) => string;
  labelOf: (item: T) => string;
  noun: string;
}): void {
  const { collector, existingRead } = args;
  if (existingRead.status === 'invalid') return;
  const existingPresent = existingRead.status === 'present';
  if (existingPresent && !args.existingRaw) return;
  const existingIds = new Set(args.existingIds.map((id) => id.toLowerCase()));
  const nextItems: unknown[] =
    existingPresent && args.existingRaw && Array.isArray(args.existingRaw[args.field])
      ? [...(args.existingRaw[args.field] as unknown[])]
      : [];
  let addedAny = false;
  for (const item of args.archive) {
    const id = args.idOf(item);
    const key = id.toLowerCase();
    const base: RestoreMergeChange = { kind: args.kind, key: id, label: args.labelOf(item) };
    if (existingIds.has(key)) {
      recordMergeSkip(
        collector,
        { ...base, reason: args.noun + ' "' + id + '" already exists in ' + args.path + '; the existing entry was kept.' },
        true
      );
      continue;
    }
    existingIds.add(key);
    nextItems.push(item);
    addedAny = true;
    collector.added.push(base);
  }
  if (!existingPresent) {
    const data = { version: 1, [args.field]: nextItems };
    collector.jsonFiles.push({
      path: args.path,
      action: 'create',
      expectedSha: null,
      content: JSON.stringify(data, null, 2) + '\n',
      data,
    });
    return;
  }
  if (!addedAny) return;
  const data = { ...(args.existingRaw as Record<string, unknown>), [args.field]: nextItems };
  collector.jsonFiles.push({
    path: args.path,
    action: 'update',
    expectedSha: existingRead.sha as string,
    content: JSON.stringify(data, null, 2) + '\n',
    data,
  });
}

/**
 * Merge a validated restore plan with existing repository state read at a pinned
 * head. Existing CMS entries, unknown fields, settings and projects are never
 * overwritten: id/path/source collisions are skipped and reported, corrupt
 * existing JSON refuses the merge, and projects.json gets one appended entry.
 */
export function mergeBackupRestore(plan: RestorePlan, existing: RestoreExistingState = {}): RestoreMergeResult {
  if (!plan || typeof plan !== 'object') throw new Error('A restore plan is required.');
  const collector: RestoreMergeCollector = { jsonFiles: [], added: [], skipped: [], collisions: [], warnings: [] };
  const errors: string[] = [];
  const state = existing && typeof existing === 'object' ? existing : {};
  const cms: RestoreCms =
    plan.cms && plan.cms.present
      ? plan.cms
      : {
          templates: [],
          snippets: [],
          blocks: [],
          folders: [],
          redirects: [],
          settings: null,
          present: { templates: false, snippets: false, blocks: false, folders: false, redirects: false, settings: false },
        };
  if (plan.valid !== true) {
    const info = {
      valid: false,
      errors: plan.errors?.length ? plan.errors.slice() : ['Cannot merge an invalid restore plan.'],
      warnings: plan.warnings ? plan.warnings.slice() : [],
      projectSlug: plan.projectSlug ?? '',
      contentRoot: plan.contentRoot ?? '',
      files: [],
      cms,
      added: [],
      skipped: [],
      collisions: [],
      jsonFiles: [],
      registration: null,
      counts: { pages: 0, assets: 0, fileCollisions: 0, added: 0, skipped: 0, collisions: 0, jsonCreate: 0, jsonUpdate: 0 },
    };
    return info;
  }

  // Parse and validate every existing CMS file supplied by the caller, even when
  // the archive does not contain that file, so corrupt state is never ignored.
  const templatesRead = readExistingFile(state.templates, CMS_PATHS.templates, errors);
  const snippetsRead = readExistingFile(state.snippets, CMS_PATHS.snippets, errors);
  const blocksRead = readExistingFile(state.blocks, CMS_PATHS.blocks, errors);
  const foldersRead = readExistingFile(state.folders, CMS_PATHS.folders, errors);
  const redirectsRead = readExistingFile(state.redirects, CMS_PATHS.redirects, errors);
  const settingsRead = readExistingFile(state.settings, CMS_PATHS.settings, errors);
  const templatesExisting = validateExistingJson(templatesRead, CMS_PATHS.templates, 'templates', validateTemplatesData, errors);
  const snippetsExisting = validateExistingJson(snippetsRead, CMS_PATHS.snippets, 'snippets', validateSnippetsData, errors);
  const blocksExisting = validateExistingJson(blocksRead, CMS_PATHS.blocks, 'blocks', validateBlocksData, errors);
  const foldersExisting = validateExistingJson(foldersRead, CMS_PATHS.folders, 'folders', validateFoldersData, errors);
  const redirectsExisting = validateExistingJson(redirectsRead, CMS_PATHS.redirects, 'redirects', validateRedirectsData, errors);
  const settingsExisting = validateExistingJson(settingsRead, CMS_PATHS.settings, 'settings', validateExistingSettings, errors);

  if (cms.present.templates) {
    mergeIdCollection({
      collector,
      kind: 'template',
      path: CMS_PATHS.templates,
      field: 'templates',
      archive: cms.templates,
      existingRead: templatesRead,
      existingRaw: templatesRead.status === 'present' ? (isRecord(templatesRead.raw) ? templatesRead.raw : null) : null,
      existingIds: templatesExisting ? templatesExisting.templates.map((entry) => entry.id) : [],
      idOf: (item) => item.id,
      labelOf: (item) => item.name,
      noun: 'Custom template',
    });
  }
  if (cms.present.snippets) {
    mergeIdCollection({
      collector,
      kind: 'snippet',
      path: CMS_PATHS.snippets,
      field: 'snippets',
      archive: cms.snippets,
      existingRead: snippetsRead,
      existingRaw: snippetsRead.status === 'present' ? (isRecord(snippetsRead.raw) ? snippetsRead.raw : null) : null,
      existingIds: snippetsExisting ? snippetsExisting.snippets.map((entry) => entry.id) : [],
      idOf: (item) => item.id,
      labelOf: (item) => item.name,
      noun: 'Snippet',
    });
  }
  if (cms.present.blocks) {
    mergeIdCollection({
      collector,
      kind: 'block',
      path: CMS_PATHS.blocks,
      field: 'blocks',
      archive: cms.blocks,
      existingRead: blocksRead,
      existingRaw: blocksRead.status === 'present' ? (isRecord(blocksRead.raw) ? blocksRead.raw : null) : null,
      existingIds: blocksExisting ? blocksExisting.blocks.map((entry) => entry.id) : [],
      idOf: (item) => item.id,
      labelOf: (item) => item.name,
      noun: 'Reusable block',
    });
  }
  if (cms.present.folders && foldersRead.status !== 'invalid' && !(foldersRead.status === 'present' && !foldersExisting)) {
    const existingPresent = foldersRead.status === 'present';
    const rawExisting = existingPresent && isRecord(foldersRead.raw) ? foldersRead.raw : null;
    if (!existingPresent || rawExisting) {
      const existingPaths = new Set((foldersExisting?.folders ?? []).map((folder) => folder.path.toLowerCase()));
      const nextItems: unknown[] =
        existingPresent && rawExisting && Array.isArray(rawExisting.folders) ? [...(rawExisting.folders as unknown[])] : [];
      let addedAny = false;
      for (const folder of cms.folders) {
        const pathCheck = validateFolderMetadataPath(folder.path, plan.contentRoot);
        if (!pathCheck.ok) {
          errors.push('Restored folder metadata path is invalid: ' + pathCheck.error);
          continue;
        }
        const nextFolder: FolderMetadata = { ...folder, path: pathCheck.path };
        const key = nextFolder.path.toLowerCase();
        const base: RestoreMergeChange = { kind: 'folder', key: nextFolder.path, label: nextFolder.path };
        if (existingPaths.has(key)) {
          recordMergeSkip(collector, { ...base, reason: 'Folder metadata for "' + nextFolder.path + '" already exists in ' + CMS_PATHS.folders + '; the existing entry was kept.' }, true);
          continue;
        }
        existingPaths.add(key);
        nextItems.push(nextFolder);
        addedAny = true;
        collector.added.push(base);
      }
      if (!existingPresent) {
        const data = { version: 1, folders: nextItems };
        collector.jsonFiles.push({ path: CMS_PATHS.folders, action: 'create', expectedSha: null, content: JSON.stringify(data, null, 2) + '\n', data });
      } else if (addedAny && rawExisting) {
        const data = { ...rawExisting, folders: nextItems };
        collector.jsonFiles.push({
          path: CMS_PATHS.folders,
          action: 'update',
          expectedSha: foldersRead.sha as string,
          content: JSON.stringify(data, null, 2) + '\n',
          data,
        });
      }
    }
  }
  if (cms.present.redirects && redirectsRead.status !== 'invalid' && !(redirectsRead.status === 'present' && !redirectsExisting)) {
    const existingPresent = redirectsRead.status === 'present';
    const rawExisting = existingPresent && isRecord(redirectsRead.raw) ? redirectsRead.raw : null;
    if (!existingPresent || rawExisting) {
      const nextItems: unknown[] =
        existingPresent && rawExisting && Array.isArray(rawExisting.redirects) ? [...(rawExisting.redirects as unknown[])] : [];
      const existingIds = new Set((redirectsExisting?.redirects ?? []).map((rule) => rule.id.trim()));
      const existingSources = new Set<string>();
      for (const rule of redirectsExisting?.redirects ?? []) {
        const normalized = normalizeRedirectSource(rule.source);
        existingSources.add((normalized.ok ? normalized.value : rule.source.trim()).toLowerCase());
      }
      const addedSources = new Set<string>();
      let addedAny = false;
      for (const rule of cms.redirects) {
        const id = rule.id.trim();
        const base: RestoreMergeChange = { kind: 'redirect', key: id, label: rule.source + ' → ' + rule.destination };
        const check = validateRedirectRules([rule]);
        if (check.errors.length) {
          recordMergeSkip(
            collector,
            { ...base, reason: 'Redirect "' + id + '" skipped: ' + check.errors[0].message },
            false
          );
          continue;
        }
        const normalized = normalizeRedirectSource(rule.source);
        const sourceKey = (normalized.ok ? normalized.value : rule.source.trim()).toLowerCase();
        if (existingIds.has(id)) {
          recordMergeSkip(
            collector,
            { ...base, reason: 'Redirect id "' + id + '" already exists in ' + CMS_PATHS.redirects + '; the existing rule was kept.' },
            true
          );
          continue;
        }
        if (existingSources.has(sourceKey) || addedSources.has(sourceKey)) {
          recordMergeSkip(
            collector,
            {
              ...base,
              reason: 'Redirect source "' + rule.source + '" conflicts with an existing redirect in ' + CMS_PATHS.redirects + '; the existing rule was kept.',
            },
            true
          );
          continue;
        }
        existingIds.add(id);
        addedSources.add(sourceKey);
        nextItems.push(rule);
        addedAny = true;
        collector.added.push(base);
      }
      if (!existingPresent) {
        const data = { version: 1, redirects: nextItems };
        collector.jsonFiles.push({ path: CMS_PATHS.redirects, action: 'create', expectedSha: null, content: JSON.stringify(data, null, 2) + '\n', data });
      } else if (addedAny && rawExisting) {
        const data = { ...rawExisting, redirects: nextItems };
        collector.jsonFiles.push({
          path: CMS_PATHS.redirects,
          action: 'update',
          expectedSha: redirectsRead.sha as string,
          content: JSON.stringify(data, null, 2) + '\n',
          data,
        });
      }
    }
  }
  if (cms.present.settings) {
    if (settingsRead.status === 'absent') {
      const data = cms.settings;
      collector.jsonFiles.push({
        path: CMS_PATHS.settings,
        action: 'create',
        expectedSha: null,
        content: JSON.stringify(data, null, 2) + '\n',
        data,
      });
      collector.added.push({ kind: 'settings', key: CMS_PATHS.settings, label: 'CMS settings' });
    } else if (settingsRead.status === 'present' && settingsExisting) {
      recordMergeSkip(
        collector,
        {
          kind: 'settings',
          key: CMS_PATHS.settings,
          label: 'CMS settings',
          reason: 'Existing CMS settings in ' + CMS_PATHS.settings + ' were preserved; settings are not merged.',
        },
        true
      );
    }
  }

  // Register the restored project in projects.json, preserving existing entries and unknown fields.
  const projectsPathRaw = typeof state.projectsFile === 'string' ? state.projectsFile : 'src/data/projects.json';
  const projectsPath = normaliseRepoPath(projectsPathRaw);
  let registration: RestoreProjectRegistration | null = null;
  if (!safeRepoFilePath(projectsPath)) {
    errors.push('Restore projects file path "' + projectsPathRaw + '" is not a safe repository path; restore refused.');
  } else {
    const projectsRead = readExistingFile(state.projects, projectsPath, errors);
    if (projectsRead.status !== 'invalid') {
      const existingPresent = projectsRead.status === 'present';
      let projectsList: unknown[] | null = existingPresent ? null : [];
      if (existingPresent) {
        if (!Array.isArray(projectsRead.raw)) {
          errors.push(projectsPath + ' must be a JSON array to register a restored project; restore refused.');
        } else {
          let entriesOk = true;
          projectsRead.raw.forEach((entry, index) => {
            if (!isRecord(entry) || typeof entry.slug !== 'string' || !entry.slug.trim()) {
              errors.push(projectsPath + ' entry ' + (index + 1) + ' is invalid (expected an object with a slug); restore refused.');
              entriesOk = false;
            }
          });
          if (entriesOk) projectsList = projectsRead.raw.slice();
        }
      }
      if (projectsList) {
        const taken = projectsList.some(
          (entry) => isRecord(entry) && typeof entry.slug === 'string' && entry.slug.trim().toLowerCase() === plan.projectSlug.toLowerCase()
        );
        if (taken) {
          const reason = 'Project "' + plan.projectSlug + '" is already registered in ' + projectsPath + '. Choose a new project slug so the restore cannot touch an existing project.';
          errors.push(reason);
          recordMergeSkip(collector, { kind: 'project', key: plan.projectSlug, label: plan.projectSlug, reason }, true);
        } else {
          const meta = plan.project;
          const originalSlug = plan.originalProjectSlug || plan.projectSlug;
          registration = {
            slug: plan.projectSlug,
            name: meta?.name ?? prettifyProjectSlug(originalSlug),
            description: meta?.description ?? '',
            accent: meta?.accent ?? FALLBACK_ACCENT,
            accentLight: meta?.accentLight ?? FALLBACK_ACCENT_LIGHT,
            order: meta?.order ?? nextProjectOrder(projectsList),
            fromManifest: Boolean(meta),
          };
          const entry: Record<string, unknown> = {
            slug: registration.slug,
            name: registration.name,
            description: registration.description,
            accent: registration.accent,
            accentLight: registration.accentLight,
            order: registration.order,
          };
          const nextProjects = [...projectsList, entry];
          const expectedSha = existingPresent ? (projectsRead.sha as string) : null;
          collector.jsonFiles.push({
            path: projectsPath,
            action: existingPresent ? 'update' : 'create',
            expectedSha,
            content: JSON.stringify(nextProjects, null, 2) + '\n',
            data: nextProjects,
          });
          collector.added.push({
            kind: 'project',
            key: registration.slug,
            label: registration.name + ' (' + registration.slug + ')',
          });
        }
      }
    }
  }

  const counts = {
    pages: plan.summary.pages,
    assets: plan.summary.assets,
    fileCollisions: plan.summary.collisions,
    added: collector.added.length,
    skipped: collector.skipped.length,
    collisions: collector.collisions.length,
    jsonCreate: collector.jsonFiles.filter((file) => file.action === 'create').length,
    jsonUpdate: collector.jsonFiles.filter((file) => file.action === 'update').length,
  };
  return {
    valid: errors.length === 0,
    errors,
    warnings: [...plan.warnings, ...collector.warnings],
    projectSlug: plan.projectSlug,
    contentRoot: plan.contentRoot,
    files: plan.files,
    cms,
    added: collector.added,
    skipped: collector.skipped,
    collisions: collector.collisions,
    jsonFiles: collector.jsonFiles,
    registration,
    counts,
  };
}

export interface RestoreCommitPlan {
  message: string;
  files: ImportCommitFile[];
  /**
   * Expected blob SHA per touched path: null for new pages/assets/CMS files and
   * the current blob SHA at the pinned head for updated CMS/projects files.
   */
  expectedShas: Record<string, string | null>;
  skipped: Array<{ archivePath: string; targetPath: string; reason: string }>;
  warnings: string[];
}

/**
 * Turn a restore plan (and optionally a merge result) into one commit plan.
 * Without `merge`, only create-only pages/assets are emitted (legacy behavior).
 * With `merge`, merged CMS JSON updates carry their pinned existing blob SHA.
 */
export function buildRestoreCommit(
  plan: RestorePlan,
  options: { message?: string; merge?: RestoreMergeResult } = {}
): RestoreCommitPlan {
  if (!plan || plan.valid !== true) {
    throw new Error('Cannot commit an invalid restore plan' + (plan?.errors?.length ? ': ' + plan.errors[0] : '.'));
  }
  const files: ImportCommitFile[] = [];
  const expectedShas: Record<string, string | null> = {};
  const skipped: RestoreCommitPlan['skipped'] = [];
  const seen = new Set<string>();
  for (const file of plan.files) {
    if (file.action !== 'create' || file.content === undefined) {
      skipped.push({
        archivePath: file.archivePath,
        targetPath: file.targetPath,
        reason: file.warnings[0] ?? 'Collisions are never overwritten.',
      });
      continue;
    }
    const lower = file.targetPath.toLowerCase();
    if (seen.has(lower)) throw new Error('Restore plan contains two creates for ' + file.targetPath + '.');
    seen.add(lower);
    files.push(toCommitFile(file.targetPath, file.content));
    expectedShas[file.targetPath] = null;
  }
  const merge = options.merge;
  if (merge) {
    if (merge.valid !== true) {
      throw new Error('Cannot commit an invalid restore merge' + (merge.errors?.length ? ': ' + merge.errors[0] : '.'));
    }
    if (merge.projectSlug !== plan.projectSlug) {
      throw new Error('Restore merge was planned for a different project slug.');
    }
    for (const jsonFile of merge.jsonFiles) {
      if (jsonFile.action === 'update' && (typeof jsonFile.expectedSha !== 'string' || !jsonFile.expectedSha)) {
        throw new Error('Merged file update ' + jsonFile.path + ' is missing its expected blob SHA.');
      }
      if (jsonFile.action === 'create' && jsonFile.expectedSha !== null) {
        throw new Error('Merged file create ' + jsonFile.path + ' must have expectedSha null.');
      }
      const lower = jsonFile.path.toLowerCase();
      if (seen.has(lower)) throw new Error('Restore plan contains more than one write for ' + jsonFile.path + '.');
      seen.add(lower);
      files.push({ path: jsonFile.path, content: jsonFile.content, encoding: 'utf-8' });
      expectedShas[jsonFile.path] = jsonFile.action === 'update' ? (jsonFile.expectedSha as string) : null;
    }
    for (const change of merge.skipped) {
      skipped.push({
        archivePath: change.kind + ':' + change.key,
        targetPath: '',
        reason: change.reason ?? 'Skipped.',
      });
    }
  }
  const defaultMessage =
    files.length === 1
      ? 'docs: restore ' + posixBasename(files[0].path) + ' into ' + plan.projectSlug
      : 'docs: restore ' + plan.summary.pages + ' pages and ' + plan.summary.assets + ' images into ' + plan.projectSlug;
  return {
    message: options.message?.trim() || defaultMessage,
    files,
    expectedShas,
    skipped,
    warnings: merge ? merge.warnings.slice() : plan.warnings.slice(),
  };
}
