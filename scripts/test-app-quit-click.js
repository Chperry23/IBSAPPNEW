const { findChrome } = require('../backend/utils/chrome');
const puppeteer = require('puppeteer-core');

(async () => {
  const executablePath = await findChrome();
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-first-run', '--disable-extensions'],
  });
  const page = await browser.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto('http://127.0.0.1:3098/', { waitUntil: 'networkidle0', timeout: 30000 });
  const onLogin = await page.evaluate(() =>
    [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Quit'))
  );
  if (!onLogin) throw new Error('Quit button missing on the login page');

  await page.type('#username', 'admin');
  await page.type('#password', 'cabinet123');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 20000 }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);
  await page.waitForFunction(
    () => [...document.querySelectorAll('button')].some((b) =>
      (b.getAttribute('aria-label') || '') === 'Quit' ||
      (b.getAttribute('title') || '').includes('Stop Cabinet PM') ||
      (b.textContent || '').includes('Quit')
    ),
    { timeout: 10000 }
  );

  await page.evaluate(() => {
    const q = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('Quit') || (b.title || '').includes('Stop Cabinet PM')
    );
    q.click();
  });
  await new Promise((r) => setTimeout(r, 1500));
  let down = false;
  try {
    await fetch('http://127.0.0.1:3098/api/app/lifetime');
  } catch (_) {
    down = true;
  }
  await browser.close();
  if (!down) throw new Error('Quit click left the server running');
  console.log('Quit button stops the app from the signed-in screen');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
