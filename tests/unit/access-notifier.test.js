import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendEnhancedTgNotification = vi.fn();

vi.mock('../../functions/services/notification-service.js', () => ({
    sendEnhancedTgNotification: (...args) => sendEnhancedTgNotification(...args),
    tgEscape: (text) =>
        String(text ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;'),
}));

const {
    notifySubscriptionAccess,
    buildAccessNotificationBody,
    shouldNotifyAccess,
    resetAccessNotifyState,
} = await import('../../functions/modules/subscription/access-notifier.js');

const baseConfig = { BotToken: 'token', ChatID: '12345' };

function buildContext() {
    const pending = [];
    return {
        pending,
        waitUntil: (promise) => {
            pending.push(promise);
        },
    };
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

describe('notifySubscriptionAccess', () => {
    beforeEach(() => {
        sendEnhancedTgNotification.mockReset();
        sendEnhancedTgNotification.mockResolvedValue(true);
        resetAccessNotifyState();
    });

    it('未配置 BotToken / ChatID 时不发送', () => {
        const result = notifySubscriptionAccess({
            context: buildContext(),
            config: {},
            dedupeKey: 'k1',
        });
        expect(result).toBe('not_configured');
        expect(sendEnhancedTgNotification).not.toHaveBeenCalled();
    });

    it('首次发送走 waitUntil 并返回 sent', () => {
        const context = buildContext();
        const result = notifySubscriptionAccess({
            context,
            config: baseConfig,
            label: '🛰️ <b>订阅被访问</b>',
            clientIp: '1.2.3.4',
            domain: 'example.com',
            targetFormat: 'clash',
            userAgent: 'clash-meta/2.5.0',
            subName: 'DSotM',
            dedupeKey: 'token|clash',
        });

        expect(result).toBe('sent');
        expect(context.pending).toHaveLength(1);
        expect(sendEnhancedTgNotification).toHaveBeenCalledTimes(1);
        expect(sendEnhancedTgNotification.mock.calls[0][1]).toBe('🛰️ <b>订阅被访问</b>');
        expect(sendEnhancedTgNotification.mock.calls[0][2]).toBe('1.2.3.4');
    });

    it('相同 dedupeKey 在窗口内只发一次（客户端重试不刷屏）', () => {
        const config = baseConfig;
        const first = notifySubscriptionAccess({
            context: buildContext(),
            config,
            dedupeKey: 'token|clash',
        });
        const second = notifySubscriptionAccess({
            context: buildContext(),
            config,
            dedupeKey: 'token|clash',
        });

        expect(first).toBe('sent');
        expect(second).toBe('duplicate');
        expect(sendEnhancedTgNotification).toHaveBeenCalledTimes(1);
    });

    it('不同 dedupeKey 分别发送', () => {
        notifySubscriptionAccess({
            context: buildContext(),
            config: baseConfig,
            dedupeKey: 'token|clash',
        });
        notifySubscriptionAccess({
            context: buildContext(),
            config: baseConfig,
            dedupeKey: 'token|base64',
        });
        expect(sendEnhancedTgNotification).toHaveBeenCalledTimes(2);
    });

    it('超过每分钟上限后返回 rate_limited，保护 Bot 不被 Telegram 限流', () => {
        const results = [];
        for (let i = 0; i < 10; i += 1) {
            results.push(
                notifySubscriptionAccess({
                    context: buildContext(),
                    config: baseConfig,
                    dedupeKey: `token|fmt-${i}`,
                })
            );
        }

        expect(results.slice(0, 8).every((r) => r === 'sent')).toBe(true);
        expect(results.slice(8)).toEqual(['rate_limited', 'rate_limited']);
        expect(sendEnhancedTgNotification).toHaveBeenCalledTimes(8);
    });

    it('没有 waitUntil 时也能安全发送（不抛异常）', () => {
        expect(() =>
            notifySubscriptionAccess({
                context: {},
                config: baseConfig,
                dedupeKey: 'token|no-waituntil',
            })
        ).not.toThrow();
        expect(sendEnhancedTgNotification).toHaveBeenCalledTimes(1);
    });
});
