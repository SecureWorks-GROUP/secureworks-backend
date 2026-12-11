// sign-proxy: the client waiver signing page on the company's own address
// (sign.secureworksgroup.app), so a client never sees a GitHub link.
// Pasted into the Cloudflare dashboard (Workers & Pages > sign-proxy > Edit code);
// custom domain sign.secureworksgroup.app. Serves one page only; the page reads
// its ?t= token itself and talks to Supabase directly. Backend side:
// WAIVER_SIGN_PAGE_URL in supabase/functions/ops-api/job_waivers.ts.
const PAGE = 'https://secureworks-group.github.io/secureworks-ux/sign-waiver.html'

export default {
  async fetch(request) {
    const url = new URL(request.url)
    const okMethod = request.method === 'GET' || request.method === 'HEAD'
    if (!okMethod || (url.pathname !== '/' && url.pathname !== '/sign-waiver.html')) {
      return new Response('Not found', { status: 404 })
    }
    const page = await fetch(PAGE)
    if (!page.ok) {
      return new Response('This page is not available right now. Please try again shortly.', { status: 502 })
    }
    const headers = new Headers({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    })
    return new Response(request.method === 'HEAD' ? null : page.body, { status: 200, headers })
  },
}
