import { describe, expect, it } from 'vitest'
import { classifyHttpParserFailure } from '../src/http-failure-log.js'

describe('HTTP parser failure classification', () => {
  it('keeps abort/reset diagnostics distinct from malformed HTTP', () => {
    expect(classifyHttpParserFailure('ECONNRESET')).toEqual({ status: 400, code: 'bad_request', parserCode: 'ECONNRESET' })
    expect(classifyHttpParserFailure('EPIPE')).toEqual({ status: 400, code: 'bad_request', parserCode: 'EPIPE' })
  })

  it('keeps HTTP/2 preface and malformed request methods visible', () => {
    expect(classifyHttpParserFailure('HPE_INVALID_METHOD').parserCode).toBe('HPE_INVALID_METHOD')
    expect(classifyHttpParserFailure('HPE_INVALID_VERSION').parserCode).toBe('HPE_INVALID_VERSION')
  })

  it('never reflects an unknown error code', () => {
    expect(classifyHttpParserFailure('SOMETHING_SECRET').parserCode).toBe('other')
  })
})
