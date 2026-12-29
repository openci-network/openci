function utf8CharLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc0 && lead < 0xe0) return 2;
  if (lead >= 0xe0 && lead < 0xf0) return 3;
  if (lead >= 0xf0 && lead < 0xf8) return 4;
  return 1;
}

function completeUtf8PrefixLength(buf: Buffer): number {
  let i = buf.length - 1;
  while (i >= 0 && buf.length - i < 4) {
    const byte = buf[i];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    i -= 1;
  }
  const lead = buf[i];
  if (lead === undefined) return buf.length;
  return buf.length - i < utf8CharLength(lead) ? i : buf.length;
}

function utf8TailStart(buf: Buffer): number {
  let i = 0;
  while (i < buf.length) {
    const byte = buf[i];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    i += 1;
  }
  return i;
}

export class LogCapture {
  total = 0;
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private readonly tailBuf: Uint8Array;
  private tailPos = 0;
  private tailLen = 0;
  private readonly headMax: number;
  private readonly tailMax: number;

  constructor(max: number) {
    this.headMax = Math.floor(max / 2);
    this.tailMax = max - this.headMax;
    this.tailBuf = new Uint8Array(this.tailMax);
  }

  push(chunk: Uint8Array): void {
    this.total += chunk.byteLength;
    let rest = chunk;
    if (this.headBytes < this.headMax) {
      const take = Math.min(this.headMax - this.headBytes, rest.byteLength);
      this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.byteLength > 0 && this.tailMax > 0) {
      if (rest.byteLength >= this.tailMax) {
        this.tailBuf.set(rest.subarray(rest.byteLength - this.tailMax), 0);
        this.tailPos = 0;
        this.tailLen = this.tailMax;
      } else {
        const first = Math.min(this.tailMax - this.tailPos, rest.byteLength);
        this.tailBuf.set(rest.subarray(0, first), this.tailPos);
        if (first < rest.byteLength) this.tailBuf.set(rest.subarray(first), 0);
        this.tailPos = (this.tailPos + rest.byteLength) % this.tailMax;
        this.tailLen = Math.min(this.tailMax, this.tailLen + rest.byteLength);
      }
    }
  }

  private tailBytes(): Buffer {
    if (this.tailLen === 0) return Buffer.alloc(0);
    if (this.tailLen < this.tailMax) return Buffer.from(this.tailBuf.subarray(0, this.tailLen));
    const out = Buffer.allocUnsafe(this.tailMax);
    const first = this.tailMax - this.tailPos;
    out.set(this.tailBuf.subarray(this.tailPos), 0);
    out.set(this.tailBuf.subarray(0, this.tailPos), first);
    return out;
  }

  text(): string {
    const tail = this.tailBytes();
    const dropped = this.total - this.headBytes - tail.byteLength;
    if (dropped === 0) return Buffer.concat([...this.head, tail]).toString("utf8");
    const head = Buffer.concat(this.head);
    const marker = `\n[... ${dropped} bytes of output truncated ...]\n`;
    return (
      head.subarray(0, completeUtf8PrefixLength(head)).toString("utf8") +
      marker +
      tail.subarray(utf8TailStart(tail)).toString("utf8")
    );
  }
}
