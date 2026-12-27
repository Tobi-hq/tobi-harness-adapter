import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FifoRwLock,
  inferLockMode,
  normalizeLockKey,
} from '../../src/ptc/fifo-rwlock.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('FifoRwLock', () => {
  it('runs contiguous read-only calls up to 4-way concurrent', async () => {
    const lock = new FifoRwLock({ maxConcurrentReads: 4 });
    let inFlight = 0;
    let peak = 0;

    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        lock.run('read', `/ws/file-${idx}.ts`, async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await delay(25);
          inFlight -= 1;
        }),
      ),
    );

    assert.equal(peak, 4);
    assert.equal(lock.getStats().maxObservedConcurrentReads, 4);
    assert.equal(lock.getStats().activeReaders, 0);
    assert.equal(lock.getStats().queuedWaiters, 0);
  });

  it('enforces strict FIFO barrier so reads cannot bypass a queued write', async () => {
    const lock = new FifoRwLock({ maxConcurrentReads: 4 });
    const events: string[] = [];

    let releaseR1!: () => void;
    let releaseR2!: () => void;
    let releaseW1!: () => void;

    const r1 = lock.run('read', '/ws/a.ts', async () => {
      events.push('r1:start');
      await new Promise<void>((res) => {
        releaseR1 = res;
      });
      events.push('r1:end');
    });

    const r2 = lock.run('read', '/ws/b.ts', async () => {
      events.push('r2:start');
      await new Promise<void>((res) => {
        releaseR2 = res;
      });
      events.push('r2:end');
    });

    await delay(5);
    assert.deepEqual(events, ['r1:start', 'r2:start']);

    // Queue write W1 behind R1, R2; then queue reads R3, R4 behind W1.
    const w1 = lock.run('write', '/ws/a.ts', async () => {
      events.push('w1:start');
      await new Promise<void>((res) => {
        releaseW1 = res;
      });
      events.push('w1:end');
    });

    const r3 = lock.run('read', '/ws/c.ts', async () => {
      events.push('r3:start');
      await delay(10);
      events.push('r3:end');
    });

    const r4 = lock.run('read', '/ws/d.ts', async () => {
      events.push('r4:start');
      await delay(10);
      events.push('r4:end');
    });

    await delay(5);
    // Neither W1 nor R3/R4 may start while R1/R2 hold read lock.
    assert.deepEqual(events, ['r1:start', 'r2:start']);

    // Releasing only R1 must NOT allow R3/R4 to sneak past queued W1.
    releaseR1();
    await delay(10);
    assert.deepEqual(events, ['r1:start', 'r2:start', 'r1:end']);

    // Releasing R2 drains reads and grants W1 exclusively.
    releaseR2();
    await delay(10);
    assert.deepEqual(events, ['r1:start', 'r2:start', 'r1:end', 'r2:end', 'w1:start']);

    // Releasing W1 releases R3 and R4 concurrently.
    releaseW1();
    await Promise.all([r1, r2, w1, r3, r4]);

    const w1EndIdx = events.indexOf('w1:end');
    assert.ok(events.indexOf('r3:start') > w1EndIdx);
    assert.ok(events.indexOf('r4:start') > w1EndIdx);
    assert.equal(lock.getStats().activeReaders, 0);
    assert.equal(lock.getStats().activeExclusive, false);
  });

  it('serializes exclusive (shell/approval) barriers across reads and writes', async () => {
    const lock = new FifoRwLock();
    const trace: string[] = [];

    const p1 = lock.run('read', '/ws/x.ts', async () => {
      trace.push('r1:in');
      await delay(15);
      trace.push('r1:out');
    });
    const p2 = lock.run('exclusive', '__workspace__', async () => {
      trace.push('sh:in');
      await delay(15);
      trace.push('sh:out');
    });
    const p3 = lock.run('write', '/ws/y.ts', async () => {
      trace.push('w1:in');
      await delay(10);
      trace.push('w1:out');
    });

    await Promise.all([p1, p2, p3]);
    assert.deepEqual(trace, ['r1:in', 'r1:out', 'sh:in', 'sh:out', 'w1:in', 'w1:out']);
  });

  it('releases cleanly on throw, reject, abort, and double-release without deadlock', async () => {
    const lock = new FifoRwLock();

    await assert.rejects(
      lock.run('write', '/ws/err.ts', async () => {
        throw new Error('boom');
      }),
      /boom/,
    );

    // Double release safety.
    const release = await lock.acquire('read', '/ws/ok.ts');
    release();
    release();
    assert.equal(lock.getStats().activeReaders, 0);

    // Aborting a queued waiter must not deadlock subsequent waiters.
    const hold = await lock.acquire('exclusive', '__workspace__');
    const ac = new AbortController();
    const abortedWait = lock.acquire('write', '/ws/abort.ts', { signal: ac.signal });
    const nextRead = lock.run('read', '/ws/after.ts', async () => 'ok');

    ac.abort(new Error('timeout'));
    await assert.rejects(abortedWait, /timeout/);

    hold();
    assert.equal(await nextRead, 'ok');
    assert.equal(lock.getStats().queuedWaiters, 0);
  });

  it('normalizes paths and infers lock modes fail-closed', () => {
    assert.equal(normalizeLockKey('src//ptc/./a.ts/', '/repo'), '/repo/src/ptc/a.ts');
    assert.deepEqual(inferLockMode('read_file', { path: 'a.ts' }, undefined, '/repo'), {
      mode: 'read',
      key: '/repo/a.ts',
    });
    assert.deepEqual(inferLockMode('apply_patch', { file: 'b.ts' }, undefined, '/repo'), {
      mode: 'write',
      key: '/repo/b.ts',
    });
    assert.deepEqual(inferLockMode('shell', { cmd: 'ls' }), {
      mode: 'exclusive',
      key: '__workspace__',
    });
    assert.deepEqual(inferLockMode('custom_read', {}, { readOnly: true }), {
      mode: 'read',
      key: '__workspace__',
    });
    assert.deepEqual(
      inferLockMode('custom_read', {}, { readOnly: true, requiresApproval: true }),
      { mode: 'exclusive', key: '__workspace__' },
    );
    // Unknown tool fails closed to exclusive.
    assert.deepEqual(inferLockMode('mystery_tool', {}), {
      mode: 'exclusive',
      key: '__workspace__',
    });
    // R2-H4: Blanket collab.*/repo.*/tobifs.*/verify.* prefixes must NOT default to read.
    assert.deepEqual(inferLockMode('collab.deleteMatter', {}), {
      mode: 'exclusive',
      key: '__workspace__',
    });
    assert.deepEqual(inferLockMode('repo.writeFile', { path: 'x.ts' }), {
      mode: 'exclusive',
      key: '__workspace__',
    });
    assert.deepEqual(inferLockMode('tobifs.merge', {}), {
      mode: 'exclusive',
      key: '__workspace__',
    });
    assert.deepEqual(inferLockMode('verify.deleteBundle', {}), {
      mode: 'exclusive',
      key: '__workspace__',
    });
    // Canonical read-only Org PTC capabilities still infer as read.
    assert.deepEqual(inferLockMode('collab.read_map', {}), {
      mode: 'read',
      key: '__workspace__',
    });
    assert.deepEqual(inferLockMode('repo.readFile', { path: 'a.ts' }, undefined, '/repo'), {
      mode: 'read',
      key: '/repo/a.ts',
    });
  });
});
