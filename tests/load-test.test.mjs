import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(project, 'load-test.js'), 'utf8')
  .replace(/^import .*;\r?\n/gm, '')
  .replace('export default function ()', 'function iterate()')
  .replace(/^export /gm, '');

function load(env = {}, response = {}) {
  const measurements = {};
  const messages = [];
  let requestCount = 0;
  const waits = [];
  class Metric {
    constructor(name) { this.name = name; measurements[name] = []; }
    add(value) { measurements[this.name].push(value); }
  }
  const context = vm.createContext({
    __ENV: env, __VU: 1, Counter: Metric, Gauge: Metric, Rate: Metric, Trend: Metric,
    http: { get() { requestCount++; return { status: 200, body: '<title>עוגן פליי</title>', timings: { duration: 120, waiting: 100 }, ...response }; } },
    check(result, checks) { return Object.values(checks).every((check) => check(result)); },
    sleep(seconds) { waits.push(seconds); },
    exec: { test: { abort(reason) { throw new Error(reason); } }, instance: { currentTestRunDuration: 1000, vusActive: 1 }, scenario: { progress: 0.05 } },
    console: { log(message) { messages.push(message); }, warn(message) { messages.push(message); } },
  });
  new vm.Script(source + '\nglobalThis.api = { options, setup, iterate, handleSummary };').runInContext(context);
  return { api: context.api, measurements, messages, waits, requests: () => requestCount };
}

test('ברירת מחדל: 5 משתמשים, דקה אחת, בלי חלוקה לרצים מקבילים', () => {
  const { api } = load();
  const scenario = api.options.scenarios.site_visits;
  assert.equal(scenario.startVUs, 1);
  assert.deepEqual(Array.from(scenario.stages, (stage) => [stage.duration, stage.target]), [['6s', 5], ['48s', 5], ['6s', 0]]);
  assert.equal(api.options.maxRedirects, 0);
  const defaultPacing = load();
  defaultPacing.api.iterate();
  const total = defaultPacing.waits.reduce((a, b) => a + b, 0);
  assert.ok(total >= 1 && total <= 3);
});

test('קלט שגוי נעצר לפני פנייה לאתר', () => {
  for (const total of ['0', '-1', '101', '5abc', '1.5', '$(id)']) assert.throws(() => load({ TOTAL_VUS: total }), /👥/);
  for (const duration of ['0s', '9s', '11m', 'one minute']) assert.throws(() => load({ TEST_DURATION: duration }), /⏱️/);
  for (const bad of ['http://example.com', 'https://example.com/path', 'https://example.com?q=1', 'ftp://example.com', 'not-a-url', 'https://localhost']) {
    assert.throws(() => load({ TARGET_URL: bad }), /🎯/, `should reject ${bad}`);
  }
  // כתובות HTTPS תקינות — לא זורקות
  load({ TARGET_URL: 'https://example.com' });
  load({ TARGET_URL: 'https://my-site.co.il' });
  load({ TARGET_URL: 'https://sub.example.com:8443' });
  for (const value of ['0', '0.5', '31', 'abc']) assert.throws(() => load({ MIN_WAIT_SECONDS: value }), /⏳/);
  for (const value of ['0.5', '31', 'abc']) assert.throws(() => load({ MAX_WAIT_SECONDS: value }), /⏳/);
  assert.throws(() => load({ MIN_WAIT_SECONDS: '5', MAX_WAIT_SECONDS: '4' }), /⏳/);
});

test('EXPECTED_TEXT אופציונלי: ברירת מחדל מסתפקת ב־HTTP 200, אחרת בודקת טקסט', () => {
  // ללא EXPECTED_TEXT: גם תגובת 200 ללא "עוגן פליי" מצליחה.
  const noText = load({}, { body: 'Welcome to another site!' });
  noText.api.iterate();
  assert.deepEqual(noText.measurements.successful_visits, [1]);
  // עם EXPECTED_TEXT: בודקים את הטקסט שסופק.
  const custom = load({ EXPECTED_TEXT: 'Welcome' }, { body: 'Welcome to another site!' });
  custom.api.iterate();
  assert.deepEqual(custom.measurements.successful_visits, [1]);
  const missing = load({ EXPECTED_TEXT: 'Missing' }, { body: 'Welcome to another site!' });
  missing.api.iterate();
  assert.deepEqual(missing.measurements.failed_visits, [1]);
});

test('100,000 משתמשים מתחלקים בדיוק בין 19 מחשבים', () => {
  const allocations = [];
  for (let i = 1; i <= 19; i++) {
    const { api } = load({ DISTRIBUTED: '1', TOTAL_VUS: '100000', SHARD_COUNT: '19', SHARD_INDEX: String(i) });
    allocations.push(api.options.scenarios.site_visits.stages[0].target);
  }
  assert.equal(allocations.reduce((a, b) => a + b, 0), 100000);
  assert.deepEqual(allocations.slice(0, 4), [5264, 5264, 5264, 5263]);
  assert.throws(() => load({ DISTRIBUTED: '1', TOTAL_VUS: '100000', SHARD_COUNT: '1' }), /יותר מדי/);
  assert.throws(() => load({ DISTRIBUTED: '1', TOTAL_VUS: '100001' }), /👥/);
  assert.throws(() => load({ DISTRIBUTED: '1', TOTAL_VUS: '10', SHARD_COUNT: '20' }), /🧩/);
});

test('אפשר לשנות את תדירות הבקשות לכל משתמש', () => {
  const fixture = load({ MIN_WAIT_SECONDS: '2.5', MAX_WAIT_SECONDS: '4.5' });
  fixture.api.iterate();
  const total = fixture.waits.reduce((a, b) => a + b, 0);
  assert.ok(total >= 2.5 && total <= 4.5);
  assert.ok(fixture.waits.every((seconds) => seconds <= 1));
});

test('רשימת דומיינים מותרים חוסמת יעד אחר', () => {
  load({ ALLOWED_HOSTS: 'ogenplay.com, Example.com', TARGET_URL: 'https://example.com:8443' });
  assert.throws(() => load({ ALLOWED_HOSTS: 'ogenplay.com', TARGET_URL: 'https://example.com' }), /🔐/);
  assert.throws(() => load({ ALLOWED_HOSTS: 'ogenplay.com', TARGET_URL: 'https://sub.ogenplay.com' }), /🔐/);
});

test('בדיקת הזמינות אינה נספרת ככניסת עומס', () => {
  const fixture = load();
  fixture.api.setup();
  assert.equal(fixture.requests(), 1);
  assert.equal(fixture.measurements.visits.length, 0);
});

test('403 ועמוד חסימה עם קוד 200 עוצרים את הבדיקה המקדימה', () => {
  assert.throws(() => load({}, { status: 403 }).api.setup(), /403/);
  assert.throws(() => load({ EXPECTED_TEXT: 'עוגן פליי' }, { body: 'Just a moment...' }).api.setup(), /לא זוהה/);
});

test('במצב רצוף הבדיקה המקדימה לא עוצרת גם כשהאתר חסום או לא עונה', () => {
  // כשהאתר כבר קורס/חוסם תחת עומס, הבדיקה המקדימה לא אמורה להפיל את המחשב.
  for (const bad of [{ status: 0, body: '' }, { status: 403, body: '' }, { status: 503, body: '' }]) {
    const fixture = load({ RUN_FULL_DURATION: '1' }, bad);
    assert.doesNotThrow(() => fixture.api.setup());
    assert.ok(fixture.messages.some((m) => m.includes('ממשיכים בכל זאת')));
  }
});

test('כל כניסה נכשלת נספרת פעם אחת, עם סיבה אחת', () => {
  const cases = [
    [{ status: 0, body: '' }, 'network_errors'],
    [{ status: 403, body: '' }, 'blocked_403'],
    [{ status: 429, body: '' }, 'limited_429'],
    [{ status: 503, body: '' }, 'server_errors'],
    [{ status: 302, body: '' }, 'unexpected_responses'],
    [{ status: 200, body: 'Please sign in' }, 'unexpected_responses'],
  ];
  for (const [response, expected] of cases) {
    const { api, measurements } = load({ EXPECTED_TEXT: 'עוגן פליי' }, response);
    api.iterate();
    assert.deepEqual(measurements.visits, [1]);
    assert.deepEqual(measurements.failed_visits, [1]);
    assert.deepEqual(measurements.successful_visits, [0]);
    assert.deepEqual(measurements.errors, [true]);
    const categories = ['network_errors', 'blocked_403', 'limited_429', 'server_errors', 'unexpected_responses'];
    assert.equal(categories.reduce((sum, name) => sum + measurements[name][0], 0), 1);
    assert.equal(measurements[expected][0], 1);
  }
});

test('כניסה תקינה, לוגים מדגמיים ומניעת הצפה', () => {
  const { api, measurements, messages } = load({ EXPECTED_TEXT: 'עוגן פליי' });
  for (let n = 0; n < 10; n++) api.iterate();
  assert.equal(measurements.successful_visits.reduce((a, b) => a + b, 0), 10);
  assert.equal(messages.filter((message) => message.includes('דוגמת כניסה')).length, 1);
});

test('handleSummary שומר JSON קריא ומטא-נתונים בלי להדפיס JSON בלוג', () => {
  const { api } = load();
  const data = { metrics: {
    visits: { values: { count: 100 } },
    successful_visits: { values: { count: 99 } },
    failed_visits: { values: { count: 1 } },
    visit_duration: { values: { avg: 500, 'p(95)': 800 }, thresholds: { 'p(95)<3000': { ok: true } } },
    errors: { values: { rate: 0.01 }, thresholds: { 'rate<0.02': { ok: true } } },
  } };
  const result = api.handleSummary(data);
  assert.match(result.stdout, /✅ הבדיקה עמדה/);
  assert.match(result.stdout, /1 \(1.00%\)/);
  assert.match(result.stdout, /800 מילישניות/);
  const saved = JSON.parse(result['summary.json']);
  assert.equal(saved.site_test.target_url, 'https://ogenplay.com/');
  assert.equal(saved.site_test.planned_vus, 5);
  assert.equal(saved.site_test.min_wait_seconds, 1);
  assert.equal(saved.site_test.max_wait_seconds, 3);
  assert.match(api.handleSummary({ metrics: {} }).stdout, /אין תוצאות עומס/);
});
