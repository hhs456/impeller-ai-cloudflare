interface Env {
  ASSETS: Fetcher;
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/") url.pathname = "/about";

    const response = await env.ASSETS.fetch(new Request(url, request));
    if ((url.pathname !== "/about" && url.pathname !== "/about.html") || !response.ok) return response;

    const headers = new Headers(response.headers);
    headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    headers.set("referrer-policy", "no-referrer");
    headers.set("x-content-type-options", "nosniff");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
};
