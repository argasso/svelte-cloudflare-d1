import { sequence } from '@sveltejs/kit/hooks';
import { createD1Database, createLibSQLDatabase, type DbClient } from '$lib/server/db';
import { authenticate, accessLoginUrl } from '$lib/server/auth';
import { env } from '$env/dynamic/private';
import type { Handle, HandleServerError } from '@sveltejs/kit';

/** How long an edge-cached storefront page stays fresh. Storefront data only
 *  changes on import/webhook (infrequent), so a short TTL bounds staleness while
 *  collapsing repeat (crawler) traffic. There's no key-level purge — entries
 *  just expire — so keep this modest. */
const EDGE_CACHE_TTL = 600; // seconds

/** Paths that are never edge-cached (auth'd, dynamic, or self-caching). */
function isCacheablePath(pathname: string): boolean {
	return !(
		pathname.startsWith('/admin') ||
		pathname.startsWith('/webhooks') ||
		pathname.startsWith('/_app/remote') ||
		pathname.startsWith('/media')
	);
}

/**
 * Edge cache for anonymous storefront reads (Cloudflare Cache API).
 *
 * The storefront is identical for every logged-out visitor, and the site's
 * traffic right now is almost entirely crawlers re-requesting the same URLs —
 * each of which would otherwise re-run the SSR loaders against D1. We serve and
 * store GET responses in the colo cache so repeat hits never touch the database.
 *
 * Scoped to requests with NO `cart` cookie: a shopper with a cart has a
 * personalised header (cart badge), so they always bypass the cache. The worker
 * runs on every request and we only ever read/write the cache for cookieless
 * ones, so a shopper can never be served a cached anonymous page. The response
 * handed back to the client is `no-store` — the cached copy lives ONLY inside
 * our explicit `caches.default`, never in a browser or shared/edge cache that
 * might key on URL alone. Runs first, so a hit short-circuits before the DB and
 * auth hooks. No-ops under `vite dev` (no Cache API / platform).
 *
 * NOTE: `wrangler pages dev` can't fully reproduce this — its local cache serves
 * `caches.default` puts by URL in front of the worker (ignoring our cookie gate
 * and Vary), so a cookied request there appears to get the cached page. On the
 * real edge the worker runs for every request, so the gate always applies.
 * Verify in production via the `x-argasso-cache: hit|miss` response header.
 */
const handleEdgeCache: Handle = async ({ event, resolve }) => {
	const { request, url, platform } = event;
	// `caches.default` is a Cloudflare extension not in the standard CacheStorage type.
	const cache = (globalThis.caches as unknown as { default?: Cache } | undefined)?.default;

	const cacheable =
		request.method === 'GET' &&
		!!platform &&
		!!cache &&
		isCacheablePath(url.pathname) &&
		!request.headers.get('cookie')?.includes('cart=');

	if (!cacheable || !cache) return resolve(event);
	// Key on the method+URL only (cookieless requests have no other variance).
	const cacheKey = new Request(url.toString(), { method: 'GET' });

	const hit = await cache.match(cacheKey);
	if (hit) {
		const served = new Response(hit.body, hit);
		// Don't let this escape into any downstream cache keyed on URL alone.
		served.headers.set('cache-control', 'private, no-store');
		served.headers.set('x-argasso-cache', 'hit');
		return served;
	}

	const response = await resolve(event);

	// Only cache clean, non-personalised 200s.
	if (response.status === 200 && !response.headers.has('set-cookie')) {
		// Copy written to caches.default: `public` + max-age makes it cacheable there
		// and sets the TTL. It's only ever retrieved via our cookie-gated match above.
		const toStore = new Response(response.clone().body, response);
		toStore.headers.set('cache-control', `public, max-age=${EDGE_CACHE_TTL}`);
		const put = cache.put(cacheKey, toStore);
		if (platform.context?.waitUntil) platform.context.waitUntil(put);
		else await put;

		// Copy returned now: no-store, so no browser or shared/edge cache holds a
		// storefront page it could later hand to a shopper.
		const served = new Response(response.body, response);
		served.headers.set('cache-control', 'private, no-store');
		served.headers.set('x-argasso-cache', 'miss');
		return served;
	}

	return response;
};

/**
 * Database initialization hook
 * Chooses between D1 (Cloudflare) and LibSQL (local) based on environment
 */
const handleDatabase: Handle = async ({ event, resolve }) => {
	// Cloudflare environment (production/preview)
	if (event.platform?.env.DB) {
		event.locals.db = createD1Database(event.platform.env.DB) as unknown as DbClient;
	}
	// Local development
	else if (env.DATABASE_URL) {
		event.locals.db = (await createLibSQLDatabase(env.DATABASE_URL)) as unknown as DbClient;
	} else {
		// No database available — fail with a clear message instead of a cryptic
		// "Cannot read properties of undefined" when a load touches locals.db.
		console.error('No database configured: missing D1 binding `DB` and DATABASE_URL.');
		return new Response(
			'Database not available — the D1 binding `DB` is not configured for this deployment.',
			{ status: 503 }
		);
	}

	return resolve(event);
};

/**
 * Authentication for /admin via Cloudflare Access (fail-closed).
 *
 * `vite dev` bypasses (handled in authenticate). Otherwise a valid Access JWT
 * is required — anything else is 403. Admin command/query remote functions
 * (served from /_app/remote, outside /admin) guard themselves via requireAdmin.
 * The /webhooks route is outside /admin and is authenticated by its HMAC.
 */
const handleAuth: Handle = async ({ event, resolve }) => {
	if (event.url.pathname.startsWith('/admin')) {
		const user = await authenticate(event);
		if (!user) {
			// No valid Access session: send the browser into the Access login flow
			// (so an expired session redirects to login instead of erroring). Fall
			// back to 403 only when no team domain is configured.
			const login = accessLoginUrl(event);
			if (login) return new Response(null, { status: 302, headers: { location: login } });
			return new Response('Forbidden', { status: 403 });
		}
		event.locals.user = user;
	}

	return resolve(event);
};

export const handle = sequence(handleEdgeCache, handleDatabase, handleAuth);

/** Log uncaught server errors with request context (visible in Cloudflare logs). */
export const handleError: HandleServerError = ({ error, event }) => {
	console.error('Unhandled error on', event.url.pathname, error);
	return { message: 'Internal Error' };
};
