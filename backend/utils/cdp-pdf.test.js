const assert = require('assert');
const { printParams, toInches } = require('./cdp-pdf');
const { findChromeSync, withPdfPage, setOfflinePdfContent, closePdfBrowser } = require('./chrome');

assert.strictEqual(toInches('0.5in'), 0.5);
assert.ok(Math.abs(toInches('25.4mm') - 1) < 1e-9);
assert.strictEqual(toInches('96px'), 1);
assert.strictEqual(toInches(48), 0.5);
const letter = printParams({ format: 'Letter', margin: { top: '0.65in' }, displayHeaderFooter: true });
assert.strictEqual(letter.paperWidth, 8.5);
assert.strictEqual(letter.marginTop, 0.65);
assert.strictEqual(letter.displayHeaderFooter, true);
assert.strictEqual(printParams({ format: 'A4' }).paperHeight, 11.69);

async function printsOffline() {
  if (!findChromeSync()) {
    console.log('cdp-pdf: no Chrome/Edge on this machine, print check skipped');
    return;
  }
  const html = `<!DOCTYPE html><html><body>
    <h1>Offline check</h1>
    <img src="https://example.invalid/never-loads.png">
    <script src="https://cdn.example.invalid/lib.js"></script>
  </body></html>`;
  const started = Date.now();
  const pdf = await withPdfPage(async (page) => {
    await setOfflinePdfContent(page, html, 20000);
    return page.pdf({ format: 'Letter', displayHeaderFooter: true, footerTemplate: '<span class="pageNumber"></span>' });
  });
  const ms = Date.now() - started;
  assert.ok(pdf.slice(0, 5).toString() === '%PDF-', 'output is a PDF');
  assert.ok(ms < 20000, `internet references must not stall printing (${ms} ms)`);
  // Second job reuses the running browser.
  const again = await withPdfPage(async (page) => {
    await setOfflinePdfContent(page, '<p>second</p>', 20000);
    return page.pdf({ format: 'A4' });
  });
  assert.ok(again.slice(0, 5).toString() === '%PDF-');
  await closePdfBrowser();
}

printsOffline()
  .then(() => console.log('cdp-pdf tests passed'))
  .catch((err) => {
    console.error(err);
    closePdfBrowser().finally(() => process.exit(1));
  });
