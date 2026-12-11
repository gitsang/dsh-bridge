import assert from 'node:assert/strict'
import test from 'node:test'
import {
  TOOL_RESULT_HEAD_CHARS,
  TOOL_RESULT_TAIL_CHARS,
  TOOL_RESULT_THRESHOLD_CHARS,
  clipToolText,
  wireSession,
} from '../src/wire.js'

test('clipToolText keeps short outputs untouched', () => {
  const short = 'x'.repeat(TOOL_RESULT_THRESHOLD_CHARS)
  assert.equal(clipToolText(short), short)
  assert.equal(clipToolText('hello'), 'hello')
  assert.equal(clipToolText(undefined), undefined)
})

test('clipToolText keeps head and tail and reports the omitted length', () => {
  const text = 'A'.repeat(TOOL_RESULT_HEAD_CHARS)
    + 'M'.repeat(10_000)
    + 'Z'.repeat(TOOL_RESULT_TAIL_CHARS)
  const clipped = clipToolText(text)
  assert.ok(clipped.startsWith('A'.repeat(100)))
  assert.ok(clipped.endsWith('Z'.repeat(100)))
  assert.ok(clipped.includes('[… 10000 characters omitted'))
  assert.ok(clipped.length < text.length)
  // Head and tail are preserved verbatim at the exact boundaries.
  assert.equal(clipped.slice(0, TOOL_RESULT_HEAD_CHARS), 'A'.repeat(TOOL_RESULT_HEAD_CHARS))
  assert.equal(clipped.slice(-TOOL_RESULT_TAIL_CHARS), 'Z'.repeat(TOOL_RESULT_TAIL_CHARS))
})

test('wireSession drops thinkingSignature but keeps thinking text', () => {
  const session = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'pondering', thinkingSignature: 'x'.repeat(50_000) },
          { type: 'text', text: 'answer' },
        ],
      },
    ],
  }
  const wire = wireSession(session)
  assert.equal(wire.messages[1].content[0].thinking, 'pondering')
  assert.equal('thinkingSignature' in wire.messages[1].content[0], false)
  assert.equal(wire.messages[1].content[1].text, 'answer')
  // The durable object is untouched.
  assert.equal(session.messages[1].content[0].thinkingSignature.length, 50_000)
})

test('wireSession drops the duplicate tools array', () => {
  const session = {
    messages: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }] }],
    tools: [{ id: 'c1', name: 'read', arguments: {}, status: 'done' }],
  }
  const wire = wireSession(session)
  assert.equal('tools' in wire, false)
  assert.deepEqual(wire.messages, session.messages)
})

test('wireSession clips toolResult text but not assistant text', () => {
  const long = 'y'.repeat(TOOL_RESULT_THRESHOLD_CHARS + 5000)
  const session = {
    messages: [
      { role: 'assistant', content: [{ type: 'text', text: long }] },
      { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: long }] },
      { role: 'bashExecution', content: [{ type: 'text', text: long }] },
    ],
    tools: [],
  }
  const wire = wireSession(session)
  assert.equal(wire.messages[0].content[0].text, long)
  assert.ok(wire.messages[1].content[0].text.length < long.length)
  assert.ok(wire.messages[1].content[0].text.includes('omitted'))
  assert.ok(wire.messages[2].content[0].text.includes('omitted'))
})

test('wireSession is identity when nothing needs projecting', () => {
  const session = {
    messages: [
      { role: 'user', content: 'plain string content' },
      { role: 'assistant', content: [{ type: 'text', text: 'short' }] },
    ],
  }
  assert.equal(wireSession(session), session)
})