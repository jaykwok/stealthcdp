import assert from 'node:assert/strict';
import fsPromises, { mkdtemp, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readBoundedRegularFile } from '../../src/fs-utils.ts';
import { removeTree } from '../../src/utils.ts';

interface MockHandleSpec {
  isFile?: boolean;
  statSize: number;
  data?: Buffer;
  maxChunkBytes?: number;
  onAfterOpen?: () => void;
  onAfterStat?: () => void;
  onReadCall?: (callIndex: number, offset: number, length: number) => void;
  readErrorAtCall?: number;
}

function makeMockHandle(spec: MockHandleSpec) {
  const payload = spec.data ?? Buffer.alloc(0);
  let closed = false;
  let readCalls = 0;
  let totalBytesRead = 0;
  const seenBuffers = new Set<Buffer>();
  const handle = {
    async stat() {
      spec.onAfterStat?.();
      return {
        isFile: () => spec.isFile ?? true,
        size: spec.statSize,
      };
    },
    async read(buffer: Buffer, offset: number, length: number, position: number | null) {
      seenBuffers.add(buffer);
      const idx = readCalls++;
      const pos = position ?? totalBytesRead;
      spec.onReadCall?.(idx, offset, length);
      if (spec.readErrorAtCall === idx) {
        throw Object.assign(new Error('EIO: simulated read failure'), { code: 'EIO' });
      }
      if (pos >= payload.length) return { bytesRead: 0, buffer };
      const limit =
        spec.maxChunkBytes !== undefined ? Math.min(length, spec.maxChunkBytes) : length;
      const count = Math.min(limit, payload.length - pos);
      payload.copy(buffer, offset, pos, pos + count);
      totalBytesRead += count;
      return { bytesRead: count, buffer };
    },
    async close() {
      closed = true;
    },
  };
  return {
    handle: handle as unknown as Awaited<ReturnType<typeof fsPromises.open>>,
    get closed() {
      return closed;
    },
    get readCalls() {
      return readCalls;
    },
    get totalBytesRead() {
      return totalBytesRead;
    },
    get bufferLengths() {
      return [...seenBuffers].map((b) => b.length);
    },
  };
}

test('readBoundedRegularFile handles empty, single-byte, exact-limit, >limit, and multi-byte 64 KiB boundary files with zero extra copies', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-fs-bounded-'));
  t.after(() => removeTree(dir));

  const emptyPath = join(dir, 'empty.bin');
  const onePath = join(dir, 'one.bin');
  const exactPath = join(dir, 'exact.bin');
  const overPath = join(dir, 'over.bin');
  const boundaryPath = join(dir, 'utf8-boundary.txt');

  // 4-byte emoji 😀 (F0 9F 98 80) placed at byte offset 65534..65537 across the 64 KiB chunk boundary.
  const utf8BoundaryText = `${'a'.repeat(65_534)}😀${'z'.repeat(100)}`;
  const utf8BoundaryBytes = Buffer.from(utf8BoundaryText, 'utf8');
  assert.equal(utf8BoundaryBytes.length, 65_534 + 4 + 100);

  await Promise.all([
    writeFile(emptyPath, Buffer.alloc(0)),
    writeFile(onePath, Buffer.from('x', 'utf8')),
    writeFile(exactPath, Buffer.alloc(131_072, 0x62)),
    writeFile(overPath, Buffer.alloc(131_073, 0x63)),
    writeFile(boundaryPath, utf8BoundaryBytes),
  ]);

  const makeOpts = (maxBytes: number) => ({
    maxBytes,
    onNotRegular: () => new TypeError('not regular'),
    onExceed: (bytes: number) => new RangeError(`exceeded:${bytes}`),
  });

  // 1. Empty file (including maxBytes: 0).
  assert.equal((await readBoundedRegularFile(emptyPath, makeOpts(0))).length, 0);
  assert.equal((await readBoundedRegularFile(emptyPath, makeOpts(1024))).length, 0);

  // 2. Single-byte file and exact-limit file: single allocation of size + 1, zero expansion.
  const allocSizes: number[] = [];
  const origAllocUnsafe = Buffer.allocUnsafe;
  const allocSpy = t.mock.method(Buffer, 'allocUnsafe', (size: number) => {
    allocSizes.push(size);
    return origAllocUnsafe(size);
  });
  try {
    const one = await readBoundedRegularFile(onePath, makeOpts(1024));
    assert.equal(one.toString('utf8'), 'x');
    assert.deepEqual(allocSizes, [2]);

    allocSizes.length = 0;
    const exact = await readBoundedRegularFile(exactPath, makeOpts(131_072));
    assert.equal(exact.length, 131_072);
    assert.deepEqual(allocSizes, [131_073]);
  } finally {
    allocSpy.mock.restore();
  }

  // 3. File 1 byte over limit rejected immediately at stat().
  await assert.rejects(readBoundedRegularFile(overPath, makeOpts(131_072)), /exceeded:131073/);

  // 4. Multi-byte UTF-8 character straddling 64 KiB boundary decodes intact.
  const boundaryBuf = await readBoundedRegularFile(boundaryPath, makeOpts(200_000));
  assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(boundaryBuf), utf8BoundaryText);
});

test('readBoundedRegularFile handles concurrent growth (at most one resize, maxBytes+1 cap), shrinking, repeated short reads, and abnormal stat.size', async (t) => {
  const makeOpts = (maxBytes: number) => ({
    maxBytes,
    onNotRegular: () => new TypeError('not regular'),
    onExceed: (bytes: number) => new RangeError(`exceeded:${bytes}`),
  });

  // 1. Concurrent growth within limit: stat=5, actual=150_000, max=200_000 -> expands ONCE to maxBytes+1.
  {
    const grownData = Buffer.alloc(150_000, 0x41);
    const mock = makeMockHandle({ statSize: 5, data: grownData });
    const openSpy = t.mock.method(fsPromises, 'open', async () => mock.handle);
    syncBuiltinESMExports();
    try {
      const out = await readBoundedRegularFile('mock://grow-ok', makeOpts(200_000));
      assert.equal(out.length, 150_000);
      assert.equal(Buffer.compare(out, grownData), 0);
      assert.deepEqual(
        mock.bufferLengths,
        [6, 200_001],
        'must allocate initial size+1 and resize at most once',
      );
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
  }

  // 2. Concurrent growth exceeding limit: stat=5, actual=500_000, max=100_000 -> stops strictly at 100_001 bytes read.
  {
    const hugeData = Buffer.alloc(500_000, 0x42);
    const mock = makeMockHandle({ statSize: 5, data: hugeData });
    const openSpy = t.mock.method(fsPromises, 'open', async () => mock.handle);
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        readBoundedRegularFile('mock://grow-over', makeOpts(100_000)),
        /exceeded:100001/,
      );
      assert.equal(mock.totalBytesRead, 100_001, 'must never read more than maxBytes + 1 bytes');
      assert.deepEqual(mock.bufferLengths, [6, 100_001]);
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
  }

  // 3. File shrinks after stat: stat=1000, actual=42 -> returns exact 42 bytes, 0 resizes.
  {
    const shrunk = Buffer.from('0123456789'.repeat(4) + 'ab', 'utf8');
    const mock = makeMockHandle({ statSize: 1000, data: shrunk });
    const openSpy = t.mock.method(fsPromises, 'open', async () => mock.handle);
    syncBuiltinESMExports();
    try {
      const out = await readBoundedRegularFile('mock://shrunk', makeOpts(4096));
      assert.equal(out.length, 42);
      assert.equal(Buffer.compare(out, shrunk), 0);
      assert.deepEqual(mock.bufferLengths, [1001]);
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
  }

  // 4. Repeated short reads across >64 KiB boundary (13 bytes per read) with zero resizes.
  {
    const data = Buffer.alloc(70_000, 0x5a);
    const mock = makeMockHandle({ statSize: 70_000, data, maxChunkBytes: 13 });
    const openSpy = t.mock.method(fsPromises, 'open', async () => mock.handle);
    syncBuiltinESMExports();
    try {
      const out = await readBoundedRegularFile('mock://short-reads', makeOpts(100_000));
      assert.equal(out.length, 70_000);
      assert.equal(Buffer.compare(out, data), 0);
      assert.ok(mock.readCalls > 5000);
      assert.deepEqual(mock.bufferLengths, [70_001]);
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
  }

  // 5. Abnormal negative / NaN stat.size falls back safely to capacity 1 and succeeds.
  for (const weirdSize of [-5, Number.NaN]) {
    const data = Buffer.from('hello world', 'utf8');
    const mock = makeMockHandle({ statSize: weirdSize, data });
    const openSpy = t.mock.method(fsPromises, 'open', async () => mock.handle);
    syncBuiltinESMExports();
    try {
      const out = await readBoundedRegularFile('mock://weird-size', makeOpts(1024));
      assert.equal(out.toString('utf8'), 'hello world');
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
  }
});

test('readBoundedRegularFile checks AbortSignal before open, after open/stat, and between chunks, always closing handles', async (t) => {
  const baseOpts = {
    maxBytes: 200_000,
    onNotRegular: () => new TypeError('not regular'),
    onExceed: (bytes: number) => new RangeError(`exceeded:${bytes}`),
  };

  // 1. Pre-aborted signal never calls open().
  {
    const ac = new AbortController();
    ac.abort(new Error('already-cancelled'));
    let opened = false;
    const openSpy = t.mock.method(fsPromises, 'open', async () => {
      opened = true;
      throw new Error('must not open');
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        readBoundedRegularFile('mock://pre-abort', { ...baseOpts, signal: ac.signal }),
        /already-cancelled/,
      );
      assert.equal(opened, false);
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
  }

  // 2. Abort during open() still closes handle in finally.
  {
    const ac = new AbortController();
    const mock = makeMockHandle({ statSize: 100, data: Buffer.alloc(100) });
    const openSpy = t.mock.method(fsPromises, 'open', async () => {
      ac.abort(new Error('abort-during-open'));
      return mock.handle;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        readBoundedRegularFile('mock://open-abort', {
          ...baseOpts,
          signal: ac.signal,
          onAbort: (s) => new Error(`custom:${(s.reason as Error).message}`),
        }),
        /custom:abort-during-open/,
      );
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
    assert.equal(mock.readCalls, 0);
  }

  // 3. Abort during stat() still closes handle without starting reads.
  {
    const ac = new AbortController();
    const mock = makeMockHandle({
      statSize: 100,
      data: Buffer.alloc(100),
      onAfterStat: () => ac.abort(new Error('abort-during-stat')),
    });
    const openSpy = t.mock.method(fsPromises, 'open', async () => mock.handle);
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        readBoundedRegularFile('mock://stat-abort', { ...baseOpts, signal: ac.signal }),
        /abort-during-stat/,
      );
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
    assert.equal(mock.readCalls, 0);
  }

  // 4. Abort between 64 KiB chunks stops immediately with zero further reads and closes handle.
  {
    const ac = new AbortController();
    const mock = makeMockHandle({
      statSize: 190_000,
      data: Buffer.alloc(190_000, 0x61),
      onReadCall: (idx) => {
        if (idx === 0) ac.abort(new Error('abort-mid-read'));
      },
    });
    const openSpy = t.mock.method(fsPromises, 'open', async () => mock.handle);
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        readBoundedRegularFile('mock://mid-abort', { ...baseOpts, signal: ac.signal }),
        /abort-mid-read/,
      );
      assert.equal(mock.readCalls, 1, 'must stop immediately after the chunk that observed abort');
    } finally {
      openSpy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mock.closed, true);
  }

  // 5. Non-regular file and read I/O error both close handle cleanly.
  {
    const nonReg = makeMockHandle({ isFile: false, statSize: 10 });
    const openSpy1 = t.mock.method(fsPromises, 'open', async () => nonReg.handle);
    syncBuiltinESMExports();
    try {
      await assert.rejects(readBoundedRegularFile('mock://dir', baseOpts), /not regular/);
    } finally {
      openSpy1.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(nonReg.closed, true);

    const readErr = makeMockHandle({ statSize: 100, data: Buffer.alloc(100), readErrorAtCall: 0 });
    const openSpy2 = t.mock.method(fsPromises, 'open', async () => readErr.handle);
    syncBuiltinESMExports();
    try {
      await assert.rejects(readBoundedRegularFile('mock://eio', baseOpts), /EIO/);
    } finally {
      openSpy2.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readErr.closed, true);
  }
});
