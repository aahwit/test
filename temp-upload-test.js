const fs = require('fs');
const http = require('http');
const path = require('path');

const filePath = path.join(process.cwd(), 'sample-job.txt');
fs.writeFileSync(filePath, 'Job title: Senior Product Manager. Responsibilities include leading cross-functional delivery, managing stakeholder expectations, and driving product strategy. Scope includes regional operations and multiple teams.');

const boundary = '----demo' + Date.now();
const bodyBuffer = Buffer.concat([
  Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="document"; filename="sample-job.txt"\r\nContent-Type: text/plain\r\n\r\n'),
  fs.readFileSync(filePath),
  Buffer.from('\r\n--' + boundary + '--\r\n')
]);

const req = http.request({
  host: 'localhost',
  port: 3001,
  path: '/',
  method: 'POST',
  headers: {
    'Content-Type': 'multipart/form-data; boundary=' + boundary,
    'Content-Length': bodyBuffer.length,
  }
}, (res) => {
  let data = '';
  res.on('data', (chunk) => { data += chunk; });
  res.on('end', () => {
    console.log(data.includes('Download PDF') ? 'PDF button present' : 'PDF button missing');
    console.log(data.includes('Analysis complete') ? 'Analysis present' : 'Analysis missing');
  });
});

req.write(bodyBuffer);
req.end();
