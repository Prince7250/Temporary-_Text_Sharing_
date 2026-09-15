import http from 'k6/http';
import { check, sleep } from 'k6';
import { BASE_URL, API_URL, TEST_PASSWORD } from './config.js';
import { createTestPaste } from './helpers.js';

export const options = {
  scenarios: {
    mixed_traffic: {
      executor: 'ramping-vus',
      startVUs: 100,
      stages: [
        { duration: '1m', target: 1000 },
        { duration: '2m', target: 5000 },
        { duration: '3m', target: 10000 },
        { duration: '3m', target: 25000 },
        // { duration: '3m', target: 50000 }, // uncomment for huge cloud execution
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.02'],
    http_req_duration: ['p(95)<1000', 'p(99)<3000'],
  },
};

export function setup() {
  console.log('Setting up mixed workload test data...');
  const normalIds = [];
  const protectedIds = [];
  
  for (let i = 0; i < 30; i++) {
    const id = createTestPaste(`Mixed workload normal ${i}`);
    if (id) normalIds.push(id);
  }
  
  for (let i = 0; i < 10; i++) {
    const id = createTestPaste(`Mixed workload protected ${i}`, '10m', null, true);
    if (id) protectedIds.push(id);
  }
  
  return { normalIds, protectedIds };
}

export default function (data) {
  if (!data.normalIds || data.normalIds.length === 0) return;
  
  const roll = Math.random();
  
  if (roll < 0.70) {
    // 70% Read existing paste
    const id = data.normalIds[Math.floor(Math.random() * data.normalIds.length)];
    const res = http.get(`${API_URL}/${id}`);
    check(res, { 'read 200': (r) => r.status === 200 });
  } else if (roll < 0.90) {
    // 20% Homepage
    const res = http.get(`${BASE_URL}/`);
    check(res, { 'homepage 200': (r) => r.status === 200 });
  } else if (roll < 0.98) {
    // 8% Create paste
    const payload = JSON.stringify({
      content: `Mixed test create ${Date.now()}`,
      expiration: '1h',
    });
    const res = http.post(API_URL, payload, { headers: { 'Content-Type': 'application/json' } });
    check(res, { 'create 201': (r) => r.status === 201 });
  } else {
    // 2% Password unlock
    const id = data.protectedIds[Math.floor(Math.random() * data.protectedIds.length)];
    const res = http.post(`${API_URL}/${id}/unlock`, JSON.stringify({ password: TEST_PASSWORD }), {
      headers: { 'Content-Type': 'application/json' },
    });
    check(res, { 'unlock 200': (r) => r.status === 200 });
  }
  
  sleep(Math.random() * 2 + 1); // think time 1-3 seconds
}
