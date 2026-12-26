/** Unsigned and signed LEB128 codecs used by the VRB container and the Wasm emitter. */

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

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
  let bytes = 0;
  while (i < buf.length) {
    const byte = buf[i]!;
    i++;
    bytes++;
    if (bytes > 5) throw new Error("uleb128: overlong");
    const payload = byte & 0x7f;
    if (bytes === 5 && payload > 0x0f) throw new Error("uleb128: overflow");
    result += payload * 2 ** shift;
    if ((byte & 0x80) === 0) {
      if (bytes > 1 && payload === 0) throw new Error("uleb128: overlong");
      if (result > 0xffffffff) throw new Error("uleb128: overflow");
      return { value: result >>> 0, next: i };
    }
    shift += 7;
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
  let bytes = 0;
  while (i < buf.length) {
    byte = buf[i]!;
    i++;
    bytes++;
    if (bytes > 5) throw new Error("sleb128: overlong");
    result |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) break;
  }
  if ((byte & 0x80) !== 0) throw new Error("sleb128: truncated");
  if (shift < 32 && (byte & 0x40) !== 0) result |= -1 << shift;
  result |= 0;
  if (result > 0x7fffffff || result < -0x80000000) throw new Error("sleb128: overflow");
  return { value: result, next: i };
}

export class ByteWriter {
  private buf: Uint8Array;
  private len = 0;
  private readonly scratch = new ArrayBuffer(8);
  private readonly view = new DataView(this.scratch);

  constructor(capacity = 256) {
    this.buf = new Uint8Array(capacity);
  }

  get length(): number {
    return this.len;
  }

  private ensure(extra: number): void {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length || 256;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }

  uleb(v: number): void {
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`uleb128: expected non-negative finite number, got ${v}`);
    }
    let n = Math.floor(v);
    do {
      let byte = n & 0x7f;
      n = Math.floor(n / 128);
      if (n !== 0) byte |= 0x80;
      this.u8(byte);
    } while (n !== 0);
  }

  sleb(v: number): void {
    this.bytes(encodeSleb128(v));
  }

  f64(v: number): void {
    this.view.setFloat64(0, v, true);
    this.ensure(8);
    for (let i = 0; i < 8; i++) this.buf[this.len++] = this.view.getUint8(i);
  }

  i64(v: bigint): void {
    this.view.setBigInt64(0, v, true);
    this.ensure(8);
    for (let i = 0; i < 8; i++) this.buf[this.len++] = this.view.getUint8(i);
  }

  str(s: string): void {
    const enc = TEXT_ENCODER.encode(s);
    this.uleb(enc.length);
    this.bytes(enc);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export class ByteReader {
  offset = 0;
  constructor(readonly buf: Uint8Array) {}

  get remaining(): number {
    return this.buf.length - this.offset;
  }

  u8(): number {
    if (this.offset >= this.buf.length) throw new Error("vrb: truncated u8");
    return this.buf[this.offset++]!;
  }

  bytes(n: number): Uint8Array {
    if (!Number.isInteger(n) || n < 0) throw new Error("vrb: invalid byte length");
    if (this.offset + n > this.buf.length) throw new Error("vrb: truncated bytes");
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

  i64(): bigint {
    const b = this.bytes(8);
    return new DataView(b.buffer, b.byteOffset, 8).getBigInt64(0, true);
  }

  str(): string {
    const n = this.uleb();
    if (n > this.remaining) throw new Error("vrb: truncated bytes");
    return TEXT_DECODER.decode(this.bytes(n));
  }

  count(label: string): number {
    const n = this.uleb();
    if (!Number.isInteger(n) || n < 0) throw new Error(`vrb: invalid ${label} count`);
    if (n > this.remaining) throw new Error(`vrb: ${label} count exceeds remaining bytes`);
    return n;
  }
}
