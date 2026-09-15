import http from 'k6/http';
import { check, sleep } from 'k6';
import { BASE_URL, API_URL, TEST_PASSWORD } from './config.js';
import { createTestPaste } from './helpers.js';

export const options = {
  vus: 1,
  iterations: 1,
};

export default function () {
  console.log(`Starting smoke test against ${BASE_URL}`);

  // 1. Homepage
  const resHome = http.get(`${BASE_URL}/`);
  check(resHome, { 'homepage is 200': (r) => r.status === 200 });

  // 2. Create normal paste
  const normalId = createTestPaste('Normal paste');
  check(normalId, { 'normal paste created': (id) => id !== null });

  if (normalId) {
    // 3. Read normal paste
    const resRead = http.get(`${API_URL}/${normalId}`);
    check(resRead, { 'normal paste read 200': (r) => r.status === 200 });
  }

  // 4. Password protected paste
  const protectedId = createTestPaste('Protected paste', '10m', null, true);
  if (protectedId) {
    const resProtected = http.get(`${API_URL}/${protectedId}`);
    check(resProtected, { 'protected paste read 401': (r) => r.status === 401 });

    const resUnlock = http.post(`${API_URL}/${protectedId}/unlock`, JSON.stringify({ password: TEST_PASSWORD }), {
      headers: { 'Content-Type': 'application/json' }
    });
    check(resUnlock, { 'protected paste unlock 200': (r) => r.status === 200 });
  }

  // 5. View limited paste
  const limitedId = createTestPaste('View limited paste', '10m', 1);
  if (limitedId) {
    const resRead1 = http.get(`${API_URL}/${limitedId}`);
    check(resRead1, { 'view limited paste first read 200': (r) => r.status === 200 });

    const resRead2 = http.get(`${API_URL}/${limitedId}`);
    check(resRead2, { 'view limited paste second read 410': (r) => r.status === 410 });
  }

  sleep(1);
}
