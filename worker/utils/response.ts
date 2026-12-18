const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=(), interest-cohort=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': "default-src 'none'; script-src 'self' https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://www.google-analytics.com https://analytics.google.com; connect-src 'self' wss: https://www.google-analytics.com https://analytics.google.com; media-src 'self' blob:; font-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};

export function addSecurityHeaders(response: Response, robotsTag: string = 'noindex, nofollow, noarchive'): Response {
  const newResponse = new Response(response.body, response);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    newResponse.headers.set(key, value);
  }
  newResponse.headers.set('X-Robots-Tag', robotsTag);
  return newResponse;
}

export function jsonResponse(data: unknown, status = 200, cacheControl = 'no-store'): Response {
  const response = new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': cacheControl,
    },
  });
  return addSecurityHeaders(response);
}

export function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}
