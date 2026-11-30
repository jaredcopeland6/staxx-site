// staxxbooks.com/b/<book id>/<title>/ : the shared book page (O-136), and
// staxxbooks.com/u/<username>/ : the shared profile page (O-182).
//
// Cloudflare runs this only for /b/... and /u/... addresses (wrangler.jsonc,
// run_worker_first); every other page is the static site, unchanged.
// For a book it asks the database for the public summary (share_book(), which
// returns book information only, and Staxx's average only from 5+ readers),
// fills the /b/ template's title, description and link-preview tags, puts the
// data in the page for its script to draw, and caches the result for an hour,
// so most opens never reach the database.
// For a person it asks share_profile() (username, display name, ranked count
// and Top 3, nothing else, never a picture; nothing at all for a suspended,
// hidden, unknown, or not-yet-named account, or one whose page is switched
// off) and does the same with the /u/ template, cached for only 5 minutes so
// a suspension or a switched-off page leaves the web quickly. The page's own
// script reads the ?invite=<code> part to show the code. Only when the page
// is switched off does the code go to the database, which then gives the
// name alone if the code is that reader's; that page is never cached. Profile
// pages ask search engines not to index them (noindex): they are for people
// who were sent the link.
//
// Needs two settings in Cloudflare (Workers > staxx-site > Settings):
//   SUPABASE_URL        the project URL (a plain variable, in wrangler.jsonc)
//   SUPABASE_ANON_KEY   the public anon key, the same one inside the app
//                       (added as a Secret in the dashboard, never in git)

const SITE = 'https://staxxbooks.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_SECONDS = 3600;
// Profiles change (a new Top 3, a new picture) and can be taken down
// (suspension), so Cloudflare keeps them briefly; a "not found" for even less,
// so a username picked a minute ago works a minute later.
const PROFILE_CACHE_SECONDS = 300;
const PROFILE_MISSING_SECONDS = 60;
// Browsers and phones keep their own copy only briefly, so a page change
// reaches someone who already opened the link within a minute. Cloudflare's
// copy (CACHE_SECONDS) is the one that spares the database.
const BROWSER_SECONDS = 60;
/** Same shape the database enforces (validate_username in storee-app). */
const USERNAME = /^[A-Za-z0-9_]{3,20}$/;

/** The same response, with the Cache-Control a browser should see. */
function forBrowser(res) {
  const out = new Response(res.body, res);
  if (out.status === 200) out.headers.set('Cache-Control', `public, max-age=${BROWSER_SECONDS}`);
  return out;
}

// The same headers public/_headers gives the static pages.
const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

// Profile pages are for people with the link, not for search results.
const NOINDEX_HEADER = { 'X-Robots-Tag': 'noindex, nofollow' };
const NOINDEX_META = { element: (e) => e.append('<meta name="robots" content="noindex, nofollow">', { html: true }) };

/** "Fourth Wing" -> "fourth-wing". Keep in step with bookSlug() in storee-app lib/bookLink.js. */
export function bookSlug(title) {
  const s = String(title ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return s || 'book';
}

/** The link-preview line: Staxx's average when there is one, then the vibe words. */
export function previewDescription(book) {
  const parts = [];
  if (book.readers != null && book.average != null) {
    parts.push(`${Number(book.average).toFixed(1)} from ${book.readers} Staxx readers`);
  }
  if (Array.isArray(book.vibe_words) && book.vibe_words.length) parts.push(book.vibe_words.join(' · '));
  return parts.length ? parts.join(' · ') : "See what it's like, and what you'd score it, on Staxx.";
}

/** The name a profile page shows: the display name, or else the username. */
export function profileName(person) {
  const shown = String(person?.display_name ?? '').trim();
  return shown || String(person?.username ?? '');
}

/** The link-preview line for a profile: how many books ranked, and the top one. */
export function profileDescription(person) {
  const n = Math.max(0, Number(person?.ranked) || 0);
  const parts = [n === 1 ? '1 book ranked on Staxx' : `${n.toLocaleString('en-US')} books ranked on Staxx`];
  const top = Array.isArray(person?.top) ? person.top[0] : null;
  if (top?.title) parts.push(`Top pick: ${top.title}`);
  return `${parts.join('. ')}.`;
}

/** The username in a /u/<name>/ address, or null for anything else (including /u/ itself). */
export function profilePath(pathname) {
  const m = String(pathname).match(/^\/u\/([^/]+)\/?$/);
  if (!m) return null;
  let name;
  try {
    name = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  return USERNAME.test(name) ? name : null;
}

/** JSON that is safe inside <script>: no "</script>", no line separators. */
export function scriptJson(value) {
  const LS = String.fromCharCode(0x2028);
  const PS = String.fromCharCode(0x2029);
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .split(LS).join('\\u2028')
    .split(PS).join('\\u2029');
}

function setContent(content) {
  return { element: (e) => e.setAttribute('content', content) };
}

class UpstreamError extends Error {
  constructor(status, fn) {
    super(`${fn} ${status}`);
    this.status = status;
  }
}

async function callRpc(fn, args, env) {
  const key = String(env.SUPABASE_ANON_KEY ?? '').trim();
  if (!key) throw new UpstreamError('no-key', fn);
  const headers = { apikey: key, 'Content-Type': 'application/json' };
  // The older anon key is a JWT and may also go as a Bearer token. Supabase's
  // newer publishable key (sb_publishable_...) must not: the gateway rejects a
  // Bearer that isn't a JWT. apikey alone works for both.
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new UpstreamError(res.status, fn);
  return res.json();
}

/**
 * The template with nothing filled in, uncached. The comment carries only the
 * status (e.g. 401, no-key), never the key, so a failure can be diagnosed from
 * outside.
 */
async function unavailable(templatePath, label, err, url, env, extraHeaders = {}, head = null) {
  const tpl = await env.ASSETS.fetch(new Request(new URL(templatePath, url.origin)));
  const status = String(err?.status ?? 'error').replace(/[^a-z0-9-]/gi, '');
  let rewriter = new HTMLRewriter();
  if (head) rewriter = rewriter.on('head', head);
  const body = rewriter
    .on('body', { element: (e) => e.append(`<!-- ${label} data unavailable: ${status} -->`, { html: true }) })
    .transform(tpl).body;
  return new Response(body, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extraHeaders },
  });
}

async function render(id, url, env) {
  let book;
  try {
    book = await callRpc('share_book', { p_book_id: id }, env);
  } catch (err) {
    console.error('[book page]', err);
    // The database or the key: show the page without a book.
    return unavailable('/b/', 'book', err, url, env);
  }

  if (!book) {
    const notFound = await env.ASSETS.fetch(new Request(new URL('/404/', url.origin)));
    return new Response(notFound.body, {
      status: 404,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...SECURITY_HEADERS },
    });
  }

  const canonical = `${SITE}/b/${book.id}/${bookSlug(book.title)}/`;
  const title = `${book.title}${book.author ? ` by ${book.author}` : ''} · Staxx`;
  const description = previewDescription(book);
  // Open Library's cover for previews: Apple's artwork needs its Books badge
  // beside it (O-81), which a preview picture can't carry.
  const image = book.cover_fallback_url || `${SITE}/og.png`;

  const tpl = await env.ASSETS.fetch(new Request(new URL('/b/', url.origin)));
  const page = new HTMLRewriter()
    .on('title', { element: (e) => e.setInnerContent(title) })
    .on('meta[name="description"]', setContent(description))
    .on('meta[property="og:title"]', setContent(title))
    .on('meta[property="og:description"]', setContent(description))
    .on('meta[property="og:url"]', setContent(canonical))
    .on('meta[property="og:image"]', setContent(image))
    .on('meta[property="og:image:alt"]', setContent(`Cover of ${book.title}`))
    // The size tags describe the site's own picture, not a book cover.
    .on('meta[property="og:image:width"]', { element: (e) => e.remove() })
    .on('meta[property="og:image:height"]', { element: (e) => e.remove() })
    .on('meta[name="twitter:card"]', setContent('summary'))
    .on('link[rel="canonical"]', { element: (e) => e.setAttribute('href', canonical) })
    .on('script#book-data', { element: (e) => e.setInnerContent(scriptJson(book), { html: true }) })
    .transform(tpl);

  return new Response(page.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': `public, max-age=${CACHE_SECONDS}`,
      ...SECURITY_HEADERS,
    },
  });
}

/** An invite code from ?invite=, in the shape the database stores, or null. */
export function inviteParam(url) {
  const raw = String(url.searchParams.get('invite') ?? '').replace(/[\s-]/g, '');
  if (/^(?=.*[2-9])[2-9A-HJKMNP-Z]{6}$/i.test(raw)) return raw.toUpperCase();
  if (/^[a-f0-9]{12}$/i.test(raw)) return raw.toLowerCase();
  return null;
}

async function renderProfile(username, url, env, invite = null) {
  let person;
  try {
    person = await callRpc('share_profile', invite ? { p_username: username, p_invite: invite } : { p_username: username }, env);
  } catch (err) {
    console.error('[profile page]', err);
    return unavailable('/u/', 'profile', err, url, env, NOINDEX_HEADER, NOINDEX_META);
  }

  if (!person) {
    // Unknown, renamed, suspended, or not yet named: all the same "not found".
    const notFound = await env.ASSETS.fetch(new Request(new URL('/404/', url.origin)));
    return new Response(new HTMLRewriter().on('head', NOINDEX_META).transform(notFound).body, {
      status: 404,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': `public, max-age=${PROFILE_MISSING_SECONDS}`,
        ...SECURITY_HEADERS,
        ...NOINDEX_HEADER,
      },
    });
  }

  const name = profileName(person);
  const canonical = `${SITE}/u/${person.username}/`;
  const title = person.name_only
    ? `${name} invited you to Staxx`
    : name === person.username
      ? `@${person.username} on Staxx`
      : `${name} (@${person.username}) on Staxx`;
  const description = person.name_only ? 'Rank the books you read, and see what your friends love.' : profileDescription(person);

  // The link preview keeps the site's own picture: a person's photo shows on
  // the page itself, not copied into every chat the link is sent to.
  const tpl = await env.ASSETS.fetch(new Request(new URL('/u/', url.origin)));
  const page = new HTMLRewriter()
    .on('head', NOINDEX_META)
    .on('title', { element: (e) => e.setInnerContent(title) })
    .on('meta[name="description"]', setContent(description))
    .on('meta[property="og:title"]', setContent(title))
    .on('meta[property="og:description"]', setContent(description))
    .on('meta[property="og:url"]', setContent(canonical))
    .on('link[rel="canonical"]', { element: (e) => e.setAttribute('href', canonical) })
    .on('script#profile-data', { element: (e) => e.setInnerContent(scriptJson(person), { html: true }) })
    .transform(tpl);

  return new Response(page.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // A name-only page was opened with someone's invite code: never shared or kept.
      'Cache-Control': person.name_only ? 'private, no-store' : `public, max-age=${PROFILE_CACHE_SECONDS}`,
      ...SECURITY_HEADERS,
      ...NOINDEX_HEADER,
    },
  });
}

// One cache entry per page and per version of its template: a new deploy
// changes the template's ETag, so pages built from the old one (and pointing
// at its old files) are never served again, and a change shows at once
// rather than after the cache time.
async function templateVersion(path, url, env) {
  const tpl = await env.ASSETS.fetch(new Request(new URL(path, url.origin), { method: 'HEAD' }));
  return (tpl.headers.get('etag') || 'none').replace(/[^a-zA-Z0-9]/g, '').slice(0, 40);
}

async function cached(cacheKey, ctx, make) {
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return forBrowser(hit);
  const res = await make();
  if (res.status === 200 || res.status === 404) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return forBrowser(res);
}

function methodNotAllowed() {
  return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // /u/ itself, and anything that isn't a username, is the static site's.
    if (url.pathname.startsWith('/u/')) {
      const username = profilePath(url.pathname);
      if (!username) return env.ASSETS.fetch(request);
      if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();
      // Usernames are unique ignoring capitals, so /u/Kat and /u/kat share one
      // entry. The query (an invite code) is left out on purpose.
      const version = await templateVersion('/u/', url, env);
      const cacheKey = new Request(`${url.origin}/u/${username.toLowerCase()}/?v=${version}`, { method: 'GET' });
      const res = await cached(cacheKey, ctx, () => renderProfile(username, url, env));
      // Not found as a public page, but the link carries an invite code: the
      // page may be switched off, and the code earns the name alone.
      const invite = res.status === 404 ? inviteParam(url) : null;
      if (!invite) return res;
      const named = await renderProfile(username, url, env, invite);
      return named.status === 200 ? named : res;
    }

    const match = url.pathname.match(/^\/b\/([^/]+)(?:\/[^/]*)?\/?$/);
    // /b/ itself, and anything that isn't a book id, is the static site's.
    if (!match || !UUID.test(match[1])) return env.ASSETS.fetch(request);
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();

    const id = match[1].toLowerCase();
    // One cache entry per book, whatever title the link carries.
    const version = await templateVersion('/b/', url, env);
    const cacheKey = new Request(`${url.origin}/b/${id}/?v=${version}`, { method: 'GET' });
    return cached(cacheKey, ctx, () => render(id, url, env));
  },
};
