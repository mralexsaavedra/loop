import test from 'node:test'
import assert from 'node:assert/strict'
import { createWindowLimiter, createTokenBucket } from '../src/limits.js'

function clock (t = 0) {
  const c = () => c.t
  c.t = t
  return c
}

test('window limiter: limit per key per window, keys independent, a new window resets', () => {
  const now = clock(1000)
  const l = createWindowLimiter({ limit: 2, windowMs: 60_000, now })
  assert.equal(l.take('a'), true)
  assert.equal(l.take('a'), true)
  assert.equal(l.take('a'), false, 'third in the window')
  assert.equal(l.take('b'), true, 'another key has its own window')
  now.t += 59_999
  assert.equal(l.take('a'), false, 'still the same window')
  now.t += 1
  assert.equal(l.take('a'), true, 'window elapsed')
})

test('window limiter: the key map stays bounded (expired first, then the oldest key)', () => {
  const now = clock(0)
  const l = createWindowLimiter({ limit: 1, windowMs: 1000, now, maxKeys: 2 })
  assert.equal(l.take('a'), true)
  assert.equal(l.take('b'), true)
  assert.equal(l.take('c'), true, 'map full: oldest key evicted, c admitted')
  assert.equal(l.take('b'), false, 'b survived the eviction and is still limited')
  assert.equal(l.take('a'), true, 'a was evicted, so it starts a fresh window')
  now.t = 5000
  assert.equal(l.take('d'), true, 'expired windows are pruned first')
  assert.equal(l.take('d'), false)
})

test('token bucket: starts full, refills continuously up to capacity', () => {
  const now = clock(0)
  const b = createTokenBucket({ capacity: 3, perMs: 60_000, now })
  assert.deepEqual([b.take(), b.take(), b.take(), b.take()], [true, true, true, false])
  now.t += 19_999
  assert.equal(b.take(), false, 'just under one token refilled')
  now.t += 1
  assert.equal(b.take(), true, 'one token after perMs / capacity')
  now.t += 10 * 60_000
  assert.deepEqual([b.take(), b.take(), b.take(), b.take()], [true, true, true, false], 'never above capacity')
})

test('createWindowLimiter refuses a maxKeys below 1 at construction (it would spin forever on the first request)', () => {
  for (const maxKeys of [0, -1, 0.5, NaN]) {
    assert.throws(() => createWindowLimiter({ limit: 1, windowMs: 1000, maxKeys }), RangeError, String(maxKeys))
  }
  assert.doesNotThrow(() => createWindowLimiter({ limit: 1, windowMs: 1000, maxKeys: 1 }))
})

test('window limiter reserve/refund: a refund gives back exactly its own take, once, and only while its window is the live one', () => {
  const now = clock(0)
  const l = createWindowLimiter({ limit: 2, windowMs: 1000, now })
  const a = l.reserve('k')
  assert.ok(a)
  assert.equal(l.take('k'), true, 'someone else took the second slot')
  assert.equal(l.take('k'), false)
  a.refund()
  assert.equal(l.take('k'), true, 'the refund freed ONE slot')
  assert.equal(l.take('k'), false, 'and only one')
  a.refund()
  a.refund()
  assert.equal(l.take('k'), false, 'a second refund of the same take gives nothing back')
  assert.equal(l.reserve('k'), null, 'a reserve over the limit is refused (null)')
})

test('window limiter refund after a rollover never erases what somebody else recorded in the new window', () => {
  const now = clock(0)
  const l = createWindowLimiter({ limit: 2, windowMs: 1000, now })
  const old = l.reserve('k') // window 1
  assert.ok(old)
  now.t = 1000 // window 2 starts with another client's failure
  assert.equal(l.take('k'), true)
  old.refund() // the login that began in window 1 succeeds now
  assert.equal(l.take('k'), true, 'the second slot of window 2 is still there')
  assert.equal(l.take('k'), false, 'the other client\'s take was NOT given back: window 2 holds both')
})

test('window limiter refund after the key was evicted is a no-op, and a refund never goes below zero', () => {
  const now = clock(0)
  const l = createWindowLimiter({ limit: 1, windowMs: 1000, now, maxKeys: 1 })
  const a = l.reserve('a')
  assert.ok(a)
  assert.equal(l.take('b'), true, 'a is evicted (one key only)')
  a.refund()
  assert.equal(l.take('b'), false, 'b is untouched by a\'s refund')
  const c = createWindowLimiter({ limit: 1, windowMs: 1000, now })
  const h = /** @type {NonNullable<ReturnType<typeof c.reserve>>} */ (c.reserve('x'))
  h.refund()
  h.refund()
  assert.equal(c.take('x'), true)
  assert.equal(c.take('x'), false, 'the count never went negative')
})
