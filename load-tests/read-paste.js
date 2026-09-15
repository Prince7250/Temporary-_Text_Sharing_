import http from 'k6/http';
import { check, sleep } from 'k6';
import { API_URL } from './config.js';
import { createTestPaste } from './helpers.js';

export const options = {
  scenarios: {
    read_pastes: {
      executor: 'ramping-arrival-rate',
      startRate: 100,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 5000,
      stages: [
        { duration: '30s', target: 1000 },
        { duration: '1m', target: 2500 },
        { duration: '1m', target: 5000 },
        { duration: '1m', target: 10000 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500', 'p(99)<2000'],
  },
};

export function setup() {
  console.log('Setting up read test data...');
  const ids = [];
  for (let i = 0; i < 50; i++) {
    const id = createTestPaste(`Read test paste ${i}`);
    if (id) ids.push(id);
  }
  console.log(`Created ${ids.length} pastes for testing.`);
  return { ids };
}

export default function (data) {
  if (!data.ids || data.ids.length === 0) {
    return;
  }
  
  const id = data.ids[Math.floor(Math.random() * data.ids.length)];
  const res = http.get(`${API_URL}/${id}`);
  
  check(res, {
    'status is 200': (r) => r.status === 200,
  });
}
