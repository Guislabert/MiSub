/**
 * 订阅访问的 Telegram 通知（统一出口 + 持久化节流）
 *
 * 背景：访问通知此前分散在 main-handler 的多个分支里各写一份，导致
 * `target=nodes`、未知 target 的兜底 base64、以及本地渲染 clash-yaml-profile
 * 这几条 return 路径完全没有通知；第三方转换分支还被 `enableAccessLog`
 * 错误地门控。这里把构造消息、节流、发送收敛到一处。
 *
 * 为什么要持久化节流：
 * Cloudflare Workers 的每个请求可能落在不同 isolate，纯内存计数器不共享，
 * 多实例并发时实际发送量会是内存上限的 N 倍。Telegram 对单群约 20 条/分钟，
 * 超出返回 429；反复撞 429 是账号被风控的典型诱因。因此这里把节流状态
 * 落到存储层（D1/KV），并用「令牌桶 + 最小间隔」双重约束，宁可少发。
 *
 * 降级策略：存储不可用时退回进程内节流，而不是完全放开——安全侧优先。
 */

import {
    sendEnhancedTgNotificationDetailed,
    tgEscape,
} from '../../services/notification-service.js';
import { StorageFactory } from '../../storage-adapter.js';

const STATE_KEY = 'misub_access_notify_state_v1';

// 同一个「订阅 + 格式 + IP + UA」在此窗口内只通知一次，避免客户端重试刷屏。
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
// 两条通知之间的最小间隔，避免同一秒内多客户端同时拉取造成突发。
const MIN_INTERVAL_MS = 8 * 1000;
// 每分钟硬上限。Telegram 单群约 20 条/分钟，这里取 5 条留足安全余量。
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 5;
// 命中 429 后的默认冷却时间（Telegram 未返回 retry_after 时使用）。
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
// 单次最多记住多少个去重指纹，防止状态对象无限膨胀。
const MAX_DEDUPE_ENTRIES = 60;

// 进程内兜底状态：存储不可用、或同一 isolate 连续处理时使用。
let memoryState = null;

function createEmptyState() {
    return {
        windowStart: 0,
        windowCount: 0,
        lastSentAt: 0,
        cooldownUntil: 0,
        dedupe: {},
    };
}

function normalizeState(raw) {
    const base = createEmptyState();
    if (!raw || typeof raw !== 'object') return base;
    return {
        windowStart: Number(raw.windowStart) || 0,
        windowCount: Number(raw.windowCount) || 0,
        lastSentAt: Number(raw.lastSentAt) || 0,
        cooldownUntil: Number(raw.cooldownUntil) || 0,
        dedupe: raw.dedupe && typeof raw.dedupe === 'object' ? raw.dedupe : {},
    };
}

function pruneDedupe(state, now) {
    const entries = Object.entries(state.dedupe).filter(
        ([, timestamp]) => now - Number(timestamp) < DEDUPE_WINDOW_MS
    );
    // 超出容量时丢弃最旧的，保证状态体积可控
    entries.sort((a, b) => Number(b[1]) - Number(a[1]));
    state.dedupe = Object.fromEntries(entries.slice(0, MAX_DEDUPE_ENTRIES));
}

async function loadState(env) {
    if (env) {
        try {
            const storageType = await StorageFactory.getStorageType(env);
            const storage = StorageFactory.createAdapter(env, storageType);
            if (storage && typeof storage.get === 'function') {
                const stored = await storage.get(STATE_KEY);
                if (stored) {
                    memoryState = normalizeState(stored);
                    return memoryState;
                }
            }
        } catch (error) {
            console.warn('[AccessNotify] Failed to load throttle state, using memory:', error);
        }
    }

    if (!memoryState) memoryState = createEmptyState();
    return memoryState;
}

async function saveState(env, state) {
    memoryState = state;
    if (!env) return;
    try {
        const storageType = await StorageFactory.getStorageType(env);
        const storage = StorageFactory.createAdapter(env, storageType);
        if (storage && typeof storage.put === 'function') {
            await storage.put(STATE_KEY, state);
        }
    } catch (error) {
        // 写入失败不阻塞通知，内存状态仍能提供本 isolate 内的保护
        console.warn('[AccessNotify] Failed to persist throttle state:', error);
    }
}

/**
 * 重置节流状态（仅用于单元测试）
 */
export function resetAccessNotifyState() {
    memoryState = null;
}

/**
 * 构造访问通知正文（不含类型标题与 IP 段，那部分由 notification-service 拼装）
 */
export function buildAccessNotificationBody({
    domain,
    targetFormat,
    userAgent,
    subName,
    nodeCountText = '',
    profileExpireText = '',
}) {
    return (
        `<b>域名:</b> <code>${tgEscape(domain || 'N/A')}</code>\n` +
        `<b>请求格式:</b> <code>${tgEscape(targetFormat || 'N/A')}</code>\n` +
        `<b>客户端:</b> <code>${tgEscape(userAgent || 'Unknown')}</code>\n` +
        `<b>订阅组:</b> <code>${tgEscape(subName || 'Unknown Profile')}</code>\n` +
        `${nodeCountText}\n${profileExpireText}`
    ).replace(/\n{2,}$/, '');
}

/**
 * 判定本次是否允许发送，并就地更新状态（不负责真正的网络发送）
 *
 * @returns {'allowed'|'duplicate'|'rate_limited'|'cooldown'}
 */
export function evaluateThrottle(state, { now, dedupeKey }) {
    if (state.cooldownUntil && now < state.cooldownUntil) {
        return 'cooldown';
    }

    if (dedupeKey && state.dedupe[dedupeKey]) {
        return 'duplicate';
    }

    if (state.lastSentAt && now - state.lastSentAt < MIN_INTERVAL_MS) {
        return 'rate_limited';
    }

    if (now - state.windowStart >= RATE_WINDOW_MS) {
        state.windowStart = now;
        state.windowCount = 0;
    }
    if (state.windowCount >= RATE_LIMIT) {
        return 'rate_limited';
    }

    state.windowCount += 1;
    state.lastSentAt = now;
    if (dedupeKey) state.dedupe[dedupeKey] = now;
    pruneDedupe(state, now);
    return 'allowed';
}

/**
 * 发送「订阅被访问」通知
 *
 * @returns {Promise<'sent'|'duplicate'|'rate_limited'|'cooldown'|'not_configured'|'failed'>}
 */
export async function notifySubscriptionAccess({
    context,
    config,
    env,
    label = '🛰️ <b>订阅被访问</b>',
    clientIp = 'N/A',
    domain,
    targetFormat,
    userAgent,
    subName,
    nodeCountText,
    profileExpireText,
    dedupeKey,
}) {
    if (!config?.BotToken || !config?.ChatID) {
        return 'not_configured';
    }

    const storageEnv = env || context?.env;
    const state = await loadState(storageEnv);
    const now = Date.now();

    const verdict = evaluateThrottle(state, { now, dedupeKey });
    if (verdict !== 'allowed') {
        console.debug(`[AccessNotify] Skipped (${verdict}) for ${dedupeKey || 'anonymous'}`);
        await saveState(storageEnv, state);
        return verdict;
    }

    const additionalData = buildAccessNotificationBody({
        domain,
        targetFormat,
        userAgent,
        subName,
        nodeCountText,
        profileExpireText,
    });

    const send = async () => {
        const result = await sendEnhancedTgNotificationDetailed(
            config,
            label,
            clientIp,
            additionalData
        );

        if (result.ok) return 'sent';

        // 撞上 Telegram 限流时进入冷却期，后续请求直接跳过而不是继续硬发。
        if (result.status === 429 || result.retryAfter > 0) {
            const cooldownMs =
                result.retryAfter > 0 ? result.retryAfter * 1000 : DEFAULT_COOLDOWN_MS;
            const latest = await loadState(storageEnv);
            latest.cooldownUntil = Date.now() + cooldownMs;
            await saveState(storageEnv, latest);
            console.warn(
                `[AccessNotify] Telegram rate limited, cooling down for ${Math.round(
                    cooldownMs / 1000
                )}s`
            );
            return 'rate_limited';
        }

        console.error('[AccessNotify] Failed to send notification:', result.error);
        return 'failed';
    };

    const pending = send();
    // 发送与状态落盘都在 waitUntil 内完成，避免拖慢订阅响应
    const task = pending.then(() => saveState(storageEnv, state));
    if (typeof context?.waitUntil === 'function') {
        context.waitUntil(task);
        return 'sent';
    }

    return task.then(() => 'sent');
}

/**
 * 统一的发送前置条件判断，避免各分支各写一份
 */
export function shouldNotifyAccess({ url, shouldSkipLogging }) {
    if (url?.searchParams?.has('callback_token')) return false;
    return !shouldSkipLogging;
}
