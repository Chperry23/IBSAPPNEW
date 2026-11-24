const assert = require('assert');
const { pdfRequestIsLocal, PDF_BROWSER_ARGS } = require('./chrome');

assert.strictEqual(pdfRequestIsLocal('data:image/png;base64,abc'), true);
assert.strictEqual(pdfRequestIsLocal('about:blank'), true);
assert.strictEqual(pdfRequestIsLocal('https://cdn.jsdelivr.net/npm/chart.js'), false);
assert.strictEqual(pdfRequestIsLocal('http://172.16.10.124:3090/tablet-updates'), false);
assert.ok(PDF_BROWSER_ARGS.some((arg) => arg.startsWith('--host-resolver-rules=')));

console.log('pdf offline tests passed');
