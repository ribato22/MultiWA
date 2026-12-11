// The dashboard's Content-Security-Policy (src/middleware.ts). The page tests run it over http only, and fail on any
// violation; this holds the parts they cannot see.
import { test, expect } from '@playwright/test';
import { contentSecurityPolicy } from '@/middleware';

const directive = (policy: string, name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `));

test('runs scripts by nonce only, and evaluates code under `next dev` alone', () => {
  expect(directive(contentSecurityPolicy('abc', false), 'script-src')).toBe("script-src 'self' 'nonce-abc' 'strict-dynamic'");
  expect(directive(contentSecurityPolicy('abc', true), 'script-src')).toBe("script-src 'self' 'nonce-abc' 'strict-dynamic' 'unsafe-eval'");
});

test("connects to the API's origin, over wss: when it is https", () => {
  const before = process.env.NEXT_PUBLIC_API_URL;
  try {
    process.env.NEXT_PUBLIC_API_URL = 'https://api.example.com/';
    expect(directive(contentSecurityPolicy('n', false), 'connect-src')).toBe("connect-src 'self' https://api.example.com wss://api.example.com");
    process.env.NEXT_PUBLIC_API_URL = 'http://localhost:3333';
    expect(directive(contentSecurityPolicy('n', false), 'connect-src')).toBe("connect-src 'self' http://localhost:3333 ws://localhost:3333");
  } finally {
    if (before === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = before;
  }
});
