import { describe, expect, it, vi } from 'vitest';

const notifySubscriptionAccess = vi.fn(() => 'sent');

vi.mock('../../functions/modules/subscription/access-notifier.js', async () => {
    const actual = await vi.importActual('../../functions/modules/subscription/access-notifier.js');
    return {
        ...actual,
        notifySubscriptionAccess: (...args) => notifySubscriptionAccess(...args),
    };
});

const { shouldNotifyAccess } =
    await import('../../functions/modules/subscription/access-notifier.js');

describe('访问通知覆盖所有返回路径', () => {
    // main-handler 里有 6 个 return 点，历史上有 3 个完全漏发：
    // target=nodes、未知 target 的兜底 base64、本地 clash-yaml-profile 渲染。
    // 这里断言统一出口的调用前置条件，避免再次出现分支各自实现。
    it('节点导出、兜底 base64、本地模板三条历史漏发路径都应满足通知条件', () => {
        for (const query of ['?target=nodes', '?target=mixed', '']) {
            expect(
                shouldNotifyAccess({
                    url: new URL(`https://example.com/sub/token${query}`),
                    shouldSkipLogging: false,
                }),
                `${query || '(无参数)'} 应触发访问通知`
            ).toBe(true);
        }
    });

    it('外部转换回源（callback_token）必须跳过，否则会形成通知死循环', () => {
        expect(
            shouldNotifyAccess({
                url: new URL('https://example.com/sub/token?callback_token=external'),
                shouldSkipLogging: false,
            })
        ).toBe(false);
    });

    it('内部 UA 必须跳过，避免自身请求刷屏', () => {
        expect(
            shouldNotifyAccess({
                url: new URL('https://example.com/sub/token'),
                shouldSkipLogging: true,
            })
        ).toBe(false);
    });
});
