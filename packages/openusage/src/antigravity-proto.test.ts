import { describe, expect, it } from 'vitest';
import { AntigravityStreamDecoder, decodeAntigravityGeneration } from './antigravity-proto';
import { bfield, generationBlob, stepMetadata, vfield } from './antigravity-test-proto';

const seconds = 1_796_000_000;

describe('Antigravity generation decoding', () => {
  it('sums system prompt, input, output and cache read without adding thinking/visible splits again', () => {
    const blob = generationBlob({ model: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (High)',
      systemPrompt: 1_000, input: 3_700, output: 900, thinking: 600, cacheRead: 259_000 });
    expect(decodeAntigravityGeneration(blob, stepMetadata(seconds))).toEqual({
      kind: 'generation', modelId: 'gemini-4-hydrogen', at: seconds * 1000, tokens: 1_000 + 3_700 + 900 + 259_000,
    });
  });

  it('prefers the embedded timestamp and falls back to steps.metadata', () => {
    const embedded = generationBlob({ model: 'm', input: 1, embeddedSeconds: seconds + 60 });
    expect(decodeAntigravityGeneration(embedded, stepMetadata(seconds))).toMatchObject({ at: (seconds + 60) * 1000 });
    const fallback = generationBlob({ model: 'm', input: 1 });
    expect(decodeAntigravityGeneration(fallback, stepMetadata(seconds))).toMatchObject({ at: seconds * 1000 });
  });

  it('marks a generation without any timestamp as undated instead of guessing a day', () => {
    expect(decodeAntigravityGeneration(generationBlob({ model: 'm', input: 5, output: 5 }))).toEqual({ kind: 'undated' });
    expect(decodeAntigravityGeneration(generationBlob({ model: 'm', input: 5 }), stepMetadata(0))).toEqual({ kind: 'undated' });
  });

  it('ignores system-prompt bookkeeping rows and rows without a usage message', () => {
    expect(decodeAntigravityGeneration(generationBlob({ systemPrompt: 9_000 }), stepMetadata(seconds))).toEqual({ kind: 'ignored' });
    expect(decodeAntigravityGeneration(bfield(1, bfield(19, 'm')), stepMetadata(seconds))).toEqual({ kind: 'ignored' });
    expect(decodeAntigravityGeneration(vfield(3, 1), stepMetadata(seconds))).toEqual({ kind: 'ignored' });
    // A named model with only a system-prompt count is still a generation.
    expect(decodeAntigravityGeneration(generationBlob({ label: 'L', systemPrompt: 7 }), stepMetadata(seconds)))
      .toMatchObject({ kind: 'generation', tokens: 7 });
  });

  it('rejects truncated, overlong and wrong-typed protobuf instead of reading partial counts', () => {
    const valid = generationBlob({ model: 'm', input: 300, output: 2 });
    expect(decodeAntigravityGeneration(valid.subarray(0, valid.length - 3), stepMetadata(seconds))).toEqual({ kind: 'malformed' });
    // Unterminated varint.
    expect(decodeAntigravityGeneration(Buffer.from([0x08, 0xff, 0xff]))).toEqual({ kind: 'malformed' });
    // Eleven-byte varint.
    expect(decodeAntigravityGeneration(Buffer.from([0x08, ...Array(10).fill(0xff), 0x01]))).toEqual({ kind: 'malformed' });
    // Length prefix past the end.
    expect(decodeAntigravityGeneration(Buffer.from([0x0a, 0x10, 0x01]))).toEqual({ kind: 'malformed' });
    // Group wire type.
    expect(decodeAntigravityGeneration(Buffer.from([0x0b]))).toEqual({ kind: 'malformed' });
    // Field 1 as a varint instead of the wrapper message.
    expect(decodeAntigravityGeneration(vfield(1, 5))).toEqual({ kind: 'malformed' });
    // Usage count beyond the safe integer range.
    const huge = bfield(1, bfield(4, Buffer.from([0x10, ...Array(9).fill(0xff), 0x01])));
    expect(decodeAntigravityGeneration(huge, stepMetadata(seconds))).toEqual({ kind: 'malformed' });
    // Non-UTF-8 model id.
    expect(decodeAntigravityGeneration(bfield(1, Buffer.concat([bfield(4, vfield(2, 1)), bfield(19, Buffer.from([0xff]))])), stepMetadata(seconds)))
      .toEqual({ kind: 'malformed' });
  });

  it('skips fixed-width fields and returns no prompt content', () => {
    const blob = Buffer.concat([Buffer.from([0x11, 1, 2, 3, 4, 5, 6, 7, 8, 0x1d, 1, 2, 3, 4]), generationBlob({ model: 'm', input: 2 })]);
    const result = decodeAntigravityGeneration(blob, stepMetadata(seconds));
    expect(result).toEqual({ kind: 'generation', modelId: 'm', at: seconds * 1000, tokens: 2 });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });
});

describe('Antigravity oversized blob streaming decoder', () => {
  const usage = Buffer.concat([vfield(1, 1_000), vfield(2, 3_700), vfield(3, 900), vfield(5, 259_000), vfield(6, 24), vfield(9, 600), vfield(10, 300)]);
  const tokens = 1_000 + 3_700 + 900 + 259_000;
  const content = Buffer.alloc(2 * 1024 * 1024, 0x41);
  // Real oversized blobs put small outer fields first and the wrapper (field 1) last.
  const blob = (...inner: Buffer[]) => Buffer.concat([bfield(2, 'xx'), bfield(3, Buffer.alloc(5_000, 0x42)), bfield(1, Buffer.concat(inner))]);
  const stream = (whole: Buffer, chunk: number, total = whole.length) => {
    const decoder = new AntigravityStreamDecoder(total);
    for (let offset = 0; offset < whole.length; offset += chunk) decoder.push(whole.subarray(offset, offset + chunk));
    return decoder.finish(stepMetadata(seconds));
  };

  it('matches the whole-blob decoder whatever the chunking, with usage before or after the large content', () => {
    const early = blob(bfield(4, usage), bfield(2, content), bfield(19, 'gemini-4-hydrogen'));
    // Real Antigravity layout: hundreds of history messages first, usage about 100 KiB before the end.
    const late = blob(bfield(1, Buffer.alloc(90_000, 0x43)), ...Array.from({ length: 300 }, () => bfield(2, Buffer.alloc(7_000, 0x44))),
      bfield(4, usage), bfield(19, 'gemini-4-neon'), bfield(21, 'Gemini 4 Neon'), bfield(30, Buffer.alloc(120_000, 0x45)));
    for (const whole of [early, late]) {
      const expected = decodeAntigravityGeneration(whole, stepMetadata(seconds));
      expect(expected).toMatchObject({ kind: 'generation', tokens });
      for (const chunk of [1, 7, 4_096, 1 << 20]) {
        if (chunk === 1 && whole.length > 100_000) continue;
        expect(stream(whole, chunk)).toEqual(expected);
      }
    }
    expect(stream(late, 65_536)).toEqual({ kind: 'generation', modelId: 'gemini-4-neon', at: seconds * 1000, tokens });
  });

  it('splits varints and tags across chunk boundaries', () => {
    const whole = blob(bfield(2, Buffer.alloc(300, 0x41)), bfield(4, Buffer.concat([vfield(2, 300_000_000), vfield(3, 2)])), bfield(19, 'm'));
    for (let chunk = 1; chunk <= 9; chunk += 1) expect(stream(whole, chunk)).toMatchObject({ kind: 'generation', tokens: 300_000_002 });
  });

  it('rejects a stream that ends early, runs long, or declares lengths beyond its container', () => {
    const whole = blob(bfield(4, usage), bfield(2, content));
    expect(stream(whole.subarray(0, whole.length - 1), 65_536, whole.length)).toEqual({ kind: 'malformed' });
    expect(stream(Buffer.concat([whole, Buffer.from([0x08])]), 65_536, whole.length)).toEqual({ kind: 'malformed' });
    // Declared total larger than the stream.
    expect(stream(whole, 65_536, whole.length + 10)).toEqual({ kind: 'malformed' });
    // An inner field whose length runs past the wrapper.
    const inner = Buffer.concat([bfield(4, usage), Buffer.from([0x12, 0xff, 0xff, 0x7f])]);
    const overflow = Buffer.concat([Buffer.from([0x0a, inner.length]), inner, Buffer.alloc(2_000_000)]);
    expect(stream(overflow, 65_536)).toEqual({ kind: 'malformed' });
    // A varint cut by the end of the stream.
    expect(stream(Buffer.from([0x0a, 0x85]), 1)).toEqual({ kind: 'malformed' });
  });

  it('keeps bookkeeping and no-usage rows ignored and never needs more than the small fields', () => {
    expect(stream(blob(bfield(4, vfield(1, 9_000)), bfield(2, content)), 65_536)).toEqual({ kind: 'ignored' });
    expect(stream(blob(bfield(2, content)), 65_536)).toEqual({ kind: 'ignored' });
    const result = stream(blob(bfield(2, Buffer.from('PRIVATE PROMPT TEXT')), bfield(4, usage), bfield(19, 'm')), 3);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });
});
