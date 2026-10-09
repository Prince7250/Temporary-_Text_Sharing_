const http = require('https');
const expDate = new Date();
expDate.setHours(expDate.getHours() + 1);
const req = http.request('https://pastedrop-staging.princeagrawal7250.workers.dev/api/pastes', { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
  res.on('data', d => console.log(d.toString()));
});
req.write(JSON.stringify({ content: "Log test", expiration: "1h" }));
req.end();
