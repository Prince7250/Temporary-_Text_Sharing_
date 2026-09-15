import http from 'k6/http';
import { check } from 'k6';
import { API_URL, TEST_PASSWORD } from './config.js';

export function createTestPaste(content = 'Load test paste', expiration = '10m', viewLimit = null, password = null) {
  const payload = JSON.stringify({
    content: `${content} - ${Date.now()}`,
    expiration,
    viewLimit,
    password: password === true ? TEST_PASSWORD : password,
  });

  const res = http.post(API_URL, payload, {
    headers: { 'Content-Type': 'application/json' },
  });

  check(res, { 'create successful': (r) => r.status === 201 });
  
  if (res.status === 201) {
    return JSON.parse(res.body).id;
  }
  return null;
}
