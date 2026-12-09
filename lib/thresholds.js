// Pass/fail limits for every test.
//
// The p95 default, 20 s, is for runs with the stub's Typical latency (7.4 to 14.2 s upstream),
// which is how perf-test runs: what Obligations would see. With the stub's latency at None,
// measuring the service's own cost, use P95_MS=2000. Both are working figures until the
// business stakeholders agree them (SUB-445).
//
// P95_MS and ERROR_RATE override them for a single run.

export const P95_MS = Number(__ENV.P95_MS || 20000)
export const ERROR_RATE = Number(__ENV.ERROR_RATE || 0.01)

// The submission periods endpoints read a few rows from the service's own database and have no
// upstream, so they get their own, much tighter, limit: under 1 second, because
// each is a simple database lookup. PERIODS_P95_MS overrides it for a single run.
export const PERIODS_P95_MS = Number(__ENV.PERIODS_P95_MS || 1000)

export const PERIODS_ENDPOINTS = ['submission-periods', 'periods-for-submitter-type', 'period-for-submitter-type']

// A packaging file upload's three endpoints also use only the service's own database: one insert or update of
// a packaging submission, or one read of it. The same limit, for the same reason. UPLOAD_P95_MS overrides it.
export const UPLOAD_P95_MS = Number(__ENV.UPLOAD_P95_MS || 1000)

export const UPLOAD_ENDPOINTS = ['start-file-upload', 'packaging-submission', 'file-scan-result']

function p95For(name) {
  if (PERIODS_ENDPOINTS.includes(name)) {
    return PERIODS_P95_MS
  }
  return UPLOAD_ENDPOINTS.includes(name) ? UPLOAD_P95_MS : P95_MS
}

// p95 per endpoint, so a slow endpoint can't hide behind a fast one.
export function latencyThresholds(endpointNames) {
  return Object.fromEntries(
    endpointNames.map((name) => [`http_req_duration{endpoint:${name}}`, [`p(95)<${p95For(name)}`]])
  )
}

// k6 only reports a tagged submetric that a threshold names, so these always pass and
// exist to show failed_responses (lib/checks.js) per status in the report. 0 means no
// response at all. A status not listed still counts in the failed_responses total.
const REPORTED_STATUSES = [0, 400, 401, 403, 404, 405, 408, 429, 500, 502, 503, 504]

export function failureThresholds() {
  return Object.fromEntries([
    ['failed_responses', ['count>=0']],
    ...REPORTED_STATUSES.map((status) => [`failed_responses{status:${status}}`, ['count>=0']])
  ])
}

export function loadThresholds(endpointNames) {
  return {
    ...latencyThresholds(endpointNames),
    ...failureThresholds(),
    http_req_failed: [`rate<${ERROR_RATE}`],
    checks: [`rate>${1 - ERROR_RATE}`]
  }
}
