import { afterEach, expect, test } from 'bun:test'

import { getConfig, interruptAgent, startAgent, stopAgent } from './api'

const originalFetch = globalThis.fetch
let lastCall: { url: string; init?: RequestInit }

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mockFetch(status: number, body: unknown) {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    lastCall = { url: String(url), init }
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

test('getConfig hits /api/get_config with query and returns data', async () => {
  mockFetch(200, {
    code: 0,
    msg: 'success',
    data: { app_id: 'a', token: 't', uid: '5', channel_name: 'c', agent_uid: '9' },
  })
  const data = await getConfig({ channel: 'c', uid: 5 })
  expect(data.token).toBe('t')
  expect(lastCall.url).toContain('/api/get_config')
  expect(lastCall.url).toContain('channel=c')
  expect(lastCall.url).toContain('uid=5')
})

test('startAgent posts the payload and returns agent_id', async () => {
  mockFetch(200, { code: 0, msg: 'success', data: { agent_id: 'agent-1' } })
  const id = await startAgent('ch', 111, 222)
  expect(id).toBe('agent-1')
  expect(lastCall.url).toContain('/api/startAgent')
  expect(lastCall.init?.method).toBe('POST')
  expect(JSON.parse(String(lastCall.init?.body))).toEqual({
    channelName: 'ch',
    rtcUid: 111,
    userUid: 222,
  })
})

test('stopAgent posts the agentId', async () => {
  mockFetch(200, {})
  await stopAgent('agent-1')
  expect(lastCall.url).toContain('/api/stopAgent')
  expect(JSON.parse(String(lastCall.init?.body))).toEqual({ agentId: 'agent-1' })
})

test('interruptAgent posts the agentId to /api/interruptAgent', async () => {
  mockFetch(200, { code: 0, msg: 'success' })
  await interruptAgent('agent-1')
  expect(lastCall.url).toContain('/api/interruptAgent')
  expect(lastCall.init?.method).toBe('POST')
  expect(JSON.parse(String(lastCall.init?.body))).toEqual({ agentId: 'agent-1' })
})

test('interruptAgent throws the backend detail on an error response', async () => {
  mockFetch(400, { detail: 'No active session for agent_id=agent-1' })
  await expect(interruptAgent('agent-1')).rejects.toThrow('No active session')
})

test('interruptAgent rejects an empty agentId without a request', async () => {
  let called = false
  globalThis.fetch = (async () => {
    called = true
    return new Response('{}')
  }) as unknown as typeof fetch
  await expect(interruptAgent('')).rejects.toThrow('agentId is required')
  expect(called).toBe(false)
})

test('getConfig throws on an error response', async () => {
  mockFetch(500, { detail: 'boom' })
  await expect(getConfig()).rejects.toThrow('boom')
})
