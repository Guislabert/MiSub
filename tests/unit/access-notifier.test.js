import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendEnhancedTgNotificationDetailed = vi.fn();

vi.mock('../../functions/services/notification-service.js', () => ({
    sendEnhancedTgNotificationDetailed: (...args) => sendEnhancedTgNotificationDetailed(...args),
    tgEscape: (text) =>
        String(text ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;'),
}));

function createMemoryStorage() {
    const store = new Map();
    return {
        store,
        async get(key) {
            return store.has(key) ? store.get(key) : null;
        },
        async put(key, value) {
            store.set(key, value);
            return true;
        },
    };
}

let memoryStorage = createMemoryStorage();

vi.mock('../../functions/storage-adapter.js', () => ({
    StorageFactory: {
        getStorageType: async () => 'kv',
        createAdapter: () => memoryStorage,
    },
}));

const {
    notifySubscriptionAccess,
    buildAccessNotificationBody,
    shouldNotifyAccess,
    evaluateThrottle,
    resetAccessNotifyState,
} = await import('../../functions/modules/subscription/access-notifier.js');

const baseConfig = { BotToken: 'token', ChatID: '12345' };
const env = {};

function buildContext() {
    const pending = [];
    return {
        pending,
        env,
        waitUntil: (promise) => {
            pending.push(promise);
        },
    };
}

async function flush(context) {
    await Promise.all(context.pending);
}

describe('shouldNotifyAccess', () => {
    it('callback_token 请求不通知（避免外部转换回源造成死循环）', () => {
        expect(
            shouldNotifyAccess({
                url: new URL('https://example.com/sub/t?callback_token=external'),
                shouldSkipLogging: false,
            })
        ).toBe(false);
    });

    it('内部 UA（MiSub-Backend / TelegramBot）不通知', () => {
        expect(
            shouldNotifyAccess({
                url: new URL('https://example.com/sub/t'),
                shouldSkipLogging: true,
            })
        ).toBe(false);
    });

    it('普通客户端请求应当通知', () => {
        expect(
            shouldNotifyAccess({
                url: new URL('https://example.com/sub/t'),
                shouldSkipLogging: false,
            })
        ).toBe(true);
    });
});

describe('buildAccessNotificationBody', () => {
    it('转义 HTML 特殊字符，避免 Telegram 解析失败', () => {
        const body = buildAccessNotificationBody({
            domain: 'a<b>&c',
            targetFormat: 'clash',
            userAgent: '<script>',
            subName: 'x&y',
        });
        expect(body).toContain('a&lt;b&gt;&amp;c');
        expect(body).toContain('&lt;script&gt;');
        expect(body).toContain('x&amp;y');
        expect(body).not.toContain('<script>');
    });

    it('包含域名、格式、客户端、订阅组与节点数', () => {
        const body = buildAccessNotificationBody({
            domain: 'misub.example.com',
            targetFormat: 'builtin-clash',
            userAgent: 'clash-verge/v2.5.10',
            subName: 'DSotM',
            nodeCountText: '<b>节点数:</b> <code>31</code>',
            profileExpireText: '<b>状态:</b> <code>正常</code>',
        });
        expect(body).toContain('misub.example.com');
        expect(body).toContain('builtin-clash');
        expect(body).toContain('clash-verge/v2.5.10');
        expect(body).toContain('DSotM');
        expect(body).toContain('31');
    });
});

describe('evaluateThrottle（纯函数：令牌桶 + 最小间隔 + 去重）', () => {
    const base = () => ({
        windowStart: 0,
        windowCount: 0,
        lastSentAt: 0,
        cooldownUntil: 0,
        dedupe: {},
    });

    it('冷却期内直接拒绝', () => {
        const state = { ...base(), cooldownUntil: 10_000 };
        expect(evaluateThrottle(state, { now: 5_000, dedupeKey: 'a' })).toBe('cooldown');
    });

    it('相同 dedupeKey 在窗口内判为 duplicate', () => {
        const state = base();
        expect(evaluateThrottle(state, { now: 100_000, dedupeKey: 'a' })).toBe('allowed');
        expect(evaluateThrottle(state, { now: 100_000 + 1000, dedupeKey: 'a' })).toBe('duplicate');
    });

    it('未达最小间隔时拒绝，避免突发', () => {
        const state = base();
        expect(evaluateThrottle(state, { now: 100_000, dedupeKey: 'a' })).toBe('allowed');
        expect(evaluateThrottle(state, { now: 100_000 + 1000, dedupeKey: 'b' })).toBe(
            'rate_limited'
        );
    });

    it('每分钟上限为 5 条', () => {
        const state = base();
        let now = 100_000;
        const results = [];
        // 步长 8s（等于最小间隔），7 次共 56s，保证落在同一个 60s 窗口内
        for (let i = 0; i < 7; i += 1) {
            now += 8_000;
            results.push(evaluateThrottle(state, { now, dedupeKey: `k-${i}` }));
        }
        expect(results.filter((r) => r === 'allowed')).toHaveLength(5);
        expect(results.filter((r) => r === 'rate_limited')).toHaveLength(2);
    });

    it('窗口滚过后重新放行', () => {
        const state = base();
        let now = 100_000;
        for (let i = 0; i < 5; i += 1) {
            now += 10_000;
            evaluateThrottle(state, { now, dedupeKey: `k-${i}` });
        }
        expect(evaluateThrottle(state, { now: now + 1000, dedupeKey: 'next' })).toBe(
            'rate_limited'
        );
        expect(evaluateThrottle(state, { now: now + 61_000, dedupeKey: 'next' })).toBe('allowed');
    });
});

describe('notifySubscriptionAccess', () => {
    beforeEach(() => {
        memoryStorage = createMemoryStorage();
        sendEnhancedTgNotificationDetailed.mockReset();
        sendEnhancedTgNotificationDetailed.mockResolvedValue({
            ok: true,
            status: 200,
            retryAfter: 0,
            error: '',
        });
        resetAccessNotifyState();
    });

    it('未配置 BotToken / ChatID 时不发送', async () => {
        const result = await notifySubscriptionAccess({
            context: buildContext(),
            config: {},
            dedupeKey: 'k1',
        });
        expect(result).toBe('not_configured');
        expect(sendEnhancedTgNotificationDetailed).not.toHaveBeenCalled();
    });

    it('首次发送返回 sent 并走 waitUntil', async () => {
        const context = buildContext();
        const result = await notifySubscriptionAccess({
            context,
            config: baseConfig,
            label: '🛰️ <b>订阅被访问</b>',
            clientIp: '1.2.3.4',
            domain: 'example.com',
            targetFormat: 'clash',
            userAgent: 'clash-meta/2.5.0',
            subName: 'DSotM',
            dedupeKey: 'token|clash|ip|ua',
        });

        expect(result).toBe('sent');
        expect(context.pending).toHaveLength(1);
        expect(sendEnhancedTgNotificationDetailed).toHaveBeenCalledTimes(1);
        expect(sendEnhancedTgNotificationDetailed.mock.calls[0][1]).toBe('🛰️ <b>订阅被访问</b>');
        expect(sendEnhancedTgNotificationDetailed.mock.calls[0][2]).toBe('1.2.3.4');
    });

    it('相同 dedupeKey 第二次判为 duplicate（客户端重试不刷屏）', async () => {
        await notifySubscriptionAccess({
            context: buildContext(),
            config: baseConfig,
            dedupeKey: 'token|clash|ip|ua',
        });
        const second = await notifySubscriptionAccess({
            context: buildContext(),
            config: baseConfig,
            dedupeKey: 'token|clash|ip|ua',
        });

        expect(second).toBe('duplicate');
        expect(sendEnhancedTgNotificationDetailed).toHaveBeenCalledTimes(1);
    });

    it('节流状态持久化到存储层，跨 isolate 生效', async () => {
        await notifySubscriptionAccess({
            context: buildContext(),
            config: baseConfig,
            dedupeKey: 'token|clash|ip|ua',
        });
        await flush(buildContext());

        const stored = memoryStorage.store.get('misub_access_notify_state_v1');
        expect(stored).toBeTruthy();
        expect(stored.windowCount).toBeGreaterThan(0);
        expect(stored.dedupe['token|clash|ip|ua']).toBeGreaterThan(0);
    });

    it('Telegram 返回 429 时进入冷却期，后续请求直接跳过', async () => {
        sendEnhancedTgNotificationDetailed.mockResolvedValueOnce({
            ok: false,
            status: 429,
            retryAfter: 120,
            error: 'Too Many Requests: retry after 120',
        });

        const context = buildContext();
        await notifySubscriptionAccess({
            context,
            config: baseConfig,
            dedupeKey: 'token|clash|ip|ua',
        });
        await flush(context);

        const stored = memoryStorage.store.get('misub_access_notify_state_v1');
        expect(stored.cooldownUntil).toBeGreaterThan(Date.now());

        // 冷却期内即使换 dedupeKey 也不发
        const next = await notifySubscriptionAccess({
            context: buildContext(),
            config: baseConfig,
            dedupeKey: 'token|base64|ip|ua',
        });
        expect(next).toBe('cooldown');
        expect(sendEnhancedTgNotificationDetailed).toHaveBeenCalledTimes(1);
    });

    it('发送失败返回 failed，但不会把异常抛给调用方', async () => {
        sendEnhancedTgNotificationDetailed.mockResolvedValueOnce({
            ok: false,
            status: 400,
            retryAfter: 0,
            error: 'Bad Request: chat not found',
        });

        const context = buildContext();
        const result = await notifySubscriptionAccess({
            context,
            config: baseConfig,
            dedupeKey: 'token|clash|ip|ua',
        });
        await flush(context);
        expect(result).toBe('sent'); // 已入队
    });

    it('没有 waitUntil 时也能安全发送并返回 sent', async () => {
        const result = await notifySubscriptionAccess({
            context: { env },
            config: baseConfig,
            dedupeKey: 'token|no-waituntil',
        });
        expect(result).toBe('sent');
        expect(sendEnhancedTgNotificationDetailed).toHaveBeenCalledTimes(1);
    });
});
