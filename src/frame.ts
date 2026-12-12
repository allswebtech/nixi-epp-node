/**
 * EPP over TCP framing (RFC 5734 §4): a 4-byte big-endian length that counts itself, then
 * that many minus four bytes of UTF-8 XML.
 */

/** The largest frame sent or accepted, header included (4 MiB). */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const HEADER_BYTES = 4;

export class FrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FrameError';
  }
}

export function encodeFrame(xml: string): Buffer {
  const bodyLength = Buffer.byteLength(xml, 'utf8');
  const total = bodyLength + HEADER_BYTES;
  if (total > MAX_FRAME_BYTES) throw new FrameError(`the command is ${total} bytes, over the ${MAX_FRAME_BYTES}-byte frame limit`);
  const frame = Buffer.allocUnsafe(total);
  frame.writeUInt32BE(total, 0);
  frame.write(xml, HEADER_BYTES, 'utf8');
  return frame;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Collects socket chunks and returns whole frames. TCP may split a frame anywhere (even inside
 * the header) or deliver several frames in one chunk. Chunks are kept as a list and joined once
 * per frame, so a peer that trickles bytes costs no quadratic copying.
 */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private size = 0;
  private expected = -1;
  private readonly maxBytes: number;

  constructor(maxBytes: number = MAX_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  /** Bytes received and not yet returned as part of a frame. */
  get buffered(): number {
    return this.size;
  }

  /** Add a chunk; returns every frame it completed (as text). Throws `FrameError` on a bad frame. */
  push(chunk: Buffer): string[] {
    if (chunk.length) {
      this.chunks.push(chunk);
      this.size += chunk.length;
    }
    const out: string[] = [];
    for (;;) {
      if (this.expected < 0) {
        if (this.size < HEADER_BYTES) break;
        const header = this.peek(HEADER_BYTES);
        const total = header.readUInt32BE(0);
        if (total <= HEADER_BYTES) throw new FrameError(`invalid frame length ${total} (it counts its own 4 header bytes, and EPP frames are never empty)`);
        if (total > this.maxBytes) throw new FrameError(`a frame of ${total} bytes is over the ${this.maxBytes}-byte limit`);
        this.expected = total;
      }
      if (this.size < this.expected) break;
      const frame = this.take(this.expected);
      this.expected = -1;
      try {
        out.push(utf8.decode(frame.subarray(HEADER_BYTES)));
      } catch {
        throw new FrameError('the frame is not valid UTF-8');
      }
    }
    return out;
  }

  private peek(n: number): Buffer {
    const first = this.chunks[0]!;
    if (first.length >= n) return first.subarray(0, n);
    return Buffer.concat(this.chunks, Math.max(n, 0)).subarray(0, n);
  }

  private take(n: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.size);
    const frame = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    return frame;
  }
}
