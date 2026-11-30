import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createFoodStore } from '../src/food-db.js'

/** @typedef {import('../src/food-validate.js').ProductInput} ProductInput */
/** One recorded statement (every store call the tests read passes its values). @typedef {{ sql: string, values: readonly unknown[] }} Call */

/** A pool stand-in with only query(): it records each statement and answers `handler`'s rows.
 * @param {(sql: string, values?: readonly unknown[]) => { rows: unknown[], rowCount?: number }} [handler] */
function fakePool (handler = () => ({ rows: [] })) {
  /** @type {Call[]} */
  const calls = []
  const pool = {
    calls,
    /** @param {string} sql @param {readonly unknown[]} [values] */
    query: async (sql, values) => { calls.push({ sql, values: /** @type {readonly unknown[]} */ (values) }); return handler(sql, values) }
  }
  return /** @type {import('../src/food-db.js').FoodPool & { calls: Call[] }} */ (/** @type {unknown} */ (pool))
}

const PRODUCT_ROW = {
  id: '7', name: 'Yogur', brand: null, store: 'mercadona', barcode: '8480000123456', unit: 'g',
  kcal_100: '60.0', protein_100: '10.0', carbs_100: '4.0', fat_100: '0.2', serving_size: '125.0',
  serving_default: true, source: 'label', off_code: null, archived: false,
  created_at: new Date('2030-01-10T10:00:00Z'), updated_at: new Date('2030-01-10T11:00:00Z')
}

test('migration 006_food.sql is registered (as the optional food group) and is idempotent', async () => {
  // the lists live in migrations.js, which (unlike db.js) does not load pg
  const { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS } = (await import('../src/migrations.js'))
  assert.ok(!CORE_MIGRATIONS.includes('006_food.sql') && !CORE_MIGRATIONS.includes('007_settings.sql'), 'core list: food stays out of it')
  assert.ok(CORE_MIGRATIONS.includes('016_tenancy_core.sql'), 'the tenancy core file is core')
  assert.deepEqual(OPTIONAL_MIGRATIONS, {
    food: ['006_food.sql', '014_food_serving_default.sql', '017_food_tenancy.sql'], settings: ['007_settings.sql', '013_settings_locale.sql', '018_settings_tenancy.sql'],
    profile: ['011_profile.sql', '019_profile_tenancy.sql'], journal: ['010_journal.sql', '020_journal_tenancy.sql'],
    documents: ['012_documents.sql', '021_documents_tenancy.sql'], garmin: ['015_garmin.sql', '022_garmin_tenancy.sql']
  }, 'the food tables and the settings are isolated, optional groups; each tenancy file sits in the group of the table it alters')
  const sql = await readFile(fileURLToPath(new URL('../sql/006_food.sql', import.meta.url)), 'utf8')
  for (const table of ['food_product', 'food_recipe', 'food_log']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`))
  }
  assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/)
  assert.doesNotMatch(sql, /CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/)
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS \w+ ON food_product \(barcode\) WHERE barcode IS NOT NULL AND NOT archived/)
  assert.match(sql, /store\s+IN \('mercadona', 'dia', 'eroski', 'other'\)/)
  assert.match(sql, /meal\s+IN \('breakfast', 'lunch', 'preworkout', 'postworkout', 'dinner', 'snack'\)/)
})

test('products map numeric strings to numbers and dates to ISO', async () => {
  const pool = fakePool(() => ({ rows: [PRODUCT_ROW] }))
  const [p] = await createFoodStore(pool).listProducts(1)
  assert.deepEqual(p, {
    id: 7, name: 'Yogur', brand: null, store: 'mercadona', barcode: '8480000123456', unit: 'g',
    per100: { kcal: 60, protein: 10, carbs: 4, fat: 0.2 }, servingSize: 125, servingDefault: true, source: 'label', offCode: null,
    archived: false, createdAt: '2030-01-10T10:00:00.000Z', updatedAt: '2030-01-10T11:00:00.000Z'
  })
  assert.match(pool.calls[0].sql, /WHERE user_id = \$1 AND NOT archived/)
  assert.deepEqual(pool.calls[0].values, [1], 'the user id reaches the SQL')
})

test('insertProduct is parameterized; a unique violation becomes 409 barcode_exists', async () => {
  const pool = fakePool(() => ({ rows: [PRODUCT_ROW] }))
  const store = createFoodStore(pool)
  await store.insertProduct(1, /** @type {ProductInput} */ ({ name: "O'Brien", brand: null, store: 'dia', barcode: null, unit: 'g', per100: { kcal: 1, protein: 0, carbs: 0, fat: 0 }, servingSize: null, source: 'manual', offCode: null }))
  assert.doesNotMatch(pool.calls[0].sql, /O'Brien/)
  assert.ok(pool.calls[0].values.includes("O'Brien"))
  assert.equal(pool.calls[0].values.at(-1), 1, 'the owner is the last value')
  assert.match(pool.calls[0].sql, /serving_default, user_id\)\s+VALUES \(\$1,[^)]*\$14\)/)

  const dup = createFoodStore(fakePool(() => { throw Object.assign(new Error('duplicate key value violates unique constraint "food_product_barcode_uq"'), { code: '23505' }) }))
  await assert.rejects(dup.insertProduct(1, /** @type {ProductInput} */ ({ name: 'x', store: 'dia', unit: 'g', per100: { kcal: 1, protein: 0, carbs: 0, fat: 0 }, source: 'manual' })),
    (/** @type {import('../src/http.js').HttpError} */ e) => e.status === 409 && e.code === 'barcode_exists')
})

test('archive only touches an active row and reports whether it did', async () => {
  const pool = fakePool(() => ({ rowCount: 0, rows: [] }))
  assert.equal(await createFoodStore(pool).archiveProduct(1, 3), false)
  assert.match(pool.calls[0].sql, /UPDATE food_product SET archived = true.*WHERE id = \$1 AND user_id = \$2 AND NOT archived/s)
  assert.deepEqual(pool.calls[0].values, [3, 1])
})

test('recipes keep ingredients as JSON; log rows come back with a YYYY-MM-DD date string', async () => {
  const pool = fakePool((sql) => {
    if (/FROM food_recipe/.test(sql)) return { rows: [{ id: '2', name: 'R', kind: 'batch', servings: null, cooked_weight_g: '1000.0', ingredients: [{ productId: 7, amount: 300 }], archived: false, created_at: new Date(0), updated_at: new Date(0) }] }
    return { rows: [{ id: '9', date: '2030-01-10', meal: 'lunch', ref_type: 'quick', ref_id: null, label: 'X', amount: '1.0', unit: 'serving', kcal: '250.0', protein: null, carbs: '30.5', fat: null, created_at: new Date(0) }] }
  })
  const store = createFoodStore(pool)
  const [r] = await store.listRecipes(1)
  assert.deepEqual([r.id, r.kind, r.servings, r.cookedWeightG, r.ingredients], [2, 'batch', null, 1000, [{ productId: 7, amount: 300 }]])
  const [e] = await store.listLog(1, '2030-01-10')
  assert.deepEqual([e.id, e.date, e.refType, e.refId, e.amount, e.kcal, e.protein, e.carbs], [9, '2030-01-10', 'quick', null, 1, 250, null, 30.5])
  const logSql = /** @type {Call} */ (pool.calls.at(-1)).sql
  assert.match(logSql, /to_char\(date, 'YYYY-MM-DD'\) AS date/)
  assert.match(logSql, /ORDER BY created_at, id/)
  assert.match(logSql, /WHERE user_id = \$2 AND date = \$1::date/)
  assert.deepEqual(/** @type {Call} */ (pool.calls.at(-1)).values, ['2030-01-10', 1])
})

test('insertLog is idempotent on the request id (ON CONFLICT DO NOTHING -> null); getLogByRequest finds the stored row', async () => {
  const pool = fakePool(() => ({ rows: [] }))
  const store = createFoodStore(pool)
  const r = await store.insertLog(1, /** @type {import('../src/food-db.js').LogInsert} */ ({ date: '2030-01-10', meal: 'snack', refType: 'quick', label: 'x', amount: 1, unit: 'serving', kcal: 1, protein: null, carbs: null, fat: null, requestId: 'abc-12345' }))
  assert.equal(r, null)
  assert.match(pool.calls[0].sql, /ON CONFLICT \(user_id, request_id\) WHERE request_id IS NOT NULL DO NOTHING/)
  assert.deepEqual(pool.calls[0].values.slice(-2), ['abc-12345', 1], 'the request id, then the owner')
  await store.getLogByRequest(1, 'abc-12345')
  assert.match(pool.calls[1].sql, /WHERE user_id = \$2 AND request_id = \$1/)
  assert.deepEqual(pool.calls[1].values, ['abc-12345', 1])
  const sql = await readFile(fileURLToPath(new URL('../sql/017_food_tenancy.sql', import.meta.url)), 'utf8')
  assert.match(sql, /CREATE UNIQUE INDEX food_log_user_request_uq ON food_log \(user_id, request_id\) WHERE request_id IS NOT NULL/)
})

test('recipe ingredients: a basic snapshot comes back with its key, name, unit, amount and per-100 macros; a product row is unchanged', async () => {
  const egg = { basic: 'huevo', name: 'Huevo', unit: 'ud', amount: '2', per100: { kcal: 72, protein: '6.3', carbs: 0.4, fat: 5 } }
  const pool = fakePool(() => ({ rows: [{ id: '3', name: 'Tortilla', kind: 'serving', servings: 2, cooked_weight_g: null, ingredients: [{ productId: '7', amount: 300 }, egg], archived: false, created_at: new Date(0), updated_at: new Date(0) }] }))
  const store = createFoodStore(pool)
  const [r] = await store.listRecipes(1)
  assert.deepEqual(r.ingredients, [
    { productId: 7, amount: 300 },
    { basic: 'huevo', name: 'Huevo', unit: 'ud', amount: 2, per100: { kcal: 72, protein: 6.3, carbs: 0.4, fat: 5 } }
  ])
  await store.insertRecipe(1, { name: 'Tortilla', kind: 'serving', servings: 2, cookedWeightG: null, ingredients: r.ingredients })
  assert.deepEqual(JSON.parse(/** @type {string} */ (/** @type {Call} */ (pool.calls.at(-1)).values[4])), r.ingredients, 'stored as given (JSONB, no migration)')
})

test('migration 007_settings.sql: one idempotent settings row, goal + target weight constrained like the API', async () => {
  const sql = await readFile(fileURLToPath(new URL('../sql/007_settings.sql', import.meta.url)), 'utf8')
  assert.match(sql, /CREATE TABLE IF NOT EXISTS app_settings\b/)
  assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/)
  assert.match(sql, /CHECK \(id = 1\)/, 'one row')
  assert.match(sql, /goal IN \('maintain', 'cut', 'bulk'\)/)
  assert.match(sql, /target_weight_kg BETWEEN 35 AND 250/)
})

test('migration 013_settings_locale.sql: a NEW file in the settings group adds the locale column, idempotent, es | en', async () => {
  const sql = await readFile(fileURLToPath(new URL('../sql/013_settings_locale.sql', import.meta.url)), 'utf8')
  assert.match(sql, /ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS locale TEXT/)
  assert.match(sql, /locale IS NULL OR locale IN \('es', 'en'\)/)
  assert.doesNotMatch(sql, /ADD COLUMN (?!IF NOT EXISTS)/)
})

test('migration 014_food_serving_default.sql: a NEW file in the food group adds serving_default, idempotent, off by default', async () => {
  const sql = await readFile(fileURLToPath(new URL('../sql/014_food_serving_default.sql', import.meta.url)), 'utf8')
  assert.match(sql, /ALTER TABLE food_product ADD COLUMN IF NOT EXISTS serving_default BOOLEAN NOT NULL DEFAULT false/)
  assert.doesNotMatch(sql, /ADD COLUMN (?!IF NOT EXISTS)/)
})

test('insertProduct / updateProduct write serving_default as their last product value', async () => {
  const pool = fakePool(() => ({ rows: [PRODUCT_ROW] }))
  const store = createFoodStore(pool)
  const p = /** @type {ProductInput} */ ({ name: 'Yogur', store: 'mercadona', unit: 'g', per100: { kcal: 60, protein: 10, carbs: 4, fat: 0.2 }, servingSize: 125, servingDefault: true, source: 'label' })
  await store.insertProduct(1, p)
  assert.match(pool.calls[0].sql, /off_code, serving_default, user_id\)\s+VALUES \(\$1,[^)]*\$14\)/)
  assert.equal(pool.calls[0].values[12], true)
  await store.updateProduct(1, 7, { ...p, servingDefault: false })
  assert.match(pool.calls[1].sql, /serving_default = \$13,[\s\S]*WHERE id = \$14 AND user_id = \$15 AND NOT archived/)
  assert.deepEqual(pool.calls[1].values.slice(12), [false, 7, 1])
})

test('settings: no row yet = every field null; a row maps NUMERIC to a number', async () => {
  const empty = fakePool(() => ({ rows: [] }))
  assert.deepEqual(await createFoodStore(empty).getSettings(1), { goal: null, targetWeightKg: null, locale: null, updatedAt: null })
  assert.match(empty.calls[0].sql, /FROM app_settings WHERE user_id = \$1/)
  assert.deepEqual(empty.calls[0].values, [1])
  const pool = fakePool(() => ({ rows: [{ goal: 'cut', target_weight_kg: '72.5', locale: 'es', updated_at: new Date('2030-01-10T10:00:00Z') }] }))
  assert.deepEqual(await createFoodStore(pool).getSettings(1), { goal: 'cut', targetWeightKg: 72.5, locale: 'es', updatedAt: '2030-01-10T10:00:00.000Z' })
  assert.match(pool.calls[0].sql, /SELECT goal, target_weight_kg, locale, updated_at FROM app_settings/)
})

test('updateSettings: a parameterized partial upsert, only the keys sent change', async () => {
  const pool = fakePool(() => ({ rows: [{ goal: 'cut', target_weight_kg: null, updated_at: new Date('2030-01-10T10:00:00Z') }] }))
  const store = createFoodStore(pool)
  await store.updateSettings(1, { goal: 'cut' })
  assert.match(pool.calls[0].sql, /INSERT INTO app_settings \(user_id, goal, target_weight_kg, locale\) VALUES \(\$7, \$1, \$2, \$5\)/)
  assert.match(pool.calls[0].sql, /ON CONFLICT \(user_id\) DO UPDATE/)
  assert.match(pool.calls[0].sql, /locale = CASE WHEN \$6 THEN EXCLUDED\.locale ELSE app_settings\.locale END/)
  assert.deepEqual(pool.calls[0].values, ['cut', null, true, false, null, false, 1])
  await store.updateSettings(1, { targetWeightKg: null })
  assert.deepEqual(pool.calls[1].values, [null, null, false, true, null, false, 1], 'clearing the target sends it')
  await store.updateSettings(1, { goal: 'bulk', targetWeightKg: 80 })
  assert.deepEqual(pool.calls[2].values, ['bulk', 80, true, true, null, false, 1])
  await store.updateSettings(1, { locale: 'es' })
  assert.deepEqual(pool.calls[3].values, [null, null, false, false, 'es', true, 1], 'only the locale changes')
  await store.updateSettings(1, { locale: null })
  assert.deepEqual(pool.calls[4].values, [null, null, false, false, null, true, 1], 'clearing the locale sends it')
})

test('listLogRange: entries between two dates, oldest first, dates as text', async () => {
  const pool = fakePool(() => ({ rows: [{ id: '3', date: '2030-01-09', meal: 'lunch', ref_type: 'quick', ref_id: null, label: 'x', amount: '1.0', unit: 'serving', kcal: '500.0', protein: null, carbs: '50.0', fat: '10.0', request_id: null, created_at: new Date('2030-01-09T12:00:00Z') }] }))
  const rows = await createFoodStore(pool).listLogRange(1, '2030-01-01', '2030-01-10')
  assert.match(pool.calls[0].sql, /WHERE user_id = \$4 AND date BETWEEN \$1::date AND \$2::date ORDER BY date, created_at, id LIMIT \$3/)
  assert.deepEqual(pool.calls[0].values, ['2030-01-01', '2030-01-10', 20000, 1], 'a capped read of the user\'s rows')
  assert.equal(rows[0].date, '2030-01-09')
  assert.equal(rows[0].kcal, 500)
  assert.equal(rows[0].protein, null)
})

test('migration 011_profile.sql: one idempotent onboarding row, its data a JSONB document', async () => {
  const sql = await readFile(fileURLToPath(new URL('../sql/011_profile.sql', import.meta.url)), 'utf8')
  assert.match(sql, /CREATE TABLE IF NOT EXISTS app_profile\b/)
  assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/)
  assert.match(sql, /CHECK \(id = 1\)/, 'one row')
  assert.match(sql, /data\s+JSONB\s+NOT NULL/)
})

test('profile: the identity fields are split off to the profile document and composed back (profile-db.js)', async () => {
  const { IDENTITY_KEYS, splitProfile, composeProfile } = await import('../src/profile-db.js')
  assert.deepEqual([...IDENTITY_KEYS], ['name', 'sex', 'birthdate', 'heightCm'])
  const wizard = { weightKg: 60, heightCm: 165, sex: 'female', name: undefined, goals: ['cut'] }
  const { own, identity } = splitProfile(wizard)
  assert.deepEqual(own, { weightKg: 60, goals: ['cut'] })
  assert.deepEqual(Object.keys(identity), ['sex', 'heightCm'], 'IDENTITY_KEYS order, undefined dropped')
  const doc = { devices: [], heightCm: 166, sex: 'female', birthdate: '1990-01-01' }
  assert.deepEqual(composeProfile(own, doc, new Date('2030-01-10T10:00:00Z')),
    { sex: 'female', birthdate: '1990-01-01', heightCm: 166, weightKg: 60, goals: ['cut'], updatedAt: '2030-01-10T10:00:00.000Z' })
  assert.deepEqual(composeProfile(own, null, null), { weightKg: 60, goals: ['cut'], updatedAt: null }, 'no document: no identity')
})

test('the food store delegates the onboarding to profile-db.js (one query joining the profile document)', async () => {
  const empty = fakePool(() => ({ rows: [] }))
  assert.equal(await createFoodStore(empty).getProfile(1), null)
  assert.match(empty.calls[0].sql, /FROM app_profile p LEFT JOIN app_document d ON d\.user_id = p\.user_id AND d\.kind = 'profile'/)
  assert.match(empty.calls[0].sql, /WHERE p\.user_id = \$1/)
  assert.deepEqual(empty.calls[0].values, [1])
})

test('every food store method refuses a missing or invalid user id before any query (no default user)', async () => {
  const pool = fakePool()
  const store = createFoodStore(pool)
  const product = /** @type {ProductInput} */ ({ name: 'x', store: 'dia', unit: 'g', per100: { kcal: 1, protein: 0, carbs: 0, fat: 0 }, source: 'manual' })
  /** @type {[string, (u: any) => unknown][]} */
  const calls = [
    ['getSettings', (u) => store.getSettings(u)], ['updateSettings', (u) => store.updateSettings(u, { goal: 'cut' })],
    ['getProfile', (u) => store.getProfile(u)], ['listLogRange', (u) => store.listLogRange(u, '2030-01-01', '2030-01-02')],
    ['listProducts', (u) => store.listProducts(u)], ['getProducts', (u) => store.getProducts(u, [1])], ['getProduct', (u) => store.getProduct(u, 1)],
    ['insertProduct', (u) => store.insertProduct(u, product)], ['updateProduct', (u) => store.updateProduct(u, 1, product)],
    ['archiveProduct', (u) => store.archiveProduct(u, 1)], ['listRecipes', (u) => store.listRecipes(u)], ['getRecipe', (u) => store.getRecipe(u, 1)],
    ['archiveRecipe', (u) => store.archiveRecipe(u, 1)], ['listLog', (u) => store.listLog(u, '2030-01-01')],
    ['getLogByRequest', (u) => store.getLogByRequest(u, 'abc-12345')], ['deleteLog', (u) => store.deleteLog(u, 1)]
  ]
  for (const [name, call] of calls) {
    for (const bad of [undefined, null, 0, -1, 1.5, '1', NaN]) {
      await assert.rejects(async () => call(bad), TypeError, `${name}(${String(bad)})`)
    }
  }
  assert.deepEqual(pool.calls, [], 'nothing reached the database')
})
