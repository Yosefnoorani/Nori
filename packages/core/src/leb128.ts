/** Unsigned and signed LEB128 codecs used by the AXB container and the Wasm emitter. */

export function encodeUleb128(value: number): Uint8Array {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`uleb128: expected non-negative finite number, got ${value}`);
  }
  let n = Math.floor(value);
  const out: number[] = [];
  do {
    let byte = n & 0x7f;
    n = Math.floor(n / 128);
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return Uint8Array.from(out);
}

export function decodeUleb128(buf: Uint8Array, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i]!;
    i++;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value: result, next: i };
    shift += 7;
    if (shift > 63) throw new Error("uleb128: overflow");
  }
  throw new Error("uleb128: truncated");
}

export function encodeSleb128(value: number): Uint8Array {
  let n = Math.trunc(value);
  const out: number[] = [];
  let more = true;
  while (more) {
    let byte = n & 0x7f;
    n >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((n === 0 && !signBit) || (n === -1 && signBit)) more = false;
    else byte |= 0x80;
    out.push(byte);
  }
  return Uint8Array.from(out);
}

export function decodeSleb128(buf: Uint8Array, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let i = offset;
  let byte = 0;
  while (i < buf.length) {
    byte = buf[i]!;
    i++;
    result |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) break;
    if (shift > 63) throw new Error("sleb128: overflow");
  }
  if ((byte & 0x80) !== 0) throw new Error("sleb128: truncated");
  if (shift < 32 && (byte & 0x40) !== 0) result |= -1 << shift;
  return { value: result, next: i };
}

export class ByteWriter {
  private chunks: number[] = [];

  get length(): number {
    return this.chunks.length;
  }

  u8(v: number): void {
    this.chunks.push(v & 0xff);
  }

  bytes(b: Uint8Array): void {
    for (const x of b) this.chunks.push(x);
  }

  uleb(v: number): void {
    this.bytes(encodeUleb128(v));
  }

  sleb(v: number): void {
    this.bytes(encodeSleb128(v));
  }

  f64(v: number): void {
    const tmp = new ArrayBuffer(8);
    new DataView(tmp).setFloat64(0, v, true);
    this.bytes(new Uint8Array(tmp));
  }

  i64(v: bigint): void {
    const tmp = new ArrayBuffer(8);
    new DataView(tmp).setBigInt64(0, v, true);
    this.bytes(new Uint8Array(tmp));
  }

  str(s: string): void {
    const enc = new TextEncoder().encode(s);
    this.uleb(enc.length);
    this.bytes(enc);
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }
}

export class ByteReader {
  offset = 0;
  constructor(readonly buf: Uint8Array) {}

  get remaining(): number {
    return this.buf.length - this.offset;
  }

  u8(): number {
    if (this.offset >= this.buf.length) throw new Error("axb: truncated u8");
    return this.buf[this.offset++]!;
  }

  bytes(n: number): Uint8Array {
    if (this.offset + n > this.buf.length) throw new Error("axb: truncated bytes");
    const slice = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return slice;
  }

  uleb(): number {
    const { value, next } = decodeUleb128(this.buf, this.offset);
    this.offset = next;
    return value;
  }

  sleb(): number {
    const { value, next } = decodeSleb128(this.buf, this.offset);
    this.offset = next;
    return value;
  }

  f64(): number {
    const b = this.bytes(8);
    return new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, true);
  }

  str(): string {
    const n = this.uleb();
    return new TextDecoder().decode(this.bytes(n));
  }
}
