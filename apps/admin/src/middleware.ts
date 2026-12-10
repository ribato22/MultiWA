// The dashboard's Content-Security-Policy. A script runs only if Next.js marked it with this response's nonce, so
// markup smuggled into a page (an incoming message, a contact's name, an uploaded file under /api) cannot run code
// beside the tokens the dashboard keeps. A nonce needs every page rendered per request: see the root layout.
import { NextResponse, type NextRequest } from 'next/server';

/** Where the browser reaches the API itself: the realtime connection, when the dashboard is opened on localhost. */
function apiOrigins(): string {
  try {
    const api = new URL(process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3333');
    return `${api.origin} ${api.protocol === 'https:' ? 'wss' : 'ws'}://${api.host}`;
  } catch {
    return '';
  }
}

export function contentSecurityPolicy(nonce: string, dev = process.env.NODE_ENV === 'development'): string {
  return [
    "default-src 'self'",
    // 'strict-dynamic': the nonced scripts may load more, and 'self' alone cannot, so a file served under /api is no
    // script. `next dev` evaluates its modules, hence 'unsafe-eval' there only.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    // Avatars and media come from WhatsApp, the API or object storage; recordings and previews play from blob: URLs.
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    `connect-src 'self' ${apiOrigins()}`.trim(),
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

export function middleware(request: NextRequest) {
  const policy = contentSecurityPolicy(btoa(crypto.randomUUID()));
  // Next.js reads the nonce from the request's policy and puts it on the scripts it renders.
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: not the API behind /api, the build's static files, or a prefetch.
      source: '/((?!api/|_next/static|_next/image|favicon\\.ico|favicon\\.png|logo\\.png).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
