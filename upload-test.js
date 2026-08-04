const fs = require('fs');
const http = require('http');
const path = require('path');

const filePath = path.join(process.cwd(), 'sample-job.txt');
fs.writeFileSync(filePath, 'Job title: Senior Product Manager. Responsibilities include leading cross-functional delivery, managing stakeholder expectations, and driving product strategy. Scope includes regional operations and multiple teams.');

const boundary = '----test' + Date.now();
const body = Buffer.concat([
  Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="document"; filename="sample-job.txt"\r\nContent-Type: text/plain\r\n\r\n'),
  fs.readFileSync(filePath),
  Buffer.from('\r\n--' + boundary + '--\r\n')
]);

const req = http.request({
  host: '127.0.0.1',
  port: 3000,
  path: '/',
  method: 'POST',
  headers: {
    'Content-Type': 'multipart/form-data; boundary=' + boundary,
    'Content-Length': body.length
  }
}, (res) => {
  let data = '';
  res.on('data', (chunk) => data += chunk);
  res.on('end', () => {
    console.log(data.includes('Analysis complete') ? 'analysis ok' : 'analysis missing');
    console.log(data.includes('Download PDF') ? 'download ok' : 'download missing');
  });
});

req.on('error', (err) => {
  console.error(err.message);
  process.exit(1);
});
req.write(body);
req.end();
