interface Env {
  ASSETS: Fetcher;
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    const response = await env.ASSETS.fetch(new Request(url, request));
    if ((url.pathname !== "/" && url.pathname !== "/index" && url.pathname !== "/index.html") || !response.ok) return response;

    const headers = new Headers(response.headers);
    headers.set("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    headers.set("referrer-policy", "no-referrer");
    headers.set("x-content-type-options", "nosniff");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
};
