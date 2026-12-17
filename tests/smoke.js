// Smoke: proves the service is up, the test data is right and the service reads from the
// upstream UPSTREAM says, before any timed test runs. The runner stops if this fails.
//   UPSTREAM=stub  by-submitter must return exactly the stub's submitters for the year.
//   UPSTREAM=real  by-submitter must return none of them, when the stub is reachable, so a
//                  service still pointed at the stub can't pass as a real run.
//
// It then asks for SMOKE_SUBMITTERS (default 1) submitters of each type one at a time, the
// direct registrants and compliance schemes with the most producers first: the upstream reads
// each type differently. Each must return the same producers as by-submitter does for it. Each
// call reads only that submitter upstream, but with realistic latency every one still takes seconds.
import http from 'k6/http'
import { check } from 'k6'
import { endpoints, packagingSubmissionPeriods, params, stubUrl, testData } from '../lib/config.js'
import {
  checkItemsResponse,
  checkPeriodResponse,
  checkPeriodsResponse,
  checkProducersResponse,
  checkStatus
} from '../lib/checks.js'
import { uploadAPackagingFile } from '../lib/file-upload.js'
import { failureThresholds } from '../lib/thresholds.js'
import { buildHandleSummary } from '../lib/summary.js'

const smokeSubmitters = Number(__ENV.SMOKE_SUBMITTERS || 1)
const SUBMITTER_TYPES = ['DirectRegistrant', 'ComplianceScheme']

export const options = {
  scenarios: {
    smoke: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      // Long enough for a few calls on the stub's Worst latency (35 s each).
      maxDuration: '5m'
    }
  },
  thresholds: {
    ...failureThresholds(),
    checks: ['rate==1.0'],
    http_req_failed: ['rate==0']
  }
}

export function setup() {
  return testData()
}

export default function (data) {
  checkStatus(http.get(endpoints.health(), params('health')), 'health')

  if (data.stub) {
    checkStatus(http.get(`${stubUrl()}/health`, { tags: { endpoint: 'stub' } }), 'stub health')
  }

  const bySubmitter = http.get(endpoints.bySubmitter(), params('by-submitter'))
  checkItemsResponse(bySubmitter, 'by-submitter')

  // The service returns one item per submitter it read upstream. The stub's IDs are name-based
  // UUIDs that real data can't contain, so comparing them shows which upstream answered.
  const returned = submitterIdsIn(bySubmitter)
  if (data.upstream === 'stub') {
    const expected = new Set(data.stubSubmitterIds)
    check(bySubmitter, {
      [`by-submitter: returns exactly the stub's ${expected.size} submitters (UPSTREAM=stub)`]: () =>
        returned !== null && returned.length === expected.size && returned.every((id) => expected.has(id))
    })
  } else if (data.stubSubmitterIds) {
    const stubIds = new Set(data.stubSubmitterIds)
    check(bySubmitter, {
      'by-submitter: returns none of the stub\'s submitters (UPSTREAM=real)': () =>
        returned !== null && !returned.some((id) => stubIds.has(id))
    })
  } else {
    console.log('UPSTREAM=real: the stub is not reachable, so the run is not checked against it')
  }

  for (const submitter of smokeSubmittersFrom(bySubmitter, data)) {
    const forSubmitter = http.get(endpoints.forSubmitter(submitter.submitterOrganisationId), params('for-submitter'))
    checkProducersResponse(forSubmitter, 'for-submitter')
    const expected = producerIdsOf(submitter.producers)
    const returned = producerIdsOf(itemsIn(forSubmitter))
    check(forSubmitter, {
      [`for-submitter: a ${submitter.submitterType} returns the same producers as by-submitter`]: () =>
        returned !== null &&
        expected !== null &&
        returned.length === expected.length &&
        returned.every((id, index) => id === expected[index])
    })
  }

  // The submission periods endpoints, which read the service's own database.
  checkPeriodsResponse(http.get(endpoints.submissionPeriods(), params('submission-periods')), 'submission-periods')
  checkPeriodsResponse(
    http.get(endpoints.periodsForSubmitterType(), params('periods-for-submitter-type')),
    'periods-for-submitter-type'
  )
  const submissionPeriod = packagingSubmissionPeriods()[0]
  checkPeriodResponse(
    http.get(endpoints.periodForSubmitterType(submissionPeriod.name), params('period-for-submitter-type')),
    'period-for-submitter-type',
    submissionPeriod.name
  )

  // A packaging file upload, which writes to the service's own database.
  uploadAPackagingFile(submissionPeriod.id)
}

function itemsIn(res) {
  try {
    const items = res.json('items')
    return Array.isArray(items) ? items : null
  } catch {
    return null
  }
}

function submitterIdsIn(res) {
  const items = itemsIn(res)
  return items ? items.map((item) => item.submitterOrganisationId) : null
}

// Producer IDs, lower case and sorted, so two lists compare whatever their order and case.
function producerIdsOf(producers) {
  if (!Array.isArray(producers)) {
    return null
  }
  return producers.map((producer) => String(producer.producerOrganisationId).toLowerCase()).sort()
}

// The submitters smoke asks for one at a time: the SMOKE_SUBMITTERS with the most producers of each
// type, from the by-submitter response, so their producers can be compared. With SUBMITTER_IDS, only
// those submitters; otherwise every type must have one.
function smokeSubmittersFrom(bySubmitter, data) {
  const items = itemsIn(bySubmitter) || []
  const lower = (id) => String(id).toLowerCase()
  const configured = new Set(data.submitterIds.map(lower))
  const candidates = data.submittersConfigured
    ? items.filter((item) => configured.has(lower(item.submitterOrganisationId)))
    : items

  if (data.submittersConfigured) {
    const found = new Set(candidates.map((item) => lower(item.submitterOrganisationId)))
    const missing = data.submitterIds.filter((id) => !found.has(lower(id)))
    check(bySubmitter, {
      'by-submitter: returns every submitter in SUBMITTER_IDS': () => missing.length === 0
    })
    if (missing.length > 0) {
      console.error(`SUBMITTER_IDS not returned by by-submitter for ${data.packagingYear}: ${missing.join(', ')}`)
    }
  }

  return SUBMITTER_TYPES.flatMap((submitterType) => {
    const ofType = candidates
      .filter((item) => item.submitterType === submitterType)
      .sort((a, b) => (b.producers || []).length - (a.producers || []).length)
      .slice(0, smokeSubmitters)
    if (!data.submittersConfigured) {
      check(bySubmitter, {
        [`by-submitter: has a ${submitterType} to ask for`]: () => ofType.length > 0
      })
    } else if (ofType.length === 0) {
      console.log(`SUBMITTER_IDS has no ${submitterType}, so smoke doesn't ask for one`)
    }
    return ofType
  })
}

export const handleSummary = buildHandleSummary('smoke')
