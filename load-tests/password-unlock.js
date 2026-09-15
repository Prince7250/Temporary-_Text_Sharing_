import http from 'k6/http';
import { check, sleep } from 'k6';
import { API_URL, TEST_PASSWORD } from './config.js';
import { createTestPaste } from './helpers.js';

export const options = {
  scenarios: {
    unlock_pastes: {
      executor: 'ramping-arrival-rate',
      startRate: 50,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 1000,
      stages: [
        { duration: '30s', target: 100 },
        { duration: '30s', target: 200 },
        { duration: '1m', target: 500 },
        { duration: '1m', target: 1000 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<1000', 'p(99)<3000'], // PBKDF2 is slow, thresholds are higher
  },
};

export function setup() {
  console.log('Setting up password test data...');
  const ids = [];
  for (let i = 0; i < 20; i++) {
    const id = createTestPaste(`Password test paste ${i}`, '1h', null, true);
    if (id) ids.push(id);
  }
  console.log(`Created ${ids.length} password-protected pastes.`);
  return { ids };
}

export default function (data) {
  if (!data.ids || data.ids.length === 0) return;
  
  const id = data.ids[Math.floor(Math.random() * data.ids.length)];
  const isCorrect = Math.random() < 0.8; // 80% correct passwords
  const password = isCorrect ? TEST_PASSWORD : 'wrongpassword';
  
  const res = http.post(`${API_URL}/${id}/unlock`, JSON.stringify({ password }), {
    headers: { 'Content-Type': 'application/json' },
  });
  
  if (isCorrect) {
    check(res, { 'unlock success 200': (r) => r.status === 200 });
  } else {
    check(res, { 'unlock fail 401': (r) => r.status === 401 });
  }
}
