import fs from 'node:fs';
import type {
  WireContentBlock,
  WireMessage,
  WireProvider,
  WireTransportOptions,
} from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';

export const GEMINI_SKIP_VALIDATOR_SENTINEL = 'skip_thought_signature_validator';

export interface ProviderWirePayload {
  readonly provider: WireProvider;
  readonly model: string;
  readonly include?: readonly string[];
  readonly body: Readonly<Record<string, unknown>>;
}

export interface WireValidationIssue {
  readonly messageIndex: number;
  readonly blockIndex?: number;
  readonly code:
    | 'WIRE_THOUGHT_SIGNATURE_MISSING'
    | 'WIRE_REASONING_CONTENT_MISSING'
    | 'WIRE_THINKING_SIGNATURE_MISSING'
    | 'WIRE_ENCRYPTED_REASONING_MISSING';
  readonly message: string;
}

export interface WireValidationResult {
  readonly valid: boolean;
  readonly provider: WireProvider;
  readonly issues: readonly WireValidationIssue[];
}

export interface HookOrderVerificationResult {
  readonly valid: boolean;
  readonly collabDeltaIndex: number;
  readonly predecessorIndices: Readonly<Record<string, number>>;
  readonly violations: readonly string[];
}

const REQUIRED_PREDECESSOR_MARKERS = [
  'input.contextCompactionHook',
  'afterCompactionHooks',
  'afterCompactionBeforeLlmCallHooks',
  'genericExecutionReminderHooks',
  'ptcCompactionReminder.afterCompaction',
  'product.beforeLlmCall',
] as const;

function isSkipValidatorSentinel(sig: string | undefined): boolean {
  if (!sig) return false;
  return sig.trim().toLowerCase() === GEMINI_SKIP_VALIDATOR_SENTINEL;
}

function hasToolCall(msg: WireMessage): boolean {
  return msg.content.some((b) => b.type === 'tool_call');
}

function safeParseJsonObject(raw: string, context: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Readonly<Record<string, unknown>>;
    }
    throw new TobiAdapterError(
      'INTERNAL_ERROR',
      `Expected JSON object for ${context}, received ${Array.isArray(parsed) ? 'array' : typeof parsed}.`,
    );
  } catch (error) {
    if (error instanceof TobiAdapterError) throw error;
    throw new TobiAdapterError(
      'INTERNAL_ERROR',
      `Malformed JSON in ${context}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Strips JavaScript/TypeScript `//` and `/* ... *\/` comments while leaving
 * string literals intact so static hook-order checks never match comments.
 */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '`' | null = null;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Extracts the array body of `const beforeLlmCallHooks = [ ... ]` with bracket depth tracking.
 */
function extractBeforeLlmCallHooksBlock(code: string): string | null {
  const match = /\bconst\s+beforeLlmCallHooks\s*=\s*\[/.exec(code);
  if (!match) return null;
  const openBracketIdx = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = openBracketIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return code.slice(openBracketIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * Validates multi-turn wire fidelity rules for a given provider.
 */
export function validateMultiTurnWire(
  messages: readonly WireMessage[],
  options: WireTransportOptions,
): WireValidationResult {
  const issues: WireValidationIssue[] = [];

  for (let mIdx = 0; mIdx < messages.length; mIdx++) {
    const msg = messages[mIdx];

    if (options.provider === 'anthropic') {
      if (msg.role === 'assistant') {
        for (let bIdx = 0; bIdx < msg.content.length; bIdx++) {
          const block = msg.content[bIdx];
          if (block.type === 'thinking' && !block.redacted) {
            if (!block.signature || block.signature.trim().length === 0) {
              issues.push({
                messageIndex: mIdx,
                blockIndex: bIdx,
                code: 'WIRE_THINKING_SIGNATURE_MISSING',
                message: `Anthropic assistant message ${mIdx} block ${bIdx} has non-redacted thinking without signature.`,
              });
            }
          }
        }
      }
    } else if (options.provider === 'minimax') {
      if (msg.role === 'assistant') {
        for (let bIdx = 0; bIdx < msg.content.length; bIdx++) {
          const block = msg.content[bIdx];
          if (block.type === 'thinking') {
            if (!block.signature || block.signature.trim().length === 0) {
              issues.push({
                messageIndex: mIdx,
                blockIndex: bIdx,
                code: 'WIRE_THINKING_SIGNATURE_MISSING',
                message: `MiniMax assistant message ${mIdx} block ${bIdx} has ${block.redacted ? 'redacted ' : ''}thinking without signature.`,
              });
            }
          }
        }
      }
    } else if (options.provider === 'openai-responses') {
      if (msg.role === 'assistant' && options.includeEncryptedReasoning) {
        for (let bIdx = 0; bIdx < msg.content.length; bIdx++) {
          const block = msg.content[bIdx];
          if (block.type === 'reasoning_item') {
            if (!block.encryptedContent || block.encryptedContent.trim().length === 0) {
              issues.push({
                messageIndex: mIdx,
                blockIndex: bIdx,
                code: 'WIRE_ENCRYPTED_REASONING_MISSING',
                message: `OpenAI Responses assistant message ${mIdx} block ${bIdx} is missing encrypted_content.`,
              });
            }
          }
        }
      }
    } else if (options.provider === 'deepseek') {
      if (
        msg.role === 'assistant' &&
        hasToolCall(msg) &&
        options.enforceDeepSeekReasoningContent
      ) {
        if (msg.reasoningContent === undefined) {
          issues.push({
            messageIndex: mIdx,
            code: 'WIRE_REASONING_CONTENT_MISSING',
            message: `DeepSeek tool-calling assistant message ${mIdx} must preserve and echo reasoning_content (even when thinkingSignature is empty).`,
          });
        }
      }
    } else if (options.provider === 'gemini') {
      if (msg.role === 'assistant') {
        for (let bIdx = 0; bIdx < msg.content.length; bIdx++) {
          const block = msg.content[bIdx];
          if (block.type === 'reasoning_item') {
            issues.push({
              messageIndex: mIdx,
              blockIndex: bIdx,
              code: 'WIRE_THOUGHT_SIGNATURE_MISSING',
              message: `Gemini cannot losslessly serialize OpenAI reasoning_item at message ${mIdx} block ${bIdx}.`,
            });
          } else if (block.type === 'tool_call' && options.strictThoughtSignature) {
            const sig = block.thoughtSignature;
            if (isSkipValidatorSentinel(sig)) {
              issues.push({
                messageIndex: mIdx,
                blockIndex: bIdx,
                code: 'WIRE_THOUGHT_SIGNATURE_MISSING',
                message: `Gemini functionCall '${block.name}' at message ${mIdx} block ${bIdx} used forbidden '${GEMINI_SKIP_VALIDATOR_SENTINEL}' sentinel fallback.`,
              });
            } else if (!sig || sig.trim().length === 0) {
              issues.push({
                messageIndex: mIdx,
                blockIndex: bIdx,
                code: 'WIRE_THOUGHT_SIGNATURE_MISSING',
                message: `Gemini functionCall '${block.name}' at message ${mIdx} block ${bIdx} is missing required thoughtSignature.`,
              });
            }
          }
        }
      }
    }
  }

  return {
    valid: issues.length === 0,
    provider: options.provider,
    issues,
  };
}

/**
 * Asserts wire fidelity and throws typed `TobiAdapterError` on violations.
 */
export function assertMultiTurnWireValid(
  messages: readonly WireMessage[],
  options: WireTransportOptions,
): void {
  const result = validateMultiTurnWire(messages, options);
  if (result.valid) return;

  const first = result.issues[0];
  const errorCode =
    first.code === 'WIRE_THOUGHT_SIGNATURE_MISSING'
      ? 'WIRE_THOUGHT_SIGNATURE_MISSING'
      : 'WIRE_REASONING_CONTENT_MISSING';

  throw new TobiAdapterError(errorCode, first.message, {
    details: {
      provider: options.provider,
      issueCount: result.issues.length,
      issues: result.issues,
    },
  });
}

/**
 * Serializes canonical `WireMessage[]` into provider-native multi-turn wire format.
 * Throws on strict wire fidelity violations (e.g. unsigned Gemini functionCalls,
 * `skip_thought_signature_validator` fallback, missing DeepSeek `reasoning_content`,
 * unsigned MiniMax redacted thinking, or lossy cross-provider reasoning_item drops).
 */
export function serializeForProvider(
  messages: readonly WireMessage[],
  options: WireTransportOptions,
): ProviderWirePayload {
  assertMultiTurnWireValid(messages, options);

  if (options.provider === 'anthropic' || options.provider === 'minimax') {
    const wireMessages = messages.map((msg) => ({
      role: msg.role === 'tool' ? 'user' : msg.role,
      content: msg.content.map((block) => {
        if (block.type === 'thinking') {
          if (block.redacted) {
            return {
              type: 'redacted_thinking',
              data: block.thinking,
              ...(block.signature !== undefined ? { signature: block.signature } : {}),
            };
          }
          return {
            type: 'thinking',
            thinking: block.thinking,
            signature: block.signature,
          };
        }
        if (block.type === 'tool_call') {
          return {
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.arguments,
          };
        }
        if (block.type === 'tool_result') {
          return {
            type: 'tool_result',
            tool_use_id: block.toolCallId,
            name: block.toolName,
            content: block.content,
            ...(block.isError !== undefined ? { is_error: block.isError } : {}),
          };
        }
        if (block.type === 'text') {
          return { type: 'text', text: block.text };
        }
        return { type: 'reasoning_item', ...block.raw };
      }),
    }));
    return {
      provider: options.provider,
      model: options.model,
      body: { model: options.model, messages: wireMessages },
    };
  }

  if (options.provider === 'openai-responses') {
    const inputItems: Record<string, unknown>[] = [];
    for (const msg of messages) {
      for (const block of msg.content) {
        if (block.type === 'reasoning_item') {
          inputItems.push({
            ...block.raw,
            type: 'reasoning',
            ...(block.id !== undefined ? { id: block.id } : {}),
            ...(block.summary !== undefined
              ? { summary: block.summary.map((text) => ({ type: 'summary_text', text })) }
              : {}),
            ...(block.encryptedContent !== undefined
              ? { encrypted_content: block.encryptedContent }
              : {}),
          });
        } else if (block.type === 'thinking') {
          // Preserve thinking explicitly as a Responses reasoning item instead of dropping it.
          inputItems.push({
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: block.thinking }],
            ...(block.signature !== undefined ? { encrypted_content: block.signature } : {}),
            ...(block.redacted !== undefined ? { redacted: block.redacted } : {}),
          });
        } else if (block.type === 'tool_call') {
          inputItems.push({
            type: 'function_call',
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.arguments),
          });
        } else if (block.type === 'tool_result') {
          inputItems.push({
            type: 'function_call_output',
            call_id: block.toolCallId,
            name: block.toolName,
            output: block.content,
            ...(block.isError !== undefined ? { is_error: block.isError } : {}),
          });
        } else if (block.type === 'text') {
          inputItems.push({
            type: 'message',
            role: msg.role,
            content: [{ type: 'input_text', text: block.text }],
          });
        }
      }
    }
    const include = options.includeEncryptedReasoning ? ['reasoning.encrypted_content'] : [];
    return {
      provider: 'openai-responses',
      model: options.model,
      include,
      body: {
        model: options.model,
        ...(include.length > 0 ? { include } : {}),
        input: inputItems,
      },
    };
  }

  if (options.provider === 'deepseek') {
    const wireMessages = messages.flatMap((msg) => {
      if (msg.role === 'assistant') {
        const textParts = msg.content
          .filter((b): b is Extract<WireContentBlock, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text);
        const toolCalls = msg.content
          .filter((b): b is Extract<WireContentBlock, { type: 'tool_call' }> => b.type === 'tool_call')
          .map((b) => ({
            id: b.id,
            type: 'function',
            function: {
              name: b.name,
              arguments: JSON.stringify(b.arguments),
            },
          }));
        const thinkingBlock = msg.content.find(
          (b): b is Extract<WireContentBlock, { type: 'thinking' }> => b.type === 'thinking',
        );
        const derivedReasoning =
          msg.reasoningContent !== undefined ? msg.reasoningContent : thinkingBlock?.thinking;
        return [
          {
            role: 'assistant',
            content: textParts.length > 0 ? textParts.join('') : null,
            // Always echo reasoning_content on tool-calling turns (even when empty string).
            ...(derivedReasoning !== undefined
              ? { reasoning_content: derivedReasoning }
              : {}),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            ...(thinkingBlock?.thinkingSignature !== undefined
              ? { thinking_signature: thinkingBlock.thinkingSignature }
              : {}),
          },
        ];
      }

      if (msg.role === 'tool') {
        const toolResults = msg.content.filter(
          (b): b is Extract<WireContentBlock, { type: 'tool_result' }> => b.type === 'tool_result',
        );
        if (toolResults.length === 0) {
          return [{ role: 'tool', tool_call_id: '', name: '', content: '' }];
        }
        return toolResults.map((tr) => ({
          role: 'tool',
          tool_call_id: tr.toolCallId,
          name: tr.toolName,
          content: tr.content,
        }));
      }

      const text = msg.content
        .filter((b): b is Extract<WireContentBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('');
      return [{ role: msg.role, content: text }];
    });

    return {
      provider: 'deepseek',
      model: options.model,
      body: { model: options.model, messages: wireMessages },
    };
  }

  // Gemini: preserve system messages under `systemInstruction` rather than mapping to `user`.
  const systemParts: Array<Record<string, unknown>> = [];
  const contents: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      for (const block of msg.content) {
        if (block.type === 'text') {
          systemParts.push({ text: block.text });
        }
      }
      continue;
    }

    contents.push({
      role: msg.role === 'assistant' ? 'model' : msg.role === 'tool' ? 'function' : 'user',
      parts: msg.content.map((block) => {
        if (block.type === 'tool_call') {
          return {
            functionCall: {
              id: block.id,
              name: block.name,
              args: block.arguments,
            },
            thoughtSignature: block.thoughtSignature,
          };
        }
        if (block.type === 'tool_result') {
          return {
            functionResponse: {
              id: block.toolCallId,
              name: block.toolName,
              response: { content: block.content, ...(block.isError ? { isError: true } : {}) },
            },
          };
        }
        if (block.type === 'text') {
          return {
            text: block.text,
            ...(block.thoughtSignature !== undefined
              ? { thoughtSignature: block.thoughtSignature }
              : {}),
          };
        }
        if (block.type === 'thinking') {
          return {
            thought: true,
            text: block.thinking,
            ...(block.signature !== undefined ? { thoughtSignature: block.signature } : {}),
          };
        }
        // Unreachable after validateMultiTurnWire rejects reasoning_item on Gemini.
        throw new TobiAdapterError(
          'WIRE_THOUGHT_SIGNATURE_MISSING',
          'Gemini cannot losslessly serialize reasoning_item.',
        );
      }),
    });
  }

  return {
    provider: 'gemini',
    model: options.model,
    body: {
      model: options.model,
      ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
      contents,
    },
  };
}

/**
 * Deserializes a provider-native wire payload back into canonical `WireMessage[]`.
 */
export function deserializeFromProvider(payload: ProviderWirePayload): WireMessage[] {
  if (payload.provider === 'anthropic' || payload.provider === 'minimax') {
    const rawMessages = (payload.body.messages ?? []) as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    return rawMessages.map((msg) => {
      const blocks: WireContentBlock[] = msg.content.map((b) => {
        if (b.type === 'redacted_thinking') {
          return {
            type: 'thinking',
            thinking: String(b.data ?? ''),
            redacted: true,
            ...(b.signature !== undefined ? { signature: String(b.signature) } : {}),
          };
        }
        if (b.type === 'thinking') {
          return {
            type: 'thinking',
            thinking: String(b.thinking ?? ''),
            ...(b.signature !== undefined ? { signature: String(b.signature) } : {}),
          };
        }
        if (b.type === 'tool_use') {
          return {
            type: 'tool_call',
            id: String(b.id ?? ''),
            name: String(b.name ?? ''),
            arguments: (b.input ?? {}) as Readonly<Record<string, unknown>>,
          };
        }
        if (b.type === 'tool_result') {
          return {
            type: 'tool_result',
            toolCallId: String(b.tool_use_id ?? ''),
            toolName: String(b.name ?? ''),
            content: String(b.content ?? ''),
            ...(b.is_error !== undefined ? { isError: Boolean(b.is_error) } : {}),
          };
        }
        return { type: 'text', text: String(b.text ?? '') };
      });
      const isToolOnly = blocks.length > 0 && blocks.every((b) => b.type === 'tool_result');
      const role = isToolOnly
        ? 'tool'
        : msg.role === 'assistant'
          ? 'assistant'
          : msg.role === 'system'
            ? 'system'
            : 'user';
      return { role, provider: payload.provider, model: payload.model, content: blocks };
    });
  }

  if (payload.provider === 'openai-responses') {
    const items = (payload.body.input ?? []) as Array<Record<string, unknown>>;
    const messages: WireMessage[] = [];
    let pendingAssistantBlocks: WireContentBlock[] = [];

    const flushAssistant = () => {
      if (pendingAssistantBlocks.length > 0) {
        messages.push({
          role: 'assistant',
          provider: 'openai-responses',
          model: payload.model,
          content: pendingAssistantBlocks,
        });
        pendingAssistantBlocks = [];
      }
    };

    for (const item of items) {
      if (item.type === 'reasoning') {
        const rawSummary = item.summary as Array<{ text?: string }> | undefined;
        pendingAssistantBlocks.push({
          type: 'reasoning_item',
          ...(item.id !== undefined ? { id: String(item.id) } : {}),
          ...(item.encrypted_content !== undefined
            ? { encryptedContent: String(item.encrypted_content) }
            : {}),
          ...(rawSummary ? { summary: rawSummary.map((s) => String(s.text ?? '')) } : {}),
          raw: { ...item },
        });
      } else if (item.type === 'function_call') {
        pendingAssistantBlocks.push({
          type: 'tool_call',
          id: String(item.call_id ?? ''),
          name: String(item.name ?? ''),
          arguments: safeParseJsonObject(
            String(item.arguments ?? '{}'),
            `openai-responses function_call '${String(item.name ?? '')}'`,
          ),
        });
      } else if (item.type === 'function_call_output') {
        flushAssistant();
        messages.push({
          role: 'tool',
          provider: 'openai-responses',
          model: payload.model,
          content: [
            {
              type: 'tool_result',
              toolCallId: String(item.call_id ?? ''),
              toolName: String(item.name ?? ''),
              content: String(item.output ?? ''),
              ...(item.is_error !== undefined ? { isError: Boolean(item.is_error) } : {}),
            },
          ],
        });
      } else if (item.type === 'message') {
        const role = String(item.role ?? 'user') as WireMessage['role'];
        const contentArr = (item.content ?? []) as Array<{ text?: string }>;
        const text = contentArr.map((c) => String(c.text ?? '')).join('');
        if (role === 'assistant') {
          pendingAssistantBlocks.push({ type: 'text', text });
        } else {
          flushAssistant();
          messages.push({
            role,
            provider: 'openai-responses',
            model: payload.model,
            content: [{ type: 'text', text }],
          });
        }
      }
    }
    flushAssistant();
    return messages;
  }

  if (payload.provider === 'deepseek') {
    const rawMessages = (payload.body.messages ?? []) as Array<Record<string, unknown>>;
    return rawMessages.map((msg) => {
      const role = String(msg.role ?? 'user');
      if (role === 'assistant') {
        const blocks: WireContentBlock[] = [];
        if (msg.reasoning_content !== undefined) {
          blocks.push({
            type: 'thinking',
            thinking: String(msg.reasoning_content),
            ...(msg.thinking_signature !== undefined
              ? { thinkingSignature: String(msg.thinking_signature) }
              : {}),
          });
        }
        if (typeof msg.content === 'string' && msg.content.length > 0) {
          blocks.push({ type: 'text', text: msg.content });
        }
        const toolCalls = (msg.tool_calls ?? []) as Array<{
          id: string;
          function: { name: string; arguments: string };
        }>;
        for (const tc of toolCalls) {
          blocks.push({
            type: 'tool_call',
            id: tc.id,
            name: tc.function.name,
            arguments: safeParseJsonObject(
              tc.function.arguments || '{}',
              `deepseek tool_call '${tc.function.name}'`,
            ),
          });
        }
        return {
          role: 'assistant',
          provider: 'deepseek',
          model: payload.model,
          content: blocks,
          ...(msg.reasoning_content !== undefined
            ? { reasoningContent: String(msg.reasoning_content) }
            : {}),
        };
      }
      if (role === 'tool') {
        return {
          role: 'tool',
          provider: 'deepseek',
          model: payload.model,
          content: [
            {
              type: 'tool_result',
              toolCallId: String(msg.tool_call_id ?? ''),
              toolName: String(msg.name ?? ''),
              content: String(msg.content ?? ''),
            },
          ],
        };
      }
      return {
        role: role as WireMessage['role'],
        provider: 'deepseek',
        model: payload.model,
        content: [{ type: 'text', text: String(msg.content ?? '') }],
      };
    });
  }

  // Gemini: reconstruct systemInstruction as a leading `system` WireMessage when present.
  const messages: WireMessage[] = [];
  const systemInstruction = payload.body.systemInstruction as
    | { parts?: Array<{ text?: string }> }
    | undefined;
  if (systemInstruction?.parts && systemInstruction.parts.length > 0) {
    messages.push({
      role: 'system',
      provider: 'gemini',
      model: payload.model,
      content: systemInstruction.parts.map((part) => ({
        type: 'text',
        text: String(part.text ?? ''),
      })),
    });
  }

  const contents = (payload.body.contents ?? []) as Array<{
    role: string;
    parts: Array<Record<string, unknown>>;
  }>;
  for (const entry of contents) {
    const blocks: WireContentBlock[] = entry.parts.map((part) => {
      if (part.functionCall) {
        const fc = part.functionCall as {
          id?: string;
          name: string;
          args?: Readonly<Record<string, unknown>>;
        };
        const sig =
          part.thoughtSignature !== undefined ? String(part.thoughtSignature) : undefined;
        return {
          type: 'tool_call',
          id: String(fc.id ?? ''),
          name: fc.name,
          arguments: fc.args ?? {},
          ...(sig !== undefined ? { thoughtSignature: sig } : {}),
        };
      }
      if (part.functionResponse) {
        const fr = part.functionResponse as {
          id?: string;
          name: string;
          response?: { content?: string; isError?: boolean };
        };
        return {
          type: 'tool_result',
          toolCallId: String(fr.id ?? ''),
          toolName: fr.name,
          content: String(fr.response?.content ?? ''),
          ...(fr.response?.isError !== undefined ? { isError: fr.response.isError } : {}),
        };
      }
      if (part.thought) {
        return {
          type: 'thinking',
          thinking: String(part.text ?? ''),
          ...(part.thoughtSignature !== undefined
            ? { signature: String(part.thoughtSignature) }
            : {}),
        };
      }
      return {
        type: 'text',
        text: String(part.text ?? ''),
        ...(part.thoughtSignature !== undefined
          ? { thoughtSignature: String(part.thoughtSignature) }
          : {}),
      };
    });
    const role =
      entry.role === 'model' ? 'assistant' : entry.role === 'function' ? 'tool' : 'user';
    messages.push({ role, provider: 'gemini', model: payload.model, content: blocks });
  }
  return messages;
}

/**
 * Full serialize -> deserialize round-trip helper preserving multi-turn wire fidelity.
 */
export function roundTripWireMessages(
  messages: readonly WireMessage[],
  options: WireTransportOptions,
): WireMessage[] {
  const payload = serializeForProvider(messages, options);
  return deserializeFromProvider(payload);
}

/**
 * Static hook-order verifier confirming `this.options.collabDeltaProvider` is
 * registered strictly AFTER all compaction hooks inside the
 * `const beforeLlmCallHooks = [...]` block of upstream `executor.ts`, with
 * comments stripped so commented-out lines cannot cause false passes/fails.
 */
export function verifyUpstreamCollabDeltaHookOrder(
  executorSource: string,
): HookOrderVerificationResult {
  const violations: string[] = [];
  const predecessorIndices: Record<string, number> = {};

  const stripped = stripComments(executorSource);
  const block = extractBeforeLlmCallHooksBlock(stripped);
  if (!block) {
    return {
      valid: false,
      collabDeltaIndex: -1,
      predecessorIndices,
      violations: ['Could not locate `const beforeLlmCallHooks = [...]` block in executor source.'],
    };
  }

  const collabDeltaIndex = block.indexOf('this.options.collabDeltaProvider');
  if (collabDeltaIndex === -1) {
    violations.push('Missing this.options.collabDeltaProvider inside beforeLlmCallHooks block.');
  }

  for (const marker of REQUIRED_PREDECESSOR_MARKERS) {
    const idx = block.indexOf(marker);
    predecessorIndices[marker] = idx;
    if (idx === -1) {
      violations.push(`Missing predecessor hook marker '${marker}' inside beforeLlmCallHooks block.`);
    } else if (collabDeltaIndex !== -1 && collabDeltaIndex <= idx) {
      violations.push(
        `Hook order violation: collabDeltaProvider (offset ${collabDeltaIndex}) must appear strictly after '${marker}' (offset ${idx}).`,
      );
    }
  }

  return {
    valid: violations.length === 0,
    collabDeltaIndex,
    predecessorIndices,
    violations,
  };
}

export function verifyUpstreamCollabDeltaHookOrderFromFile(
  executorFilePath: string,
): HookOrderVerificationResult {
  const source = fs.readFileSync(executorFilePath, 'utf8');
  return verifyUpstreamCollabDeltaHookOrder(source);
}
