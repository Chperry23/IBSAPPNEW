const sdsr = require('../backend/services/dell-sdsr');
const { loadDellEnv } = require('../backend/utils/dell-env');

(async () => {
  const env = loadDellEnv(true);
  const token = await sdsr.getDispatchToken(true);
  const since = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const url = `${sdsr.restBase(env)}/inquiry_ex`;
  const body = {
    offset: '0',
    page_size: '25',
    created_from_date: since,
    scope: 'All',
    additional_fields: [
      'CreateTimestamp',
      'Customer.FullName',
      'Description',
      'Group.Description',
      'ScheduledEmployeeFullName',
      'StatusDescription',
      'Unit.Serial',
      'UpdateTimeLocal',
    ],
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      TDUser: sdsr.tdUser(env),
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  console.log('status', res.status);
  console.log(text.slice(0, 2500));
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  const rows = Array.isArray(json) ? json : json?.data || json?.results || json?.items || [];
  if (Array.isArray(rows)) {
    const hit = rows.filter((r) => /3Y4C144/i.test(JSON.stringify(r)));
    console.log('rows', rows.length, 'tagHits', hit.length);
    if (hit[0]) console.log('hit', JSON.stringify(hit[0], null, 2).slice(0, 800));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
