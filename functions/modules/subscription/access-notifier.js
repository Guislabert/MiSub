/**
 * 订阅访问的 Telegram 通知（统一出口 + 节流）
 *
 * 背景：访问通知此前分散在 main-handler 的多个分支里各写一份，导致
 * `target=nodes`、未知 target 的兜底 base64、以及本地渲染 clash-yaml-profile
 * 这几条 return 路径完全没有通知；第三方转换分支还被 `enableAccessLog`
 * 错误地门控。这里把构造消息、节流、发送收敛到一处。
 *
 * 节流目的：Telegram 对单群有约 20 条/分钟的发送上限，超限后 API 返回 429，
 * 原来的实现只打一行 console.error，表现为「偶发漏通知」。同时高频推送
 * 也容易触发风控。
 */

import { sendEnhancedTgNotification, tgEscape } from '../../services/notification-service.js';

// 同一个「订阅 + 来源 IP + 输出格式」在此窗口内只通知一次，避免客户端重试刷屏。
const DEDUPE_WINDOW_MS = 30 * 1000;
// 单个 isolate 的全局发送上限，给 Telegram 的每分钟限额留出余量。
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 8;

let rateWindowStart = 0;
let rateWindowCount = 0;
const recentNotifications = new Map();

function pruneRecent(now) {
    for (const [key, timestamp] of recentNotifications) {
        if (now - timestamp >= DEDUPE_WINDOW_MS) {
            recentNotifications.delete(key);
        }
    }
}

/**
 * 重置节流状态（仅用于单元测试）
 */
export function resetAccessNotifyState() {
    rateWindowStart = 0;
    rateWindowCount = 0;
    recentNotifications.clear();
}

function takeRateLimitSlot(now) {
    if (now - rateWindowStart >= RATE_WINDOW_MS) {
        rateWindowStart = now;
        rateWindowCount = 0;
    }
    if (rateWindowCount >= RATE_LIMIT) return false;
    rateWindowCount += 1;
    return true;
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
 * 发送「订阅被访问」通知
 *
 * @returns {'sent'|'duplicate'|'rate_limited'|'not_configured'} 处理结果，便于调用方与测试断言
 */
export function notifySubscriptionAccess({
    context,
    config,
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

    const now = Date.now();
    pruneRecent(now);

    const key = dedupeKey || `${subName || ''}|${clientIp}|${targetFormat || ''}`;
    if (recentNotifications.has(key)) {
        console.debug(`[AccessNotify] Suppressed duplicate notification for ${key}`);
        return 'duplicate';
    }

    if (!takeRateLimitSlot(now)) {
        console.warn('[AccessNotify] Rate limit reached, skipping notification to protect the bot');
        return 'rate_limited';
    }

    recentNotifications.set(key, now);

    const additionalData = buildAccessNotificationBody({
        domain,
        targetFormat,
        userAgent,
        subName,
        nodeCountText,
        profileExpireText,
    });

    const send = () => sendEnhancedTgNotification(config, label, clientIp, additionalData);
    if (typeof context?.waitUntil === 'function') {
        context.waitUntil(send());
    } else {
        send().catch((error) => console.error('[AccessNotify] Failed to send:', error));
    }

    return 'sent';
}

/**
 * 统一的发送前置条件判断，避免各分支各写一份
 */
export function shouldNotifyAccess({ url, shouldSkipLogging }) {
    if (url?.searchParams?.has('callback_token')) return false;
    return !shouldSkipLogging;
}
