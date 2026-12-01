/**
 * Strava's authorization-code steps, shared by scripts/strava-auth.js (the owner's env setup), scripts/user.js strava
 * (another user's own API app) and the admin routes (admin-routes.js): the URL a person opens to authorize, reading the
 * code out of what they paste back, and the one exchange of that code for a refresh token. No state, no storage.
 */
export const REDIRECT_URI = 'http://localhost/exchange_token'
export const SCOPE = 'read,activity:read_all,activity:write,profile:read_all'

/** @param {string} clientId @returns {string} */
export function authorizeUrl (clientId) {
  const url = new URL('https://www.strava.com/oauth/authorize')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', REDIRECT_URI)
  url.searchParams.set('approval_prompt', 'force')
  url.searchParams.set('scope', SCOPE)
  return url.toString()
}

/**
 * Accept either the bare code or the whole redirected URL — pasting the full
 * address bar is the obvious thing to do, so handle it.
 * @param {string} input
 * @returns {string | null}
 */
export function extractCode (input) {
  const trimmed = input.trim()
  if (!trimmed) return null

  if (/^https?:\/\//i.test(trimmed)) {
    const fromUrl = new URL(trimmed).searchParams.get('code')
    return fromUrl?.trim() || null
  }

  // A pasted query fragment, with or without a leading '?'.
  if (trimmed.includes('code=')) {
    return new URLSearchParams(trimmed.replace(/^\?/, '')).get('code')?.trim() || null
  }

  return trimmed
}

/**
 * The code-for-token exchange (the one place that talks to Strava's token endpoint with an authorization code; scripts/user.js
 * strava <username> uses it too). Never throws on an answer: `{ ok: false, status, text }` for a refusal (the response text is
 * the caller's to show or not), `{ ok: false, status, noRefreshToken: true }` for an answer without a refresh token, else
 * `{ ok: true, refreshToken, scope, athlete }`. A network failure rejects.
 * @param {{ clientId: string, clientSecret: string, code: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ ok: true, refreshToken: string, scope: string | undefined, athlete: { firstname?: string, lastname?: string } | undefined }
 *   | { ok: false, status: number, text?: string, noRefreshToken?: boolean }>}
 */
export async function exchangeCode ({ clientId, clientSecret, code, fetchImpl = fetch }) {
  const res = await fetchImpl('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code'
    })
  })
  if (!res.ok) return { ok: false, status: res.status, text: await res.text() }
  const body = /** @type {{ scope?: string, refresh_token?: unknown, athlete?: { firstname?: string, lastname?: string } }} */ (await res.json())
  if (typeof body.refresh_token !== 'string' || !body.refresh_token) return { ok: false, status: res.status, noRefreshToken: true }
  return { ok: true, refreshToken: body.refresh_token, scope: body.scope, athlete: body.athlete }
}
