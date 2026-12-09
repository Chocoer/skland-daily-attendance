import { channel } from 'node:diagnostics_channel'
import { useRuntimeConfig } from 'nitro/runtime-config'
import { defineTask } from 'nitro/task'
import { createClient } from 'skland-kit'
import { getSplitByComma } from '~/utils/index'

const loginOrigin = 'https://zonai.skland.com'
const loginPath = '/web/v1/user/auth/generate_cred_by_code'

const knownErrorCodes = new Set([
  'ABORT_ERR',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
  'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UND_ERR_ABORTED',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
])

interface DiagnosticError {
  name?: string
  code?: unknown
  statusCode?: unknown
  cause?: unknown
  errors?: unknown[]
}

interface ResponseEvent {
  request?: { origin?: string, path?: string, method?: string }
  response?: { statusCode?: number }
}

/** 只收集允许公开的错误码，避免将请求、凭证或完整异常写入 Actions 日志。 */
function summarizeError(error: unknown) {
  const codes = new Set<string>()
  const seen = new Set<object>()
  const pending = [error]
  let httpStatus: number | undefined
  while (pending.length > 0) {
    const current = pending.pop()
    if (!current || typeof current !== 'object' || seen.has(current))
      continue
    seen.add(current)
    const { code, statusCode, name, cause, errors } = current as DiagnosticError
    if (typeof code === 'string' && knownErrorCodes.has(code))
      codes.add(code)
    if (name === 'TimeoutError' || name === 'AbortError')
      codes.add(name)
    if (typeof statusCode === 'number' && statusCode >= 100 && statusCode <= 599)
      httpStatus ??= statusCode
    if (cause)
      pending.push(cause)
    if (Array.isArray(errors))
      pending.push(...errors)
  }
  return { codes: [...codes], httpStatus }
}

export default defineTask<'success' | 'failed'>({
  meta: { name: 'attendance', description: '森空岛登录诊断' },
  async run() {
    const tokens = getSplitByComma(useRuntimeConfig().tokens)
    if (tokens.length === 0) {
      console.log('login diagnostic: NO_CONFIGURED_ACCOUNTS')
      return { result: 'failed' }
    }

    // 即使 SDK 在解析阶段抛错，也能区分服务器是否已经返回 HTTP 响应。
    const responseChannel = channel('undici:request:headers')
    let loginHttpStatus: number | undefined
    const observeResponse = (message: unknown) => {
      const { request, response } = message as ResponseEvent
      if (request?.origin === loginOrigin && request.path === loginPath && request.method === 'POST')
        loginHttpStatus = response?.statusCode
    }

    responseChannel.subscribe(observeResponse)
    let failed = false
    try {
      // 沿用原任务的串行登录，换取凭证后结束当前账号的处理。
      for (const [index, token] of tokens.entries()) {
        const account = index + 1
        let stage = 'grant_authorize_code'
        let startedAt = performance.now()
        loginHttpStatus = undefined
        try {
          const client = createClient()
          const { code } = await client.collections.hypergryph.grantAuthorizeCode(token)
          console.log('login diagnostic:', JSON.stringify({ account, stage, result: 'success', elapsedMs: Math.round(performance.now() - startedAt) }))
          stage = 'skland_sign_in'
          startedAt = performance.now()
          await client.signIn(code)
          console.log('login diagnostic:', JSON.stringify({ account, stage, result: 'success', elapsedMs: Math.round(performance.now() - startedAt), httpStatus: loginHttpStatus }))
        }
        catch (error) {
          const { codes, httpStatus } = summarizeError(error)
          console.log('login diagnostic:', JSON.stringify({
            account,
            stage,
            result: 'failed',
            elapsedMs: Math.round(performance.now() - startedAt),
            httpStatus: httpStatus ?? loginHttpStatus,
            codes,
          }))
          failed = true
        }
      }
      return { result: failed ? 'failed' : 'success' }
    }
    finally {
      responseChannel.unsubscribe(observeResponse)
    }
  },
})
