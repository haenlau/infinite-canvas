import { normalizeLocalProxyUrl, useConfigStore } from "@workbench/stores/use-config-store";
import type { NetworkAdapter } from "./runtime";

/**
 * Vite dev server and preview only serve the SPA and never forward anything,
 * so requests must not be pointed back at them.
 */
function isLocalDevOrigin(origin: string) {
    try {
        const { hostname } = new URL(origin);
        return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
    } catch {
        return false;
    }
}

function forward(base: string, url: string, mode?: "sync") {
    if (url.startsWith(`${base}/`)) return url;
    return mode === "sync" ? `${base}/_sync/${encodeURIComponent(url)}` : `${base}/${url}`;
}

export function createBrowserNetwork(): NetworkAdapter {
    return {
        kind: "browser",
        url(url, mode) {
            if (!/^https?:\/\//i.test(url)) return url;
            const { proxyEnabled, proxyUrl } = useConfigStore.getState().config;
            // 1. 用户显式开启的代理优先。
            if (proxyEnabled) {
                const base = normalizeLocalProxyUrl(proxyUrl);
                if (base) return forward(base, url, mode);
            }
            // 2. 默认走当前站点的同源 Worker 代理：部署在 Cloudflare Worker 上时，
            //    添加任意未配置 CORS 的中转站只需填 URL 和 Key，无需手动开代理。
            const origin = typeof window === "undefined" ? "" : window.location?.origin.replace(/\/+$/, "");
            if (origin && !isLocalDevOrigin(origin)) return forward(origin, url, mode);
            return url;
        },
    };
}
