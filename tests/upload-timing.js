// Upload timing: UPLOAD_USERS producers each upload packaging files through the real CDP uploader,
// as the frontend would, one after another for UPLOAD_DURATION, and the test times how long each upload waits for its
// result: from the file being sent until the uploader's callback has reached the service.
//
// Each user has one file size, from UPLOAD_FILE_MIX: by default 20% 5 MB, 20% 1 MB, 30% 500 KB and 30% 100 KB. Every
// time is also reported by size.
//
// The users start UPLOAD_STAGGER_SECONDS apart. Each starts a new upload as soon as the last one's result comes, so
// once all have started, UPLOAD_USERS uploads are in progress at once for the rest of the run. When UPLOAD_DURATION
// ends no new upload starts, and those in progress are seen through to their result.
//
// The service gives the uploader a time limit to report (240 s in perf-test, Packaging:UploadTimeoutSeconds),
// counted from file-sent. A result that comes later is ignored and the user is told to try again, so every
// upload's wait must be under it.
//
// Each upload, as the frontend makes it:
//   1. start-file-upload   the service starts the upload and gives the callback path
//   2. uploader-initiate   the uploader is told where to call back, as the frontend's upload page does
//   3. upload-and-scan     the file is posted, as the user's browser does
//   4. file-sent           as the frontend does when the uploader sends the browser back. Starts the time limit
//   5. file-sent again, and the uploader's status, every UPLOAD_POLL_SECONDS, as the checking page does, until
//      the service has the result
//
// It writes to the environment: every upload puts a real file in the frontend's S3 bucket and adds a packaging
// submission, for a random organisation that no user belongs to. It is not part of the regular run: run it with
// the upload-timing profile.
//
// UPLOAD_USERS (default 10), UPLOAD_FILE_MIX (see above), UPLOAD_DURATION (default 3m), UPLOAD_STAGGER_SECONDS
// (default 3) and UPLOAD_POLL_SECONDS (default 1) change the load and the precision. See the README's Upload timing
// section.
import http from 'k6/http'
import exec from 'k6/execution'
import { check, sleep } from 'k6'
import { Counter, Trend } from 'k6/metrics'
import {
  callbackBaseUrl,
  endpoints,
  packagingSubmissionPeriods,
  params,
  producerHeaders,
  randomUuid,
  uploadBaseUrl,
  uploaderUrl
} from '../lib/config.js'
import { checkFileUploadStarted, checkStatus, recordFailure } from '../lib/checks.js'
import { buildHandleSummary } from '../lib/summary.js'
import { failureThresholds, UPLOAD_P95_MS } from '../lib/thresholds.js'

const users = Number(__ENV.UPLOAD_USERS || 10)
const duration = __ENV.UPLOAD_DURATION || '3m'

// The file sizes and the share of users with each, as size:percent pairs. Sizes in KB or MB (1 MB = 1024 KB).
const FILE_MIX = __ENV.UPLOAD_FILE_MIX || '5MB:20,1MB:20,500KB:30,100KB:30'

function parseFileMix(mix) {
  const sizes = mix.split(',').map((pair) => {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(KB|MB)\s*:\s*(\d+(?:\.\d+)?)\s*$/i.exec(pair)
    if (!match) {
      throw new Error(`UPLOAD_FILE_MIX: '${pair}' is not size:percent, for example 10MB:25 or 500KB:25`)
    }
    const unit = match[2].toUpperCase()
    return {
      label: `${match[1]}${unit}`,
      bytes: Math.round(Number(match[1]) * (unit === 'MB' ? 1024 * 1024 : 1024)),
      percent: Number(match[3])
    }
  })
  const total = sizes.reduce((sum, size) => sum + size.percent, 0)
  if (Math.abs(total - 100) > 0.001) {
    throw new Error(`UPLOAD_FILE_MIX's percentages add up to ${total}, not 100`)
  }
  return sizes
}

// Which size each user has, in the order they start. Users are shared out by percentage, any left over going to the
// sizes with the largest remainders (first listed on a tie): 10 users at 25% each would give 3, 3, 2 and 2. The sizes
// take turns, so the staggered start mixes them.
function fileSizeForEachUser(sizes, userCount) {
  const shares = sizes.map((size, i) => ({ i, exact: (userCount * size.percent) / 100 }))
  const counts = shares.map((share) => Math.floor(share.exact))
  let left = userCount - counts.reduce((sum, n) => sum + n, 0)
  for (const share of [...shares].sort((a, b) => b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact)) || a.i - b.i)) {
    if (left === 0) {
      break
    }
    counts[share.i] += 1
    left -= 1
  }
  const order = []
  while (order.length < userCount) {
    sizes.forEach((size, i) => {
      if (counts[i] > 0) {
        order.push(size)
        counts[i] -= 1
      }
    })
  }
  return order
}

const fileSizes = parseFileMix(FILE_MIX)
const userFileSizes = fileSizeForEachUser(fileSizes, users)
// Seconds between one user's first upload and the next user's.
const staggerSeconds = Number(__ENV.UPLOAD_STAGGER_SECONDS || 3)
const pollSeconds = Number(__ENV.UPLOAD_POLL_SECONDS || 1)
// The service's time limit for the uploader's report. A wait over it is an upload the user is told to try again.
const timeLimitMs = Number(__ENV.UPLOAD_TIME_LIMIT_MS || 240000)
// How long to keep asking after the time limit, so a late result is still seen, and timed.
const waitMs = timeLimitMs + 60000
// Sending a large file over a slow link takes longer than an API call.
const sendTimeout = __ENV.UPLOAD_SEND_TIMEOUT || '10m'

// The folder in the bucket the uploader puts this test's files in, apart from any other: the README's clean-up deletes
// only this folder.
const S3_PATH = (__ENV.UPLOAD_S3_PATH || 'performance-tests/upload-timing').replace(/^\/+|\/+$/g, '')

// As the frontend tells the uploader (controller.js, PACKAGING_FILE_MIME_TYPES and PACKAGING_FILE_MAX_BYTES).
const MIME_TYPES = ['text/csv', 'application/vnd.ms-excel']
const MAX_FILE_SIZE = 268435456

export const options = {
  // Each user uploads again as soon as their last result comes (see the stagger in the default function). When
  // the duration ends, an upload in progress has the time to send its file and wait out the time limit.
  scenarios: {
    uploadTiming: {
      executor: 'constant-vus',
      vus: users,
      duration,
      gracefulStop: `${Math.ceil((waitMs + 600000) / 1000)}s`
    }
  },
  thresholds: {
    ...failureThresholds(),
    // The measure that matters: every upload's result reached the service within the time limit.
    upload_callback_duration: [`max<${timeLimitMs}`],
    upload_without_result: ['count==0'],
    checks: ['rate==1'],
    http_req_failed: ['rate==0'],
    'http_req_duration{endpoint:start-file-upload}': [`p(95)<${UPLOAD_P95_MS}`],
    'http_req_duration{endpoint:file-sent}': [`p(95)<${UPLOAD_P95_MS}`],
    // Reported, not limited: k6 only shows a tagged submetric that a threshold names.
    'http_req_duration{endpoint:uploader-initiate}': ['max>=0'],
    'http_req_duration{endpoint:upload-and-scan}': ['max>=0'],
    'http_req_duration{endpoint:uploader-status}': ['max>=0'],
    // Every time by file size, reported, not limited.
    ...Object.fromEntries(
      fileSizes.flatMap((size) =>
        ['upload_send_duration', 'upload_callback_duration', 'upload_total_duration'].map((metric) => [
          `${metric}{size:${size.label}}`,
          ['max>=0']
        ])
      )
    )
  },
  summaryTrendStats: ['min', 'avg', 'med', 'p(90)', 'p(95)', 'max', 'count']
}

// How long each part took, in milliseconds. "Sent" is when the uploader answered the file's post: the moment the
// user's browser would be sent on to the checking page.
const sendDuration = new Trend('upload_send_duration', true)
const scanDuration = new Trend('upload_scan_duration', true)
const callbackDuration = new Trend('upload_callback_duration', true)
const totalDuration = new Trend('upload_total_duration', true)
const outcomes = new Counter('upload_outcome')
const withoutResult = new Counter('upload_without_result')

// This user's file, built once, in its own size. Valid rows repeated to that size: what's in it doesn't change the
// scan's time, which depends on size. __VU is 0 while k6 reads the options and runs setup(), which need no file.
const HEADER =
  'organisation_id,subsidiary_id,organisation_size,submission_period,packaging_activity,packaging_type,' +
  'packaging_class,packaging_material,packaging_material_subtype,from_country,to_country,' +
  'packaging_material_weight,packaging_material_units\r\n'
const ROW = '100001,,L,2026-H1,SO,HH,P1,PL,,,,1000,\r\n'
const fileSize = __VU > 0 ? userFileSizes[(__VU - 1) % users] : null
const file = fileSize ? HEADER + ROW.repeat(Math.ceil((fileSize.bytes - HEADER.length) / ROW.length)) : ''
const fileName = fileSize ? `upload-timing-${fileSize.label.toLowerCase()}.csv` : ''
const sizeTag = fileSize ? { size: fileSize.label } : {}

export function setup() {
  if (!__ENV.UPLOAD_S3_BUCKET) {
    throw new Error(
      "UPLOAD_S3_BUCKET is required: the frontend's bucket, as its CDP_UPLOADER_S3_BUCKET in cdp-app-config"
    )
  }
  console.log(
    `upload timing: ${users} users ${staggerSeconds} s apart, new uploads for ${duration}, ` +
      `file sizes by user ${userFileSizes.map((size) => size.label).join(', ')}, ` +
      `stored in s3://${__ENV.UPLOAD_S3_BUCKET}/${S3_PATH}/, poll every ${pollSeconds} s, time limit ${timeLimitMs / 1000} s, uploader ${uploaderUrl()}, ` +
      `files posted to ${uploadBaseUrl()}`
  )
  return { submissionPeriodId: packagingSubmissionPeriods()[0].id }
}

const uploaderParams = (endpoint, name, extra = {}) => ({
  headers: { 'Content-Type': 'application/json' },
  tags: name ? { endpoint, name } : { endpoint },
  timeout: '60s',
  ...extra
})

// The upload's file status in the service, from a file-sent answer. Uploading until the uploader's result arrives.
function fileStatus(res) {
  try {
    return res.json('cycle.latestFile.status')
  } catch {
    return null
  }
}

export default function (data) {
  // The staggered start: user n starts (n - 1) x UPLOAD_STAGGER_SECONDS after the first.
  if (exec.vu.iterationInScenario === 0) {
    sleep((exec.vu.idInTest - 1) * staggerSeconds)
  }

  const organisationId = randomUuid()
  const headers = producerHeaders(organisationId)

  const start = http.post(
    endpoints.startFileUpload(),
    JSON.stringify({ organisationId, submissionPeriodId: data.submissionPeriodId }),
    params('start-file-upload', headers)
  )
  if (!checkFileUploadStarted(start, 'start-file-upload')) {
    return
  }
  const { packagingSubmissionId, fileId, callbackPath } = start.json()

  // callbackPath ends in a secret token: it goes to the uploader and nowhere else, never into a tag or the log.
  const initiate = http.post(
    `${uploaderUrl()}/initiate`,
    JSON.stringify({
      redirect: '/report-packaging-data/checking-packaging-data-file',
      callback: `${callbackBaseUrl()}${callbackPath}`,
      metadata: { uploadReference: randomUuid() },
      s3Bucket: __ENV.UPLOAD_S3_BUCKET,
      s3Path: S3_PATH,
      mimeTypes: MIME_TYPES,
      maxFileSize: MAX_FILE_SIZE
    }),
    uploaderParams('uploader-initiate')
  )
  // The uploader answers 201 Created.
  if (!checkStatus(initiate, 'uploader-initiate', 201)) {
    return
  }
  const { uploadId, uploadUrl } = initiate.json()
  // In CDP uploadUrl is a path on the frontend's host; run locally it is a full URL. Either way, the path is posted
  // to UPLOAD_BASE_URL.
  const uploadPath = uploadUrl.replace(/^https?:\/\/[^/]+/, '')

  // The uploader takes the file, puts it in its quarantine and sends the browser on with a 302.
  const sentAt = Date.now()
  const send = http.post(
    `${uploadBaseUrl()}${uploadPath}`,
    { file: http.file(file, fileName, 'text/csv') },
    {
      redirects: 0,
      timeout: sendTimeout,
      tags: { endpoint: 'upload-and-scan', name: '/upload-and-scan/{uploadId}' }
    }
  )
  if (!checkStatus(send, 'upload-and-scan', 302, `${uploadBaseUrl()}/upload-and-scan/${uploadId}`)) {
    return
  }
  const sentMs = Date.now()
  sendDuration.add(sentMs - sentAt, sizeTag)

  const fileSentParams = params('file-sent', headers, '/packaging/submissions/{packagingSubmissionId}/file-sent')
  const fileSentBody = JSON.stringify({ fileId })
  const statusUrl = `${uploaderUrl()}/status/${uploadId}`

  let scannedMs = null
  let resultMs = null
  let status = null
  let rejectionCode = null
  let polls = 0
  while (Date.now() - sentMs < waitMs) {
    const answer = http.post(endpoints.fileSent(packagingSubmissionId), fileSentBody, fileSentParams)
    polls += 1
    if (!checkStatus(answer, 'file-sent')) {
      break
    }
    status = fileStatus(answer)
    if (status && status !== 'Uploading') {
      resultMs = Date.now()
      rejectionCode = answer.json('cycle.latestFile.rejectionCode')
      break
    }
    if (scannedMs === null) {
      const uploader = http.get(statusUrl, uploaderParams('uploader-status', '/status/{uploadId}'))
      recordFailure(uploader, 'uploader-status')
      if (uploader.status === 200 && uploader.json('uploadStatus') === 'ready') {
        scannedMs = Date.now()
      }
    }
    sleep(pollSeconds)
  }

  if (resultMs === null) {
    withoutResult.add(1, sizeTag)
  } else {
    // The uploader can call back between two polls of its status: then the scan ended no later than the result.
    scanDuration.add((scannedMs ?? resultMs) - sentMs, sizeTag)
    callbackDuration.add(resultMs - sentMs, sizeTag)
    totalDuration.add(resultMs - sentAt, sizeTag)
  }
  outcomes.add(1, { status: status || 'none', ...sizeTag })

  check(status, {
    'upload: the result reached the service': () => resultMs !== null,
    'upload: the file was stored, not rejected or failed': (s) => ['Validating', 'Valid', 'Invalid'].includes(s)
  })

  // One line per upload, as evidence. No callback path or token.
  console.log(
    `upload result ${JSON.stringify({
      user: exec.vu.idInTest,
      upload: exec.vu.iterationInScenario + 1,
      uploadId,
      status,
      rejectionCode,
      size: fileSize.label,
      bytes: file.length,
      sendMs: sentMs - sentAt,
      scanMs: resultMs === null ? null : (scannedMs ?? resultMs) - sentMs,
      callbackMs: resultMs === null ? null : resultMs - sentMs,
      polls,
      sentAt: new Date(sentAt).toISOString()
    })}`
  )
}

export const handleSummary = buildHandleSummary('upload-timing')
