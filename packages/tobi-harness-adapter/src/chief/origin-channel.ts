import type {
  ChannelRoutingResult,
  OriginChannel,
} from '../types/context.js';

export const MAX_ORIGIN_CHAIN_DEPTH = 64;

export interface OriginChannelStore {
  getTurnOrigin(turnId: string): OriginChannel | undefined;
  setTurnOrigin(turnId: string, channel: OriginChannel): void;
}

export class InMemoryOriginChannelStore implements OriginChannelStore {
  private readonly turns = new Map<string, OriginChannel>();

  getTurnOrigin(turnId: string): OriginChannel | undefined {
    const entry = this.turns.get(turnId);
    return entry ? { ...entry } : undefined;
  }

  setTurnOrigin(turnId: string, channel: OriginChannel): void {
    this.turns.set(turnId, { ...channel });
  }

  toJSON(): Record<string, OriginChannel> {
    const out: Record<string, OriginChannel> = {};
    for (const [k, v] of this.turns.entries()) {
      out[k] = { ...v };
    }
    return out;
  }

  static fromJSON(data: Readonly<Record<string, OriginChannel>>): InMemoryOriginChannelStore {
    const store = new InMemoryOriginChannelStore();
    for (const [k, v] of Object.entries(data)) {
      store.setTurnOrigin(k, v);
    }
    return store;
  }
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isCompleteImChannel(channel: OriginChannel | undefined): channel is OriginChannel & {
  readonly kind: 'im';
  readonly provider: string;
  readonly chatId: string;
} {
  return (
    channel !== undefined &&
    channel.kind === 'im' &&
    isNonEmptyString(channel.provider) &&
    isNonEmptyString(channel.chatId)
  );
}

export interface ResolvedOriginResult {
  readonly channel: OriginChannel;
  readonly followedTurnIds: readonly string[];
  readonly cycleDetected: boolean;
  readonly depthExceeded: boolean;
}

/**
 * Resolves a persisted `originChannel` by following `continuedFromTurnId` chains
 * across retries with cycle detection and bounded depth.
 * Preserves `taskTitle` and `sourceMessageId` from the closest record that carries them.
 */
export function resolveOriginChannel(
  initial: OriginChannel | undefined,
  store?: OriginChannelStore,
  maxDepth: number = MAX_ORIGIN_CHAIN_DEPTH,
): ResolvedOriginResult {
  if (!initial) {
    return {
      channel: { kind: 'desktop' },
      followedTurnIds: [],
      cycleDetected: false,
      depthExceeded: false,
    };
  }

  const visited = new Set<string>();
  const followedTurnIds: string[] = [];
  let current: OriginChannel = initial;
  // R1-M4: preserve the most recent complete address so an incomplete parent never
  // clobbers a complete child IM origin.
  let bestChannel: OriginChannel = initial;
  let taskTitle = isNonEmptyString(initial.taskTitle) ? initial.taskTitle : undefined;
  let sourceMessageId = isNonEmptyString(initial.sourceMessageId)
    ? initial.sourceMessageId
    : undefined;
  let cycleDetected = false;
  let depthExceeded = false;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (isNonEmptyString(current.taskTitle) && taskTitle === undefined) {
      taskTitle = current.taskTitle;
    }
    if (isNonEmptyString(current.sourceMessageId) && sourceMessageId === undefined) {
      sourceMessageId = current.sourceMessageId;
    }
    if (isCompleteImChannel(current) || current.kind === 'desktop') {
      bestChannel = current;
    }

    const parentTurnId = current.continuedFromTurnId;
    if (!isNonEmptyString(parentTurnId) || !store) {
      break;
    }
    if (visited.has(parentTurnId)) {
      cycleDetected = true;
      break;
    }
    visited.add(parentTurnId);
    followedTurnIds.push(parentTurnId);

    const parent = store.getTurnOrigin(parentTurnId);
    if (!parent) {
      break;
    }
    current = parent;

    if (depth === maxDepth - 1 && isNonEmptyString(current.continuedFromTurnId)) {
      depthExceeded = true;
    }
  }

  // After loop ends, accept final node if complete or desktop.
  if (isCompleteImChannel(current) || current.kind === 'desktop') {
    bestChannel = current;
  }

  // Inherit metadata from the chain without clobbering a complete address.
  const merged: OriginChannel = {
    ...bestChannel,
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    ...(sourceMessageId !== undefined ? { sourceMessageId } : {}),
  };

  return {
    channel: merged,
    followedTurnIds,
    cycleDetected,
    depthExceeded,
  };
}

export interface ApprovalCardChannelLabel {
  readonly destination: 'desktop' | 'im';
  readonly label: string;
  readonly taskTitle?: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly provider?: string;
  readonly quoteSourceMessageId?: string;
}

/**
 * Formats an IM or Desktop approval card destination, labeling IM approval cards
 * with `taskTitle`. Incomplete IM addresses fail closed to Desktop.
 */
export function formatApprovalCardDestination(
  origin: OriginChannel | undefined,
  store?: OriginChannelStore,
  fallbackTaskTitle?: string,
): ApprovalCardChannelLabel {
  const resolved = resolveOriginChannel(origin, store);
  const channel = resolved.channel;
  const taskTitle = isNonEmptyString(channel.taskTitle)
    ? channel.taskTitle
    : isNonEmptyString(fallbackTaskTitle)
      ? fallbackTaskTitle
      : undefined;

  if (!isCompleteImChannel(channel)) {
    return {
      destination: 'desktop',
      label: taskTitle ?? 'Approval Required',
      ...(taskTitle !== undefined ? { taskTitle } : {}),
    };
  }

  return {
    destination: 'im',
    label: taskTitle ? `[${taskTitle}] Approval Required` : 'Approval Required',
    provider: channel.provider,
    chatId: channel.chatId,
    ...(isNonEmptyString(channel.threadId) ? { threadId: channel.threadId } : {}),
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    ...(isNonEmptyString(channel.sourceMessageId)
      ? { quoteSourceMessageId: channel.sourceMessageId }
      : {}),
  };
}

export interface BatchReplyItem {
  readonly workId: string;
  readonly originChannel?: OriginChannel;
}

/**
 * Resolves the outbound reply channel for batched background task completions.
 * Fails closed to Desktop unless EVERY task in the batch shares the exact same
 * complete originating IM chat (`provider`, `chatId`, normalized `threadId`).
 * `sourceMessageId` quoting survives ONLY when every task shares the exact same
 * non-empty triggering `sourceMessageId`.
 */
export function resolveBatchReplyChannel(
  items: readonly BatchReplyItem[],
  store?: OriginChannelStore,
): ChannelRoutingResult {
  if (items.length === 0) {
    return {
      destination: 'desktop',
      failedClosedToDesktop: true,
      reason: 'empty_batch',
    };
  }

  let referenceProvider: string | undefined;
  let referenceChatId: string | undefined;
  let referenceThreadId: string | undefined;
  let commonSourceMessageId: string | undefined;
  let sourceMessageEligible = true;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const resolved = resolveOriginChannel(item.originChannel, store);
    const channel = resolved.channel;

    if (resolved.depthExceeded) {
      return {
        destination: 'desktop',
        failedClosedToDesktop: true,
        reason: `origin_chain_depth_exceeded:${item.workId}`,
      };
    }

    if (resolved.cycleDetected) {
      return {
        destination: 'desktop',
        failedClosedToDesktop: true,
        reason: `cycle_detected_in_origin_chain:${item.workId}`,
      };
    }

    if (channel.kind === 'desktop') {
      return {
        destination: 'desktop',
        failedClosedToDesktop: true,
        reason: i === 0 ? 'desktop_origin' : `mixed_desktop_and_im:${item.workId}`,
      };
    }

    if (!isCompleteImChannel(channel)) {
      return {
        destination: 'desktop',
        failedClosedToDesktop: true,
        reason: `incomplete_im_address:${item.workId}`,
      };
    }

    const normalizedThread = isNonEmptyString(channel.threadId)
      ? channel.threadId.trim()
      : undefined;

    if (i === 0) {
      referenceProvider = channel.provider.trim();
      referenceChatId = channel.chatId.trim();
      referenceThreadId = normalizedThread;
      if (isNonEmptyString(channel.sourceMessageId)) {
        commonSourceMessageId = channel.sourceMessageId.trim();
      } else {
        sourceMessageEligible = false;
      }
      continue;
    }

    if (
      channel.provider.trim() !== referenceProvider ||
      channel.chatId.trim() !== referenceChatId ||
      normalizedThread !== referenceThreadId
    ) {
      return {
        destination: 'desktop',
        failedClosedToDesktop: true,
        reason: `mixed_im_chats:${item.workId}`,
      };
    }

    if (!isNonEmptyString(channel.sourceMessageId)) {
      sourceMessageEligible = false;
    } else if (
      sourceMessageEligible &&
      channel.sourceMessageId.trim() !== commonSourceMessageId
    ) {
      sourceMessageEligible = false;
    }
  }

  return {
    destination: 'im',
    chatId: referenceChatId,
    ...(referenceThreadId !== undefined ? { threadId: referenceThreadId } : {}),
    ...(sourceMessageEligible && commonSourceMessageId !== undefined
      ? { quoteSourceMessageId: commonSourceMessageId }
      : {}),
    failedClosedToDesktop: false,
    reason: 'shared_im_origin',
  };
}
