import http from 'k6/http';
import { check } from 'k6';

const base = __ENV.BASE_URL;
if (!base || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base)) {
  throw new Error('BASE_URL must be the explicit loopback demo endpoint');
}
const duration = __ENV.LOAD_DURATION || '30s';
const email = `rehearsal-${__ENV.RUN_ID || Date.now()}@example.invalid`;
const password = 'synthetic-test-only';
const headers = {'Content-Type': 'application/json'};

export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  scenarios: {
    auth_rehearsal: {
      executor: 'constant-arrival-rate', rate: 1, timeUnit: '1s', duration,
      preAllocatedVUs: 2, maxVUs: 4, gracefulStop: '5s',
    },
  },
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500', 'p(99)<1000'],
    dropped_iterations: ['count==0'],
  },
};

export function setup() {
  const response = http.post(`${base}/api/users/signup`, JSON.stringify({email, password}),
    {headers, tags: {name: 'signup'}});
  if (response.status !== 201) throw new Error(`Synthetic signup failed: HTTP ${response.status}`);
  console.log('RELIABILITY_LOAD_READY');
  return {email, password};
}

export default function (credentials) {
  const signin = http.post(`${base}/api/users/signin`, JSON.stringify(credentials),
    {headers, tags: {name: 'signin'}});
  check(signin, {'signin succeeds': r => r.status === 201});
  const user = http.get(`${base}/api/users/currentuser`, {tags: {name: 'currentuser'}});
  check(user, {
    'session identifies synthetic user': r => r.status === 200 && r.json('currentUser.email') === credentials.email,
  });
}

export function handleSummary(data) {
  return {
    '/results/k6-summary.json': JSON.stringify(data, null, 2),
    stdout: `${JSON.stringify({
      thresholds: Object.fromEntries(Object.entries(data.metrics).filter(([,m]) => m.thresholds)
        .map(([name, m]) => [name, m.thresholds])),
      requests: data.metrics.http_reqs?.values,
      latency: data.metrics.http_req_duration?.values,
    }, null, 2)}\n`,
  };
}
