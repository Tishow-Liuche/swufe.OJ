import { createPinia } from 'pinia';
import { createApp } from 'vue';
import { expect, it, vi } from 'vitest';
import api, { refreshClient } from './api/client';

it('can retry an interrupted first navigation and render the original protected URL', async () => {
  const deepLink = '/check-in?from=dashboard#today';
  window.history.replaceState(null, '', deepLink);
  // createWebHistory reads the current URL when the router module is evaluated.
  const { default: router } = await import('./router');
  const { default: App } = await import('./App.vue');
  let failRefresh!: (error: unknown) => void;
  const firstRefresh = new Promise<never>((_, reject) => { failRefresh = reject; });
  const refresh = vi.spyOn(refreshClient, 'post')
    .mockReturnValueOnce(firstRefresh)
    .mockResolvedValue({ data: { accessToken: 'restored-token' } });
  const get = vi.spyOn(api, 'get').mockImplementation(async url => ({
    data: url === '/api/user/profile' ? { id: 'student', username: 'student', role: 'STUDENT' } : {},
  }));

  const host = document.createElement('div');
  const app = createApp(App).use(createPinia()).use(router);
  app.mount(host);
  try {
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(host.querySelector('main')?.textContent).toContain('正在加载');

    failRefresh({ response: { status: 429 } });
    const retry = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll('main button')).find(el => el.textContent?.includes('重试'));
      expect(button).toBeDefined();
      return button as HTMLButtonElement;
    });
    expect(get).not.toHaveBeenCalledWith('/api/learning/check-in');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(deepLink);

    retry.click();
    await vi.waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('今日签到'));
    expect(get).toHaveBeenCalledWith('/api/user/profile');
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(router.currentRoute.value.fullPath).toBe(deepLink);
  } finally {
    app.unmount();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  }
});
