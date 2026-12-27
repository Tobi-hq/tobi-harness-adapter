import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { WireMessage } from '../../src/types/index.js';
import { isTobiAdapterError } from '../../src/types/index.js';
import {
  GEMINI_SKIP_VALIDATOR_SENTINEL,
  roundTripWireMessages,
  serializeForProvider,
  validateMultiTurnWire,
  verifyUpstreamCollabDeltaHookOrder,
  verifyUpstreamCollabDeltaHookOrderFromFile,
} from '../../src/upstream/wire-fidelity.js';

function findRepoRoot(): string {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(current, 'MODIFICATION_NOTICE')) &&
      fs.existsSync(path.join(current, 'upstream', 'minimax-code'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('Could not locate repo root');
}

test('Anthropic round-trips thinking + signature and redacted_thinking', () => {
  const messages: WireMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Plan refactor' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'internal chain', signature: 'sig-anth-1' },
        { type: 'thinking', thinking: 'redacted-blob', redacted: true },
        { type: 'tool_call', id: 'tc-1', name: 'read_file', arguments: { path: 'a.ts' } },
      ],
    },
    {
      role: 'tool',
      content: [{ type: 'tool_result', toolCallId: 'tc-1', toolName: 'read_file', content: 'ok' }],
    },
  ];
  const opts = {
    provider: 'anthropic' as const,
    model: 'claude-sonnet',
    strictThoughtSignature: false,
    enforceDeepSeekReasoningContent: false,
    includeEncryptedReasoning: false,
  };
  const payload = serializeForProvider(messages, opts);
  const rawMsgs = payload.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
  assert.equal(rawMsgs[1].content[0].type, 'thinking');
  assert.equal(rawMsgs[1].content[0].signature, 'sig-anth-1');
  assert.equal(rawMsgs[1].content[1].type, 'redacted_thinking');

  const rt = roundTripWireMessages(messages, opts);
  assert.deepEqual(rt[1].content[0], {
    type: 'thinking',
    thinking: 'internal chain',
    signature: 'sig-anth-1',
  });
  assert.deepEqual(rt[1].content[1], {
    type: 'thinking',
    thinking: 'redacted-blob',
    redacted: true,
  });
});

test('MiniMax round-trips thinking + signature', () => {
  const messages: WireMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'minimax reasoning', signature: 'sig-mm-1' },
        { type: 'text', text: 'Answer' },
      ],
    },
  ];
  const opts = {
    provider: 'minimax' as const,
    model: 'M4',
    strictThoughtSignature: false,
    enforceDeepSeekReasoningContent: false,
    includeEncryptedReasoning: false,
  };
  const rt = roundTripWireMessages(messages, opts);
  assert.deepEqual(rt[0].content[0], {
    type: 'thinking',
    thinking: 'minimax reasoning',
    signature: 'sig-mm-1',
  });

  // R1-H7: unsigned redacted thinking on MiniMax must fail validation
  const unsignedRedacted = validateMultiTurnWire(
    [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'blob', redacted: true }] }],
    opts,
  );
  assert.equal(unsignedRedacted.valid, false);
  assert.equal(unsignedRedacted.issues[0].code, 'WIRE_THINKING_SIGNATURE_MISSING');
});

test('OpenAI Responses preserves reasoning items and includes encrypted_content', () => {
  const messages: WireMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Check logs' }] },
    {
      role: 'assistant',
      content: [
        {
          type: 'reasoning_item',
          id: 'rs_1',
          encryptedContent: 'enc_blob_abc',
          summary: ['Checked auth logs'],
          raw: { type: 'reasoning', id: 'rs_1' },
        },
        { type: 'tool_call', id: 'call_1', name: 'glob', arguments: { pattern: '*.log' } },
      ],
    },
    {
      role: 'tool',
      content: [{ type: 'tool_result', toolCallId: 'call_1', toolName: 'glob', content: 'a.log' }],
    },
  ];
  const opts = {
    provider: 'openai-responses' as const,
    model: 'gpt-5',
    strictThoughtSignature: false,
    enforceDeepSeekReasoningContent: false,
    includeEncryptedReasoning: true,
  };
  const payload = serializeForProvider(messages, opts);
  assert.deepEqual(payload.include, ['reasoning.encrypted_content']);

  const rt = roundTripWireMessages(messages, opts);
  const reasoningBlock = rt[1].content[0];
  assert.equal(reasoningBlock.type, 'reasoning_item');
  if (reasoningBlock.type === 'reasoning_item') {
    assert.equal(reasoningBlock.id, 'rs_1');
    assert.equal(reasoningBlock.encryptedContent, 'enc_blob_abc');
    assert.deepEqual(reasoningBlock.summary, ['Checked auth logs']);
  }

  // Rejects missing encrypted_content when includeEncryptedReasoning is true
  const missingEnc = validateMultiTurnWire(
    [
      {
        role: 'assistant',
        content: [{ type: 'reasoning_item', id: 'rs_2', raw: { type: 'reasoning' } }],
      },
    ],
    opts,
  );
  assert.equal(missingEnc.valid, false);
  assert.equal(missingEnc.issues[0].code, 'WIRE_ENCRYPTED_REASONING_MISSING');

  // R1-H7: thinking block on OpenAI Responses is preserved as a reasoning item instead of dropped
  const thinkingPayload = serializeForProvider(
    [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'step', signature: 'enc-s' }] }],
    opts,
  );
  const items = thinkingPayload.body.input as Array<Record<string, unknown>>;
  assert.equal(items[0].type, 'reasoning');
  assert.equal(items[0].encrypted_content, 'enc-s');
});

test('DeepSeek enforces reasoning_content echoed on every tool-calling assistant turn even with empty thinkingSignature', () => {
  const opts = {
    provider: 'deepseek' as const,
    model: 'DeepSeek-V4.1-Flash',
    strictThoughtSignature: false,
    enforceDeepSeekReasoningContent: true,
    includeEncryptedReasoning: false,
  };

  // Valid with empty reasoningContent and empty thinkingSignature
  const validMsgs: WireMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Run test' }] },
    {
      role: 'assistant',
      reasoningContent: '',
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: '' },
        { type: 'tool_call', id: 'tc-ds-1', name: 'exec', arguments: { cmd: 'npm test' } },
      ],
    },
    {
      role: 'tool',
      content: [{ type: 'tool_result', toolCallId: 'tc-ds-1', toolName: 'exec', content: 'ok' }],
    },
  ];
  const payload = serializeForProvider(validMsgs, opts);
  const rawMsgs = payload.body.messages as Array<Record<string, unknown>>;
  assert.equal(rawMsgs[1].reasoning_content, '');

  const rt = roundTripWireMessages(validMsgs, opts);
  assert.equal(rt[1].reasoningContent, '');
  // R1-H7: DeepSeek deserializeFromProvider reconstructs thinking block + thinkingSignature
  const thinking = rt[1].content.find((b) => b.type === 'thinking');
  assert.ok(thinking);
  if (thinking && thinking.type === 'thinking') {
    assert.equal(thinking.thinking, '');
    assert.equal(thinking.thinkingSignature, '');
  }

  // R1-L11: DeepSeek expands multiple tool_result blocks instead of dropping after the first
  const multiToolPayload = serializeForProvider(
    [
      {
        role: 'tool',
        content: [
          { type: 'tool_result', toolCallId: 'a', toolName: 't1', content: 'r1' },
          { type: 'tool_result', toolCallId: 'b', toolName: 't2', content: 'r2' },
        ],
      },
    ],
    opts,
  );
  assert.equal((multiToolPayload.body.messages as unknown[]).length, 2);

  // Missing reasoningContent on tool-calling turn throws WIRE_REASONING_CONTENT_MISSING
  const missingMsgs: WireMessage[] = [
    {
      role: 'assistant',
      content: [{ type: 'tool_call', id: 'tc-ds-2', name: 'read_file', arguments: { path: 'x' } }],
    },
  ];
  assert.throws(
    () => serializeForProvider(missingMsgs, opts),
    (err) => isTobiAdapterError(err, 'WIRE_REASONING_CONTENT_MISSING'),
  );
});

test('Gemini enforces strict thoughtSignature and rejects skip_thought_signature_validator sentinel', () => {
  const opts = {
    provider: 'gemini' as const,
    model: 'gemini-3-pro',
    strictThoughtSignature: true,
    enforceDeepSeekReasoningContent: false,
    includeEncryptedReasoning: false,
  };

  // Valid signed functionCall round-trips cleanly
  const validMsgs: WireMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Inspect file' }] },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          id: 'fc-1',
          name: 'read_file',
          arguments: { path: 'src/app.ts' },
          thoughtSignature: 'sig-gemini-valid-123',
        },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool_result', toolCallId: 'fc-1', toolName: 'read_file', content: 'export {};' },
      ],
    },
  ];
  const rt = roundTripWireMessages(validMsgs, opts);
  const tc = rt[1].content[0];
  assert.equal(tc.type, 'tool_call');
  if (tc.type === 'tool_call') {
    assert.equal(tc.thoughtSignature, 'sig-gemini-valid-123');
  }

  // Unsigned functionCall rejected
  assert.throws(
    () =>
      serializeForProvider(
        [
          {
            role: 'assistant',
            content: [{ type: 'tool_call', id: 'fc-2', name: 'read_file', arguments: {} }],
          },
        ],
        opts,
      ),
    (err) => isTobiAdapterError(err, 'WIRE_THOUGHT_SIGNATURE_MISSING'),
  );

  // R1-L11: Gemini preserves system messages under systemInstruction
  const sysMsgs: WireMessage[] = [
    { role: 'system', content: [{ type: 'text', text: 'Be strict.' }] },
    ...validMsgs,
  ];
  const sysPayload = serializeForProvider(sysMsgs, opts);
  assert.ok(sysPayload.body.systemInstruction);
  const sysRt = roundTripWireMessages(sysMsgs, opts);
  assert.equal(sysRt[0].role, 'system');

  // R1-H7: Gemini rejects lossy reasoning_item conversion
  assert.throws(
    () =>
      serializeForProvider(
        [
          {
            role: 'assistant',
            content: [{ type: 'reasoning_item', id: 'rs_x', raw: { type: 'reasoning' } }],
          },
        ],
        opts,
      ),
    (err) => isTobiAdapterError(err, 'WIRE_THOUGHT_SIGNATURE_MISSING'),
  );

  // Sentinel fallback strictly rejected (even uppercase / padded)
  for (const sentinel of [
    GEMINI_SKIP_VALIDATOR_SENTINEL,
    `  ${GEMINI_SKIP_VALIDATOR_SENTINEL.toUpperCase()}  `,
  ]) {
    assert.throws(
      () =>
        serializeForProvider(
          [
            {
              role: 'assistant',
              content: [
                {
                  type: 'tool_call',
                  id: 'fc-3',
                  name: 'read_file',
                  arguments: {},
                  thoughtSignature: sentinel,
                },
              ],
            },
          ],
          opts,
        ),
      (err) => isTobiAdapterError(err, 'WIRE_THOUGHT_SIGNATURE_MISSING'),
    );
  }
});

test('static hook-order verifier validates patched upstream executor.ts and catches out-of-order hooks', () => {
  const repoRoot = findRepoRoot();
  const executorPath = path.join(
    repoRoot,
    'upstream',
    'minimax-code',
    'packages',
    'harness',
    'src',
    'agent-host',
    'execution',
    'executor.ts',
  );
  const realCheck = verifyUpstreamCollabDeltaHookOrderFromFile(executorPath);
  assert.equal(realCheck.valid, true, realCheck.violations.join('; '));
  assert.ok(realCheck.collabDeltaIndex > realCheck.predecessorIndices['input.contextCompactionHook']);
  assert.ok(realCheck.collabDeltaIndex > realCheck.predecessorIndices['product.beforeLlmCall']);

  const badCheck = verifyUpstreamCollabDeltaHookOrder(`
    const beforeLlmCallHooks = [
      this.options.collabDeltaProvider,
      input.contextCompactionHook,
      afterCompactionHooks,
      afterCompactionBeforeLlmCallHooks,
      genericExecutionReminderHooks,
      ptcCompactionReminder.afterCompaction,
      product.beforeLlmCall,
    ];
  `);
  assert.equal(badCheck.valid, false);
  assert.ok(badCheck.violations.length >= 1);

  // R1-M11: commented-out collabDeltaProvider must NOT pass verification
  const commentedOut = verifyUpstreamCollabDeltaHookOrder(`
    // this.options.collabDeltaProvider (commented out decoy)
    const beforeLlmCallHooks = [
      input.contextCompactionHook,
      afterCompactionHooks,
      afterCompactionBeforeLlmCallHooks,
      genericExecutionReminderHooks,
      ptcCompactionReminder.afterCompaction,
      product.beforeLlmCall,
      /* this.options.collabDeltaProvider */
    ];
  `);
  assert.equal(commentedOut.valid, false);
});
