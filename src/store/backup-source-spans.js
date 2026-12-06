'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const journal = require('../shared/maintenance-journal');

const SOURCE_CHUNK_BYTES = 64 * 1024;
const INLINE_VALUE_BYTES = 64 * 1024;
const badIndex = message => Object.assign(new Error(message), { code: 'BACKUP_SOURCE_INDEX_INVALID', status: 400 });
const changedSource = () => Object.assign(new Error('备份索引引用的源文件内容已变化。'), { code: 'BACKUP_FILE_CHANGED', status: 400 });
const whitespace = byte => byte === 32 || byte === 9 || byte === 10 || byte === 13;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

// This only locates raw byte ranges. The existing stream-json parser remains
// the authority for JSON syntax, UTF-8, duplicate keys and numeric validity.
// The producer waits for its consumer between chunks, with one possible final
// literal waiting for its following boundary. No whole-document span list exists.
class SourceSpanTracker {
  constructor({ structuralObject, childPath, maxRecordBytes, onPendingChanged = () => {} }) {
    this.structuralObject = structuralObject; this.childPath = childPath; this.maxRecordBytes = maxRecordBytes;
    this.onPendingChanged = onPendingChanged; this.offset = 0; this.stack = []; this.capture = null; this.key = null;
    this.prefix = true; this.bomBytes = 0;
    this.queue = new Array(SOURCE_CHUNK_BYTES + 2); this.head = 0; this.tail = 0; this.pending = 0; this.peakPending = 0;
  }
  nextTarget() {
    const parent = this.stack.at(-1);
    if (!parent) return { path: '', array: false };
    if (parent.kind === 'array') { parent.phase = 'after'; return { path: parent.path, array: true, position: parent.count++ }; }
    const pointer = this.childPath(parent.path, parent.key); parent.key = null; parent.phase = 'after';
    return { path: pointer, array: false };
  }
  enqueue(value) {
    if (this.pending === this.queue.length) throw badIndex('备份源范围定位超过有界缓冲区。');
    this.queue[this.tail] = value; this.tail = (this.tail + 1) % this.queue.length; this.pending++;
    this.peakPending = Math.max(this.peakPending, this.pending);
  }
  take(target) {
    if (!this.pending) throw badIndex('备份解析值缺少对应的源文件范围。');
    const span = this.queue[this.head]; this.queue[this.head] = undefined; this.head = (this.head + 1) % this.queue.length; this.pending--;
    if (span.path !== target.path || span.array !== target.array || span.position !== target.position) throw badIndex('备份解析值与源文件范围不一致。');
    this.onPendingChanged(); return span;
  }
  finishCapture(end) {
    const value = this.capture;
    this.enqueue({ ...value.target, offset: value.offset, length: end - value.offset, sha256: value.hash.digest('hex') });
    this.capture = null;
  }
  keyPart(buffer) {
    if (!buffer.length) return;
    this.key.bytes += buffer.length;
    // A legal \uXXXX spelling may need six raw bytes per decoded ASCII byte.
    if (this.key.bytes > 6 * this.maxRecordBytes + 1024 * 1024) throw badIndex('备份字段名称的原始编码过大。');
    this.key.parts.push(Buffer.from(buffer));
  }
  write(chunk) {
    if (chunk.length > SOURCE_CHUNK_BYTES) throw badIndex('备份源定位输入块超过支持范围。');
    let index = 0, captureStart = this.capture ? 0 : null, keyStart = this.key ? 0 : null;
    const complete = end => {
      this.capture.hash.update(chunk.subarray(captureStart, end)); this.finishCapture(this.offset + end); captureStart = null;
    };
    while (index < chunk.length) {
      const byte = chunk[index];
      if (this.prefix) {
        if (this.offset + index === 0 && byte === 0xef) this.bomBytes = 3;
        if (this.bomBytes) { this.bomBytes--; index++; if (!this.bomBytes) this.prefix = false; continue; }
        this.prefix = false;
      }
      if (this.key) {
        if (this.key.escaped) this.key.escaped = false;
        else if (byte === 92) this.key.escaped = true;
        else if (byte === 34) {
          this.keyPart(chunk.subarray(keyStart, index + 1));
          const value = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(this.key.parts, this.key.bytes));
          const parent = this.stack.at(-1); parent.key = JSON.parse(value); parent.phase = 'colon';
          this.key = null; keyStart = null;
        }
        index++; continue;
      }
      if (this.capture) {
        const current = this.capture;
        if (current.mode === 'number') {
          if (whitespace(byte) || byte === 44 || byte === 93 || byte === 125) { complete(index); continue; }
        } else if (current.mode === 'literal') {
          if (++current.literalRead === current.literalLength) complete(index + 1);
        } else if (current.inString) {
          if (current.escaped) current.escaped = false;
          else if (byte === 92) current.escaped = true;
          else if (byte === 34) {
            current.inString = false;
            if (current.mode === 'string') complete(index + 1);
          }
        } else if (byte === 34) current.inString = true;
        else if (byte === 123 || byte === 91) current.depth++;
        else if (byte === 125 || byte === 93) { if (--current.depth === 0) complete(index + 1); }
        index++; continue;
      }
      if (whitespace(byte)) { index++; continue; }
      const parent = this.stack.at(-1);
      if (byte === 125 || byte === 93) { this.stack.pop(); index++; continue; }
      if (byte === 44) { if (parent) parent.phase = parent.kind === 'object' ? 'key' : 'value'; index++; continue; }
      if (byte === 58) { if (parent) parent.phase = 'value'; index++; continue; }
      if (parent?.kind === 'object' && parent.phase === 'key' && byte === 34) {
        this.key = { parts: [], bytes: 0, escaped: false }; keyStart = index; index++; continue;
      }
      const target = this.nextTarget();
      if (!target.array && (byte === 91 || byte === 123 && this.structuralObject(target.path))) {
        const kind = byte === 91 ? 'array' : 'object';
        this.stack.push({ kind, path: target.path, key: null, count: 0, phase: kind === 'array' ? 'value' : 'key' });
        index++; continue;
      }
      const mode = byte === 34 ? 'string' : byte === 123 || byte === 91 ? 'container' : [116, 102, 110].includes(byte) ? 'literal' : 'number';
      this.capture = { target, offset: this.offset + index, hash: crypto.createHash('sha256'), mode,
        inString: mode === 'string', escaped: false, depth: 1, literalRead: 1, literalLength: byte === 102 ? 5 : 4 };
      captureStart = index; index++;
    }
    if (this.capture) this.capture.hash.update(chunk.subarray(captureStart));
    if (this.key) this.keyPart(chunk.subarray(keyStart));
    this.offset += chunk.length;
  }
  finish() {
    if (this.capture?.mode === 'number') this.finishCapture(this.offset);
  }
  assertConsumed() {
    if (this.pending || this.capture || this.key || this.stack.length) throw badIndex('备份源文件范围未与解析结果完整配对。');
  }
}

function hasSourceSpan(row) { return row && row.source_offset !== undefined && row.source_offset !== null; }
function descriptorStamp(fd) {
  const stat = fs.fstatSync(fd, { bigint: true });
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeNs };
}
function sameStamp(first, second) { return ['dev', 'ino', 'size', 'mtime'].every(key => first[key] === second[key]); }
function hashDescriptor(fd, bytes, signal) {
  const hash = crypto.createHash('sha256'), chunk = Buffer.allocUnsafe(SOURCE_CHUNK_BYTES); let position = 0;
  while (position < bytes) {
    signal?.throwIfAborted();
    const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, bytes - position), position);
    if (!count) throw changedSource(); hash.update(chunk.subarray(0, count)); position += count;
  }
  return hash.digest('hex');
}

// Remove formatting whitespace and compact Unicode escapes before materializing
// one JSON value. In particular, 32 MiB of decoded ASCII must not require a
// 192 MiB raw string. Surrogate pairs are joined; lone surrogates stay escaped.
// JSON.parse still interprets the value and both original/canonical hashes must
// match the index produced by the semantic stream-json parser.
class JsonSpanCompactor {
  constructor(maxBytes) {
    this.maxBytes = maxBytes; this.parts = []; this.chunk = null; this.used = 0; this.bytes = 0;
    this.inString = false; this.escape = 0; this.unicode = 0; this.digits = 0; this.highSurrogate = 0;
  }
  flush() {
    if (!this.used) return;
    this.bytes += this.used;
    if (this.bytes > this.maxBytes) throw badIndex('备份记录的原始编码超过有界读取范围。');
    this.parts.push(this.chunk.subarray(0, this.used)); this.chunk = null; this.used = 0;
  }
  byte(value) {
    this.chunk ||= Buffer.allocUnsafe(SOURCE_CHUNK_BYTES);
    this.chunk[this.used++] = value;
    if (this.used === this.chunk.length) this.flush();
  }
  surrogate(value) {
    this.byte(92); this.byte(117);
    for (const shift of [12, 8, 4, 0]) { const digit = value >> shift & 15; this.byte(digit < 10 ? digit + 48 : digit + 87); }
  }
  flushHighSurrogate() {
    if (this.highSurrogate) { this.surrogate(this.highSurrogate); this.highSurrogate = 0; }
  }
  codeUnit(value) {
    if (this.highSurrogate && value >= 0xdc00 && value <= 0xdfff) {
      const point = 0x10000 + ((this.highSurrogate - 0xd800) << 10) + value - 0xdc00; this.highSurrogate = 0;
      this.byte(0xf0 | point >> 18); this.byte(0x80 | point >> 12 & 63); this.byte(0x80 | point >> 6 & 63); this.byte(0x80 | point & 63); return;
    }
    this.flushHighSurrogate();
    if (value >= 0xd800 && value <= 0xdbff) { this.highSurrogate = value; return; }
    if (value === 8 || value === 9 || value === 10 || value === 12 || value === 13) {
      this.byte(92); this.byte(value === 8 ? 98 : value === 9 ? 116 : value === 10 ? 110 : value === 12 ? 102 : 114); return;
    }
    if (value < 32 || value >= 0xdc00 && value <= 0xdfff) { this.surrogate(value); return; }
    if (value === 34 || value === 92) { this.byte(92); this.byte(value); return; }
    if (value < 0x80) this.byte(value);
    else if (value < 0x800) { this.byte(0xc0 | value >> 6); this.byte(0x80 | value & 63); }
    else { this.byte(0xe0 | value >> 12); this.byte(0x80 | value >> 6 & 63); this.byte(0x80 | value & 63); }
  }
  write(input) {
    for (const value of input) {
      if (!this.inString) {
        if (!whitespace(value)) { this.byte(value); if (value === 34) this.inString = true; }
      } else if (this.escape === 2) {
        const digit = value >= 48 && value <= 57 ? value - 48 : value >= 65 && value <= 70 ? value - 55 : value >= 97 && value <= 102 ? value - 87 : -1;
        if (digit < 0) throw badIndex('备份源范围包含无效的 Unicode 转义。');
        this.unicode = this.unicode * 16 + digit;
        if (++this.digits === 4) { this.codeUnit(this.unicode); this.escape = 0; }
      } else if (this.escape === 1) {
        if (value === 117) { this.escape = 2; this.unicode = 0; this.digits = 0; }
        else { this.flushHighSurrogate(); if (value !== 47) this.byte(92); this.byte(value); this.escape = 0; }
      } else if (value === 92) this.escape = 1;
      else { this.flushHighSurrogate(); this.byte(value); if (value === 34) this.inString = false; }
    }
  }
  text() {
    if (this.inString || this.escape || this.highSurrogate) throw badIndex('备份源范围的 JSON 文本没有完整结束。');
    this.flush();
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(this.parts, this.bytes));
  }
}

function createSourceReader(sourcePath, { fd = null, fileBytes, maxFileBytes, expectedHash = null, maxRecordBytes, canonicalJson, signal = null } = {}) {
  let closed = false;
  const close = () => { if (!closed) { closed = true; if (fd !== null) fs.closeSync(fd); } };
  try {
    sourcePath = journal.safePath(sourcePath);
    fd ??= fs.openSync(sourcePath, 'r');
    const stamp = descriptorStamp(fd);
    if (!Number.isSafeInteger(fileBytes) || fileBytes < 0 || fileBytes > maxFileBytes || stamp.size !== BigInt(fileBytes)) throw changedSource();
    const assertStable = () => { if (closed || !sameStamp(stamp, descriptorStamp(fd))) throw changedSource(); signal?.throwIfAborted(); };
    if (expectedHash && hashDescriptor(fd, fileBytes, signal) !== expectedHash) throw changedSource();
    assertStable();
    return { fd, close, assertStable,
      readCanonical(row) {
        const start = row.source_offset, length = row.source_length, canonicalBytes = row.canonical_bytes;
        if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 || start + length > fileBytes
          || !Number.isSafeInteger(canonicalBytes) || canonicalBytes < 1 || canonicalBytes > maxRecordBytes
          || !/^[a-f0-9]{64}$/.test(row.source_sha256 || '') || !/^[a-f0-9]{64}$/.test(row.canonical_sha256 || '')) throw badIndex('备份索引的源范围或校验信息无效。');
        assertStable();
        const rawHash = crypto.createHash('sha256'), chunk = Buffer.allocUnsafe(SOURCE_CHUNK_BYTES), compact = new JsonSpanCompactor(maxRecordBytes + 1024 * 1024);
        let position = start;
        while (position < start + length) {
          signal?.throwIfAborted();
          const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, start + length - position), position);
          if (!count) throw changedSource(); rawHash.update(chunk.subarray(0, count)); position += count;
          compact.write(chunk.subarray(0, count));
        }
        if (rawHash.digest('hex') !== row.source_sha256) throw changedSource();
        assertStable();
        const raw = compact.text();
        let canonical;
        try { canonical = canonicalJson(JSON.parse(raw)); } catch { throw badIndex('备份源范围无法恢复为已核验的 JSON 值。'); }
        if (Buffer.byteLength(canonical) !== canonicalBytes || digest(canonical) !== row.canonical_sha256) throw changedSource();
        return canonical;
      }
    };
  } catch (error) { try { close(); } catch {} throw error; }
}

module.exports = { SOURCE_CHUNK_BYTES, INLINE_VALUE_BYTES, SourceSpanTracker, hasSourceSpan, createSourceReader, descriptorStamp, sameStamp, hashDescriptor };
