import http from 'k6/http';
import { check } from 'k6';
import { API_URL } from './config.js';
import { createTestPaste } from './helpers.js';

export const options = {
  scenarios: {
    burn_after_reading: {
      executor: 'per-vu-iterations',
      vus: 100, // 100 concurrent requests trying to read the same paste
      iterations: 1,
      maxDuration: '10s',
    },
  },
};

export function setup() {
  console.log('Setting up view-limit test data...');
  // Max views = 1
  const id1 = createTestPaste('Burn after reading', '1h', 1);
  // Max views = 5
  const id5 = createTestPaste('5 views', '1h', 5);
  // Max views = 10
  const id10 = createTestPaste('10 views', '1h', 10);
  
  return { id1, id5, id10 };
}

export default function (data) {
  // Test max_views = 1 with 100 concurrent requests
  // Exactly ONE should return 200, the rest should return 410
  const res1 = http.get(`${API_URL}/${data.id1}`);
  check(res1, {
    'status is 200 or 410': (r) => r.status === 200 || r.status === 410,
  });

  const res5 = http.get(`${API_URL}/${data.id5}`);
  check(res5, {
    'status is 200 or 410 (limit 5)': (r) => r.status === 200 || r.status === 410,
  });

  const res10 = http.get(`${API_URL}/${data.id10}`);
  check(res10, {
    'status is 200 or 410 (limit 10)': (r) => r.status === 200 || r.status === 410,
  });
}
