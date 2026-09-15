import http from 'k6/http';
import { check, sleep } from 'k6';
import { API_URL } from './config.js';

export const options = {
  scenarios: {
    breakpoint_writes: {
      executor: 'ramping-arrival-rate',
      startRate: 50,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 5000,
      stages: [
        { duration: '2m', target: 50 },
        { duration: '2m', target: 100 },
        { duration: '2m', target: 200 },
        { duration: '2m', target: 300 },
        { duration: '2m', target: 400 },
        { duration: '2m', target: 500 },
        { duration: '2m', target: 1000 },
      ],
    },
  },
};

// Breakpoint tests are intended to push until failure.
// You should monitor Cloudflare dashboard (D1 metrics and Worker metrics) while running this.

export default function () {
  const payload = JSON.stringify({
    content: `Breakpoint test ${Date.now()}`,
    expiration: '10m',
  });

  const res = http.post(API_URL, payload, { headers: { 'Content-Type': 'application/json' } });
  
  check(res, {
    'status is 201': (r) => r.status === 201,
    'status is 429': (r) => r.status === 429,
    'status is 500': (r) => r.status === 500,
  });
}
