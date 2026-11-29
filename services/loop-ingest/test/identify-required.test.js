import test from 'node:test'
import assert from 'node:assert/strict'
import { createFoodRoutes } from '../src/food.js'
import { createJournalRoutes } from '../src/journal.js'

test('the route factories that act for a person refuse to be built without identify (they would otherwise fail on the first request)', () => {
  const store = /** @type {any} */ ({})
  assert.throws(() => createFoodRoutes(/** @type {any} */ ({ store, off: {} })), /identify/)
  assert.throws(() => createJournalRoutes(/** @type {any} */ ({ store })), /identify/)
  assert.throws(() => createFoodRoutes(/** @type {any} */ ({ store, off: {}, identify: 'yes' })), /identify/)
  assert.throws(() => createJournalRoutes(/** @type {any} */ ({ store, identify: null })), /identify/)
  const identify = async () => ({ userId: 1 })
  assert.equal(typeof createFoodRoutes({ store, off: /** @type {any} */ ({}), identify }).handle, 'function')
  assert.equal(typeof createJournalRoutes({ store, identify }).handle, 'function')
})
