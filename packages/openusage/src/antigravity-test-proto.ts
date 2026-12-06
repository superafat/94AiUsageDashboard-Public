// Test-only protobuf encoder for synthetic Antigravity fixtures. Not exported from the package.

export function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 128) {
    bytes.push((rest % 128) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

export const vfield = (number: number, value: number) => Buffer.concat([varint(number * 8), varint(value)]);
export const bfield = (number: number, value: Buffer | string) => {
  const payload = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([varint(number * 8 + 2), varint(payload.length), payload]);
};

export interface GenerationFixture {
  model?: string;
  label?: string;
  systemPrompt?: number;
  input?: number;
  output?: number;
  thinking?: number;
  cacheRead?: number;
  /** Embedded timing (field 9 → 4 → 1), in seconds. */
  embeddedSeconds?: number;
}

export function generationBlob(fixture: GenerationFixture): Buffer {
  const usage: Buffer[] = [];
  if (fixture.systemPrompt !== undefined) usage.push(vfield(1, fixture.systemPrompt));
  if (fixture.input !== undefined) usage.push(vfield(2, fixture.input));
  if (fixture.output !== undefined) usage.push(vfield(3, fixture.output));
  if (fixture.cacheRead !== undefined) usage.push(vfield(5, fixture.cacheRead));
  usage.push(vfield(6, 24));
  if (fixture.output !== undefined) {
    const thinking = fixture.thinking ?? 0;
    usage.push(vfield(9, thinking), vfield(10, fixture.output - thinking));
  }
  const wrapper: Buffer[] = [bfield(2, 'PRIVATE PROMPT TEXT'), bfield(4, Buffer.concat(usage))];
  if (fixture.embeddedSeconds !== undefined) wrapper.push(bfield(9, bfield(4, vfield(1, fixture.embeddedSeconds))));
  if (fixture.model !== undefined) wrapper.push(bfield(19, fixture.model));
  if (fixture.label !== undefined) wrapper.push(bfield(21, fixture.label));
  return Buffer.concat([bfield(1, Buffer.concat(wrapper)), vfield(7, 3)]);
}

export const stepMetadata = (seconds: number) => Buffer.concat([bfield(1, Buffer.concat([vfield(1, seconds), vfield(2, 5)])), vfield(3, 1)]);
