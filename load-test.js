import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';

// הבדיקה הרגילה מופעלת ידנית מ-GitHub Actions מול האתר שהוגדר ב-TARGET_URL.
const BASE_URL = (__ENV.TARGET_URL || 'https://ogenplay.com').replace(/\/+$/, '');
function stripThousandSeparators(value) {
  return String(value).trim().replace(/[,   ]/g, '');
}
const rawUsers = stripThousandSeparators(__ENV.TOTAL_VUS || '5');
const rawDuration = __ENV.TEST_DURATION || '1m';
const rawMinWait = __ENV.MIN_WAIT_SECONDS || '1';
const rawMaxWait = __ENV.MAX_WAIT_SECONDS || '3';
if (!/^\d+(?:\.\d{1,2})?$/.test(rawMinWait) || !/^\d+(?:\.\d{1,2})?$/.test(rawMaxWait)) {
  throw new Error('⏳ מרווח ההמתנה חייב להיות מספר בשניות, למשל 1 או 2.5.');
}
const MIN_WAIT_SECONDS = Number(rawMinWait);
const MAX_WAIT_SECONDS = Number(rawMaxWait);
if (MIN_WAIT_SECONDS < 1 || MAX_WAIT_SECONDS > 30 || MAX_WAIT_SECONDS < MIN_WAIT_SECONDS) {
  throw new Error('⏳ יש לבחור מרווח בין 1 ל־30 שניות, כאשר המקסימום אינו קטן מהמינימום.');
}
const DISTRIBUTED = __ENV.DISTRIBUTED === '1';
const MAX_USERS = DISTRIBUTED ? 100000 : 100;
if (!/^\d+$/.test(rawUsers) || Number(rawUsers) < 1 || Number(rawUsers) > MAX_USERS) {
  throw new Error(`👥 יש לבחור מספר שלם בין 1 ל־${MAX_USERS} (אפשר גם עם פסיקים, למשל ${MAX_USERS.toLocaleString('en-US')}). מעל 100 משתמשים יש לבחור את הבדיקה המבוזרת.`);
}
const rawShards = stripThousandSeparators(__ENV.SHARD_COUNT || '1');
const rawIndex = stripThousandSeparators(__ENV.SHARD_INDEX || '1');
if (!/^\d+$/.test(rawShards) || !/^\d+$/.test(rawIndex)) throw new Error('🧩 מספר מחשבים ומספר מחשב חייבים להיות מספרים שלמים.');
const SHARD_COUNT = Number(rawShards);
const SHARD_INDEX = Number(rawIndex);
if (SHARD_COUNT < 1 || SHARD_COUNT > 19 || SHARD_COUNT > Number(rawUsers) || SHARD_INDEX < 1 || SHARD_INDEX > SHARD_COUNT || (!DISTRIBUTED && SHARD_COUNT !== 1)) {
  throw new Error('🧩 יש לבחור 1–19 מחשבי בדיקה, ולא יותר ממספר המשתמשים; מספר המחשב חייב להיכלל בטווח.');
}
const durationMatch = /^(\d+)(s|m)$/.exec(rawDuration);
const TEST_SECONDS = durationMatch ? Number(durationMatch[1]) * (durationMatch[2] === 'm' ? 60 : 1) : 0;
if (TEST_SECONDS < 10 || TEST_SECONDS > 600) {
  throw new Error('⏱️ משך הבדיקה חייב להיות בין 10 שניות ל־10 דקות, למשל 1m.');
}
// ולידציה של כתובת האתר: HTTPS לכל אתר ציבורי, HTTP רק עבור localhost שמשמש בבדיקות הקוד.
if (!/^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+(?::\d{1,5})?$/.test(BASE_URL) && !/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE_URL)) {
  throw new Error('🎯 כתובת לא תקינה. יש להזין HTTPS מלא, לדוגמה https://example.com (ללא נתיב וללא פרמטרים).');
}
// הגבלה אופציונלית: כאשר מוגדרת רשימת דומיינים, בדיקה מול כל דומיין אחר נעצרת לפני יצירת עומס.
const ALLOWED_HOSTS = (__ENV.ALLOWED_HOSTS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
const TARGET_HOST = BASE_URL.replace(/^https?:\/\//, '').replace(/:\d+$/, '').toLowerCase();
if (ALLOWED_HOSTS.length && !ALLOWED_HOSTS.includes(TARGET_HOST)) {
  throw new Error(`🔐 הדומיין ${TARGET_HOST} אינו ברשימה המותרת (LOAD_TEST_ALLOWED_HOSTS).`);
}
const GLOBAL_VUS = Number(rawUsers);
// חלוקה מדויקת: שלושת המחשבים הראשונים מקבלים משתמש נוסף כאשר יש שארית 3.
const TOTAL_VUS = Math.floor(GLOBAL_VUS / SHARD_COUNT) + (SHARD_INDEX <= GLOBAL_VUS % SHARD_COUNT ? 1 : 0);
if (DISTRIBUTED && TOTAL_VUS > 10000) throw new Error('🧩 יותר מדי משתמשים למחשב אחד. הגדילו את מספר מחשבי הבדיקה.');
// פרופיל חזק: 10% עלייה, 80% זמן על השיא, 10% ירידה. יותר זמן ברצף בעומס האמיתי.
const RAMP_SECONDS = Math.max(2, Math.floor(TEST_SECONDS * 0.1));
const HOLD_SECONDS = TEST_SECONDS - RAMP_SECONDS * 2;
const P95_TARGET_MS = 3000;
const ERROR_TARGET = 0.02;
// טקסט לאימות שהתקבלה אכן תוכן האתר (אופציונלי). אם לא הוגדר, מסתפקים ב־HTTP 200.
const EXPECTED_TEXT = (__ENV.EXPECTED_TEXT || '').trim();
// ברירת המחדל: הבדיקה נעצרת מוקדם ברגע שהיעדים נחצים, כדי לא להעמיס לחינם על אתר שכבר
// לא מגיב. כאשר רוצים לראות את מלוא משך העומס גם אם האתר קורס מיד, יש להעביר
// RUN_FULL_DURATION=1 ואז הסף עדיין נמדד ומסומן, אבל לא מפסיק את הבדיקה.
const RUN_FULL_DURATION = __ENV.RUN_FULL_DURATION === '1';

const visits = new Counter('visits');
const successfulVisits = new Counter('successful_visits');
const failedVisits = new Counter('failed_visits');
const errorRate = new Rate('errors');
const visitTime = new Trend('visit_duration', true);
const homepageTime = new Trend('homepage_duration', true);
const waitingTime = new Trend('waiting_duration', true);
const blocked403 = new Counter('blocked_403');
const limited429 = new Counter('limited_429');
const serverErrors = new Counter('server_errors');
const networkErrors = new Counter('network_errors');
const unexpectedResponses = new Counter('unexpected_responses');
const sampledVus = new Gauge('sampled_vus');
const peakStartedAt = new Gauge('peak_started_at');
const peakEndedAt = new Gauge('peak_ended_at');

export const options = {
  scenarios: {
    site_visits: {
      executor: 'ramping-vus',
      startVUs: 1,
      stages: [
        { duration: `${RAMP_SECONDS}s`, target: TOTAL_VUS },
        { duration: `${HOLD_SECONDS}s`, target: TOTAL_VUS },
        { duration: `${RAMP_SECONDS}s`, target: 0 },
      ],
      gracefulRampDown: '12s',
      gracefulStop: '12s',
    },
  },
  thresholds: {
    visit_duration: RUN_FULL_DURATION
      ? [`p(95)<${P95_TARGET_MS}`, 'p(95)<10000']
      : [
          `p(95)<${P95_TARGET_MS}`,
          { threshold: 'p(95)<10000', abortOnFail: true, delayAbortEval: '30s' },
        ],
    errors: RUN_FULL_DURATION
      ? [`rate<${ERROR_TARGET}`, 'rate<0.10']
      : [
          `rate<${ERROR_TARGET}`,
          { threshold: 'rate<0.10', abortOnFail: true, delayAbortEval: '30s' },
        ],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(95)', 'p(99)'],
  userAgent: 'Site-Performance-Test/1.0 (k6)',
  // הפניות אינן נעקבות כדי לא להעביר עומס לדומיין אחר או למדוד מסך התחברות.
  maxRedirects: 0,
  setupTimeout: '15s',
};

function hasSiteContent(response) {
  if (response.status !== 200) return false;
  if (!EXPECTED_TEXT) return true;
  return typeof response.body === 'string' && response.body.includes(EXPECTED_TEXT);
}

function responseMeaning(response) {
  if (response.status === 0) return 'אין תגובת HTTP: ייתכן timeout, תקלה ברשת, DNS או TLS';
  if (response.status === 403) return '403: הגישה נחסמה; ייתכן כלל אבטחה או הרשאות';
  if (response.status === 429) return '429: האתר מגביל את קצב הבקשות';
  if (response.status >= 500) return `${response.status}: שגיאה בשרת או בשרת מתווך`;
  if (response.status >= 300 && response.status < 400) return `${response.status}: התקבלה הפניה במקום עמוד האתר`;
  if (response.status === 200 && !hasSiteContent(response)) return `200: התקבלה תשובה, אך הטקסט "${EXPECTED_TEXT}" לא זוהה`;
  if (response.status === 200) return '200: עמוד האתר התקבל';
  return `${response.status}: תגובה לא צפויה`;
}

export function setup() {
  console.log(`🎯 האתר לבדיקה: ${BASE_URL}/`);
  console.log(`👥 שיא במחשב הזה: ${TOTAL_VUS} משתמשים מדומים; יעד כולל: ${GLOBAL_VUS}`);
  if (DISTRIBUTED) console.log(`🧩 מחשב ${SHARD_INDEX} מתוך ${SHARD_COUNT}. הדוח המשולב יבדוק חפיפה של השיאים.`);
  console.log(`⏱️ משך מתוכנן: ${TEST_SECONDS} שניות, עם תוספת אפשרית לסיום בקשות פעילות`);
  console.log(`🔁 מרווח בין בקשות לכל משתמש: ${MIN_WAIT_SECONDS}–${MAX_WAIT_SECONDS} שניות`);
  console.log(`🪜 עלייה ${RAMP_SECONDS} שניות ← שיא ${HOLD_SECONDS} שניות ← ירידה ${RAMP_SECONDS} שניות`);
  console.log('🎯 יעדים: 95% מהכניסות בפחות מ־3 שניות; פחות מ־2% כניסות כושלות');
  if (RUN_FULL_DURATION) console.log('🔁 מצב "רצוף": הבדיקה תמשיך את מלוא משך הזמן גם אם היעדים נחצים.');
  console.log('🧭 בודק תחילה שהאתר זמין ושלא מתקבל דף חסימה...');
  const response = http.get(`${BASE_URL}/`, { timeout: '10s', tags: { name: 'preflight', phase: 'preflight' } });
  if (!hasSiteContent(response)) {
    // במצב "רצוף" המשתמש כבר יודע שהאתר עשוי להיחסם או לקרוס; תקלת בדיקה
    // מקדימה לא תעצור את הבדיקה — נמשיך ונמדוד גם את הכשל.
    if (RUN_FULL_DURATION) {
      console.warn(`⚠️ הבדיקה המקדימה לא עברה (${responseMeaning(response)}), אך מצב "רצוף" פעיל — ממשיכים בכל זאת.`);
      return;
    }
    exec.test.abort(`🛑 הבדיקה לא התחילה: ${responseMeaning(response)}. פרטים נוספים בלוגים.`);
    return;
  }
  console.log('✅ עמוד הבית זוהה. מתחיל את הבדיקה ההדרגתית.');
}

let lastProgressLog = -15000;
let errorSamples = 0;
let peakWasObserved = false;

export default function () {
  const startedAt = Date.now();
  const response = http.get(`${BASE_URL}/`, { timeout: '10s', tags: { name: 'homepage', phase: 'load' } });
  const elapsedMs = Date.now() - startedAt;
  const success = check(response, {
    '✅ עמוד הבית החזיר HTTP 200': (r) => r.status === 200,
    [EXPECTED_TEXT ? `📄 הטקסט "${EXPECTED_TEXT}" זוהה בתגובה` : '📄 תוכן האתר התקבל']: hasSiteContent,
  });

  // כניסה אחת יכולה להיכשל בשתי בדיקות; סופרים אותה פעם אחת בלבד.
  visits.add(1);
  successfulVisits.add(success ? 1 : 0);
  failedVisits.add(success ? 0 : 1);
  errorRate.add(!success);
  visitTime.add(elapsedMs);
  homepageTime.add(response.timings.duration);
  waitingTime.add(response.timings.waiting);
  blocked403.add(!success && response.status === 403 ? 1 : 0);
  limited429.add(!success && response.status === 429 ? 1 : 0);
  serverErrors.add(!success && response.status >= 500 ? 1 : 0);
  networkErrors.add(!success && response.status === 0 ? 1 : 0);
  unexpectedResponses.add(!success && response.status !== 0 && response.status !== 403 && response.status !== 429 && response.status < 500 ? 1 : 0);

  // משתמש אחד מדפיס דוגמאות בלבד; הסיכום כולל את כל המשתמשים והבקשות.
  if (__VU === 1) {
    samplePeak();
    const elapsed = exec.instance.currentTestRunDuration;
    if (elapsed - lastProgressLog >= 15000) {
      lastProgressLog = elapsed;
      const progress = exec.scenario.progress;
      const ramp = RAMP_SECONDS / TEST_SECONDS;
      const stage = progress < ramp ? '🟦 עלייה בעומס' : progress < 1 - ramp ? '🟩 עומס השיא' : '🟨 ירידה בעומס';
      console.log(`📈 ${stage} | התקדמות ${Math.round(progress * 100)}% | פעילים כרגע ${exec.instance.vusActive} | דוגמת כניסה: ${Math.round(elapsedMs)} מילישניות, HTTP ${response.status}`);
    }
    if (!success && errorSamples < 3) {
      errorSamples += 1;
      console.warn(`⚠️ דוגמת תקלה ${errorSamples}/3: ${responseMeaning(response)}`);
    }
  }
  pause(MIN_WAIT_SECONDS + Math.random() * (MAX_WAIT_SECONDS - MIN_WAIT_SECONDS));
}

function samplePeak() {
  sampledVus.add(exec.instance.vusActive);
  if (exec.instance.vusActive !== TOTAL_VUS) return;
  if (!peakWasObserved) {
    peakWasObserved = true;
    peakStartedAt.add(Date.now());
  }
  peakEndedAt.add(Date.now());
}

// המשתמש הדוגם ממתין במנות של שנייה, כדי שהמתנה ארוכה לא תצמצם את חלון השיא לדגימה אחת.
function pause(seconds) {
  if (__VU !== 1) {
    sleep(seconds);
    return;
  }
  for (let left = seconds; left > 0; left -= 1) {
    sleep(Math.min(1, left));
    samplePeak();
  }
}

function values(data, metric) {
  return data.metrics && data.metrics[metric] ? data.metrics[metric].values || {} : {};
}

function milliseconds(value) {
  return Number.isFinite(value) ? `${Math.round(value)} מילישניות (${(value / 1000).toFixed(2)} שניות)` : 'לא נמדד';
}

export function handleSummary(data) {
  const total = values(data, 'visits').count || 0;
  const failed = values(data, 'failed_visits').count || 0;
  const times = values(data, 'visit_duration');
  const thresholds = [];
  for (const metric of Object.values(data.metrics || {})) {
    thresholds.push(...Object.values(metric.thresholds || {}));
  }
  const passed = total > 0 && Number.isFinite(times['p(95)']) && thresholds.length > 0 && thresholds.every((item) => item.ok === true);
  const output = [
    '',
    total === 0 ? '🛑 אין תוצאות עומס: לא נמדדו כניסות. יש לבדוק את הלוגים.' : passed ? '✅ הבדיקה עמדה ביעדים שהוגדרו לעומס הזה.' : '⚠️ הבדיקה לא עמדה בכל היעדים; ייתכן שנעצרה מוקדם.',
    `📨 כניסות שנבדקו: ${total}`,
    `✅ כניסות שהצליחו: ${values(data, 'successful_visits').count || 0}`,
    `❌ כניסות שנכשלו: ${failed}${total ? ` (${(failed / total * 100).toFixed(2)}%)` : ''}`,
    `⚡ זמן כניסה ממוצע: ${milliseconds(times.avg)}`,
    `🐢 95% מהכניסות הסתיימו בתוך: ${milliseconds(times['p(95)'])}`,
    `🚫 חסימות 403: ${values(data, 'blocked_403').count || 0}`,
    `🚦 הגבלת קצב 429: ${values(data, 'limited_429').count || 0}`,
    `🖥️ שגיאות שרת 5xx: ${values(data, 'server_errors').count || 0}`,
    `🔌 תקלות חיבור או timeout: ${values(data, 'network_errors').count || 0}`,
    '📄 דוח מפורט בעברית יופיע בסיכום הריצה ובקובץ report.html.',
    'ℹ️ המדידה היא של בקשת עמוד הבית; תמונות, JavaScript, התחברות ופוסטים אינם נבדקים.',
    '',
  ].join('\n');
  const summary = {
    ...data,
    site_test: {
      schema_version: 1,
      target_url: `${BASE_URL}/`,
      planned_vus: TOTAL_VUS,
      planned_total_vus: GLOBAL_VUS,
      shard_index: SHARD_INDEX,
      shard_count: SHARD_COUNT,
      distributed: DISTRIBUTED,
      planned_duration_seconds: TEST_SECONDS,
      p95_target_ms: P95_TARGET_MS,
      error_target_rate: ERROR_TARGET,
      expected_text: EXPECTED_TEXT,
      min_wait_seconds: MIN_WAIT_SECONDS,
      max_wait_seconds: MAX_WAIT_SECONDS,
      run_full_duration: RUN_FULL_DURATION,
    },
  };
  return { stdout: output, 'summary.json': JSON.stringify(summary, null, 2) };
}
