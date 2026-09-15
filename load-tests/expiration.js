import http from 'k6/http';
import { check, sleep } from 'k6';
import { API_URL } from './config.js';
import { createTestPaste } from './helpers.js';

export const options = {
  vus: 10,
  duration: '10s',
};

export function setup() {
  console.log('Setting up expiration test data...');
  // Note: the shortest expiration is 10m via the API whitelist.
  // To test expiration live, we'd need to mock the system clock or inject an expired paste.
  // We can just verify normal behavior on unexpired, and if we had a staging DB backdoor we'd inject an expired one.
  const id = createTestPaste('Valid paste', '10m');
  return { id };
}

export default function (data) {
  const res = http.get(`${API_URL}/${data.id}`);
  check(res, {
    'unexpired paste returns 200': (r) => r.status === 200,
  });
  sleep(1);
}
