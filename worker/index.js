/**
 * Single-worker deployment for infinite-canvas (v1 monorepo layout).
 *
 * Responsibilities:
 *  - serve the built SPA from apps/web/dist, with SPA fallback for client routes
 *  - CORS forwarding proxy, same contract as @basketikun/canvas-proxy:
 *      GET  https://<worker>/https://api.openai.com/v1/models
 *      GET  https://<worker>/proxy/https://api.openai.com/v1/models
 *  - sync proxy for WebDAV / plugin sync (v1.0.0 encodes the target in the path):
 *      ANY  https://<worker>/_sync/<encodeURIComponent(target)>
 *      The sync transport requires the x-canvas-sync-proxy: 1 marker on proxied
 *      responses, otherwise it treats the hop as an untrusted rewrite.
 *  - reachability probe: GET /__proxy_ping -> { app, proxy, version }
 *
 * PROXY_ALLOWED_HOSTS ("a.com,b.com") restricts upstream hosts for callers that
 * are NOT coming from this site. Browser requests from the app itself may target
 * any host, so users can add arbitrary relay stations without extra config.
 * When the variable is unset, external callers are denied (no open relay).
 */

const PROXY_VERSION = "0.1.0";
const PROXY_IDENTITY = "@basketikun/canvas-proxy";
const SYNC_MARKER = "x-canvas-sync-proxy";

const HOP_BY_HOP = new Set([
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "accept-encoding",
]);

const CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, PROPFIND, MKCOL, COPY, MOVE",
    "access-control-expose-headers": `*, ${SYNC_MARKER}`,
    "access-control-max-age": "86400",
};

function filterHeaders(headers) {
    const out = new Headers();
    for (const [name, value] of headers.entries()) {
        if (!HOP_BY_HOP.has(name.toLowerCase())) out.set(name, value);
    }
    return out;
}

function json(body, status = 200, extra = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...CORS, ...extra },
    });
}

function allowedHostsOf(env) {
    return (env.PROXY_ALLOWED_HOSTS || "")
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean);
}

/**
 * Requests originating from the app itself are trusted, so the zero-config
 * same-origin proxy works for any relay station the user types in.
 */
function isSameSite(request, currentUrl) {
    const currentHost = currentUrl.hostname.toLowerCase();
    const trusted = (host) =>
        host === currentHost || host === "localhost" || host === "127.0.0.1" || host.endsWith(".air1.cn");

    const origin = request.headers.get("origin");
    if (origin) {
        try {
            if (trusted(new URL(origin).hostname.toLowerCase())) return true;
        } catch {}
    }
    const referer = request.headers.get("referer");
    if (referer) {
        try {
            if (trusted(new URL(referer).hostname.toLowerCase())) return true;
        } catch {}
    }
    const fetchSite = request.headers.get("sec-fetch-site");
    return fetchSite === "same-origin" || fetchSite === "same-site";
}

function authorize(target, env, request, currentUrl) {
    let host;
    try {
        host = new URL(target).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (isSameSite(request, currentUrl)) return true;
    const allowed = allowedHostsOf(env);
    return allowed.length > 0 && allowed.includes(host);
}

function extractTarget(url) {
    let rest = url.pathname.replace(/^\/+/, "");
    if (rest.startsWith("proxy/")) rest = rest.slice("proxy/".length);
    const target = `${rest}${url.search}`;
    return /^https?:\/\//i.test(target) ? target : null;
}

function isSyncPath(pathname) {
    return pathname.startsWith("/_sync/");
}

/** Target of /_sync/<encodeURIComponent(target)>; query strings travel inside the encoding. */
function syncTarget(url) {
    const raw = url.pathname.slice("/_sync/".length);
    try {
        const target = decodeURIComponent(raw);
        return /^https?:\/\//i.test(target) ? target : null;
    } catch {
        return null;
    }
}

async function forward(request, target, options = {}) {
    const upstream = await fetch(target, {
        method: request.method,
        headers: filterHeaders(request.headers),
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        redirect: options.redirect || "follow",
    });
    const headers = filterHeaders(upstream.headers);
    for (const [key, value] of Object.entries(CORS)) headers.set(key, value);
    if (options.sync) headers.set(SYNC_MARKER, "1");
    return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
    });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const sync = isSyncPath(url.pathname);

        // Preflight, including the sync route so the marker header stays visible.
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: sync ? { ...CORS, [SYNC_MARKER]: "1" } : CORS });
        }

        if (url.pathname === "/__proxy_ping") {
            return json({ app: "infinite-canvas", proxy: PROXY_IDENTITY, version: PROXY_VERSION });
        }

        if (sync) {
            const target = syncTarget(url);
            if (!target) return json({ error: { message: `Invalid sync target: ${url.pathname}` } }, 400);
            if (!authorize(target, env, request, url)) return json({ error: { message: `Blocked sync target: ${target}` } }, 403);
            // Redirects are surfaced to the client instead of being followed, so the
            // sync transport can warn about credentials leaking to another address.
            return forward(request, target, { sync: true, redirect: "manual" });
        }

        if (/^\/(proxy\/)?https?:\/\//i.test(url.pathname)) {
            const target = extractTarget(url);
            if (!target) return json({ error: { message: `Invalid proxy target: ${url.pathname}` } }, 400);
            if (!authorize(target, env, request, url)) return json({ error: { message: `Blocked proxy target: ${target}` } }, 403);
            return forward(request, target);
        }

        const asset = await env.ASSETS.fetch(request);
        if (asset.status !== 404) return asset;

        // Client-side routes only; a missing asset should stay a 404.
        const wantsHtml = (request.headers.get("accept") || "").includes("text/html");
        if (!wantsHtml) return asset;
        return env.ASSETS.fetch(new URL("/index.html", url.origin));
    },
};
