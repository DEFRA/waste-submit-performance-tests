import http from 'k6/http'
import { endpoints, params, producerHeaders, randomUuid } from './config.js'
import { checkFileUploadStarted, checkStatus, checkSubmissionResponse } from './checks.js'

// One packaging file upload, as the frontend and the CDP uploader make it: start the upload, read the
// submission as the waiting page does, then the uploader's report. No file is involved: the service never sees
// one, only the uploader's word on it.
//
// It writes to the service's database: each run adds a packaging submission with one file, for a random
// organisation that no user belongs to.
export function uploadAPackagingFile(submissionPeriod) {
  const organisationId = randomUuid()
  const headers = producerHeaders(organisationId)

  const start = http.post(
    endpoints.startFileUpload(),
    JSON.stringify({ organisationId, submissionPeriod }),
    params('start-file-upload', headers)
  )
  if (!checkFileUploadStarted(start, 'start-file-upload')) {
    return
  }
  const { packagingSubmissionId, callbackPath } = start.json()

  checkSubmissionResponse(
    http.get(endpoints.packagingSubmission(packagingSubmissionId), params('packaging-submission', headers)),
    'packaging-submission',
    packagingSubmissionId
  )

  // The uploader says it rejected the file, so nothing claims a file is in S3.
  const report = {
    uploadStatus: 'ready',
    form: { file: { fileStatus: 'rejected', filename: 'performance-test.csv', errorCode: 'FILE_EMPTY' } },
    numberOfRejectedFiles: 1
  }
  checkStatus(
    http.post(
      endpoints.fileScanResult(callbackPath),
      JSON.stringify(report),
      params('file-scan-result', { 'Content-Type': 'application/json' })
    ),
    'file-scan-result',
    204
  )
}
