import http from 'k6/http'
import { endpoints, params, producerHeaders, randomUuid, uploaderParams } from './config.js'
import { checkFileUploadStarted, checkStatus, checkSubmissionResponse } from './checks.js'

// One packaging file upload, as the frontend and the CDP uploader make it: start the upload, read the
// submission as the waiting page does, then the uploader's report. No file is involved: the service never sees
// one, only the uploader's word on it.
//
// It writes to the service's database: each run adds a packaging submission with one file, for a random
// organisation that no user belongs to.
//
// submissionPeriodId is the submission period's id, as the tiles give it.
export function uploadAPackagingFile(submissionPeriodId) {
  const organisationId = randomUuid()
  const headers = producerHeaders(organisationId)

  const start = http.post(
    endpoints.startFileUpload(),
    JSON.stringify({ organisationId, submissionPeriodId }),
    params('start-file-upload', headers)
  )
  if (!checkFileUploadStarted(start, 'start-file-upload')) {
    return
  }
  const { packagingSubmissionId, callbackPath } = start.json()

  checkSubmissionResponse(
    http.get(
      endpoints.packagingSubmission(packagingSubmissionId),
      params('packaging-submission', headers, '/packaging/submissions/{packagingSubmissionId}')
    ),
    'packaging-submission',
    packagingSubmissionId
  )

  // The uploader says it rejected the file, so nothing claims a file is in S3.
  const report = {
    uploadStatus: 'ready',
    form: { file: { fileStatus: 'rejected', filename: 'performance-test.csv', errorCode: 'FILE_EMPTY' } },
    numberOfRejectedFiles: 1
  }
  // callbackPath ends in a secret token, so it is kept out of k6's tags and, if the call fails, out of the log.
  checkStatus(
    http.post(
      endpoints.fileScanResult(callbackPath),
      JSON.stringify(report),
      uploaderParams('file-scan-result', '/packaging/file-uploads/{fileId}/scan-result/{token}')
    ),
    'file-scan-result',
    204,
    endpoints.fileScanResult(callbackPath.replace(/[^/]+$/, '***'))
  )
}
