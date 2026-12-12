import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FrameDecoder, FrameError, MAX_FRAME_BYTES, encodeFrame } from '../src/frame.js';

describe('framing (RFC 5734)', () => {
  it('the 4-byte big-endian length counts itself', () => {
    const f = encodeFrame('<epp/>');
    assert.equal(f.readUInt32BE(0), 4 + 6);
    assert.equal(f.subarray(4).toString(), '<epp/>');
  });

  it('counts UTF-8 bytes, not characters', () => {
    const f = encodeFrame('é');
    assert.equal(f.readUInt32BE(0), 4 + 2);
  });

  it('reassembles a frame split anywhere, even inside the header', () => {
    const f = encodeFrame('<epp>héllo</epp>');
    for (let cut = 1; cut < f.length; cut++) {
      const d = new FrameDecoder();
      assert.deepEqual(d.push(f.subarray(0, cut)), []);
      assert.deepEqual(d.push(f.subarray(cut)), ['<epp>héllo</epp>']);
      assert.equal(d.buffered, 0);
    }
  });

  it('reads byte by byte (a trickling peer)', () => {
    const f = encodeFrame('<epp>slow</epp>');
    const d = new FrameDecoder();
    const out: string[] = [];
    for (const b of f) out.push(...d.push(Buffer.from([b])));
    assert.deepEqual(out, ['<epp>slow</epp>']);
  });

  it('returns several frames from one chunk, keeping the rest', () => {
    const a = encodeFrame('<a/>');
    const b = encodeFrame('<b/>');
    const c = encodeFrame('<c/>');
    const d = new FrameDecoder();
    assert.deepEqual(d.push(Buffer.concat([a, b, c.subarray(0, 3)])), ['<a/>', '<b/>']);
    assert.deepEqual(d.push(c.subarray(3)), ['<c/>']);
  });

  it('refuses a frame over 4 MiB from its header alone', () => {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(MAX_FRAME_BYTES + 1, 0);
    assert.throws(() => new FrameDecoder().push(h), FrameError);
  });

  it('accepts exactly 4 MiB', () => {
    const body = 'x'.repeat(MAX_FRAME_BYTES - 4);
    assert.equal(new FrameDecoder().push(encodeFrame(body))[0]!.length, body.length);
  });

  it('refuses lengths that do not count the header, and empty frames', () => {
    for (const n of [0, 3, 4]) {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(n, 0);
      assert.throws(() => new FrameDecoder().push(h), FrameError, `length ${n}`);
    }
  });

  it('refuses invalid UTF-8', () => {
    const f = Buffer.from([0, 0, 0, 6, 0xc3, 0x28]);
    assert.throws(() => new FrameDecoder().push(f), /UTF-8/);
  });

  it('refuses to encode a command over the limit', () => {
    assert.throws(() => encodeFrame('x'.repeat(MAX_FRAME_BYTES)), FrameError);
  });
});
