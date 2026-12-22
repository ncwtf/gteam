import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import http from 'node:http';
import { Window } from 'happy-dom';

// 在 happy-dom 里真正渲染「重新登录到 xxx」卡片，验证「忘记密码？」入口、预填和重置后回到登录表单。
const win = new Window({ url: 'http://localhost/' });
for (const k of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLInputElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'getComputedStyle']) {
  try { (globalThis as any)[k] = (win as any)[k]; } catch { /* ignore */ }
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const calls: Array<{ path: string; body: any }> = [];
let server: http.Server;
let base = '';

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      calls.push({ path: req.url || '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/auth/forgot-password') {
        res.end(JSON.stringify({ success: true, data: { cooldownSeconds: 60, message: '如果该邮箱已注册，我们已发送 6 位验证码，请查收邮件。' } }));
      } else {
        res.end(JSON.stringify({ success: true, data: {} }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  base = 'http://127.0.0.1:' + addr.port;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, label: string, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error('等待超时：' + label);
}

async function mount(connection: Record<string, unknown>) {
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { default: ReconnectPrompt } = await import('../src/components/ReconnectPrompt.tsx');
  const { useStore } = await import('../src/store.ts');
  useStore.setState({ connections: [connection as any], activeConnectionId: connection.id as string });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(ReconnectPrompt as any, { connection })); });
  const button = (text: string) =>
    ([...host.querySelectorAll('button')] as HTMLElement[]).find((b) => (b.textContent || '').trim() === text);
  const setValue = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor((win as any).HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, value);
      input.dispatchEvent(new (win as any).Event('input', { bubbles: true }));
    });
  };
  return {
    host,
    act,
    button,
    setValue,
    unmount: async () => { await act(async () => { root.unmount(); }); host.remove(); }
  };
}

test('「重新登录到 xxx」卡片的密码栏有「忘记密码？」，点击后进入重置表单并预填当前服务器地址和邮箱', async () => {
  const ui = await mount({
    id: 'c1', serverUrl: base, teamName: '苏商E家', token: 'tok', userId: 'u1', userName: '张三',
    email: 'zhangsan@example.com', isActive: true, joinedAt: new Date()
  });
  try {
    assert.match(ui.host.textContent || '', /重新登录到 苏商E家/);
    const forgot = ui.button('忘记密码？');
    assert.ok(forgot, '重新登录卡片应显示「忘记密码？」');
    await ui.act(async () => { forgot!.click(); });
    assert.match(ui.host.textContent || '', /重置密码/);
    const server = ui.host.querySelector('#relogin-reset-server') as HTMLInputElement;
    const email = ui.host.querySelector('#relogin-reset-email') as HTMLInputElement;
    assert.equal(server.value, base);
    assert.equal(email.value, 'zhangsan@example.com');
    assert.ok(ui.button('发送验证码'));
    assert.ok(ui.button('返回登录'));
  } finally {
    await ui.unmount();
  }
});

test('重新登录卡片：发送验证码 → 提交 6 位验证码重置 → 回到重新登录表单，提示「密码已重置」且密码框已清空', async () => {
  calls.length = 0;
  const ui = await mount({
    id: 'c2', serverUrl: base, teamName: '苏商E家', token: 'tok', userId: 'u1', userName: '张三',
    email: 'zhangsan@example.com', isActive: true, joinedAt: new Date()
  });
  try {
    await ui.setValue(ui.host.querySelector('#relogin-password') as HTMLInputElement, 'old-password');
    await ui.act(async () => { ui.button('忘记密码？')!.click(); });
    await ui.act(async () => { ui.button('发送验证码')!.click(); });
    await waitFor(() => calls.some((c) => c.path === '/api/auth/forgot-password'), '发送验证码请求');
    assert.equal(calls.find((c) => c.path === '/api/auth/forgot-password')!.body.email, 'zhangsan@example.com');
    await waitFor(() => /已发送 6 位验证码/.test(ui.host.textContent || ''), '发送成功提示');

    await ui.setValue(ui.host.querySelector('#relogin-reset-code') as HTMLInputElement, '12a3456');
    assert.equal((ui.host.querySelector('#relogin-reset-code') as HTMLInputElement).value, '123456');
    await ui.setValue(ui.host.querySelector('#relogin-reset-new-password') as HTMLInputElement, 'new-password-1');
    await ui.setValue(ui.host.querySelector('#relogin-reset-confirm-password') as HTMLInputElement, 'new-password-1');
    const form = ui.host.querySelector('form') as HTMLFormElement;
    await ui.act(async () => { form.dispatchEvent(new (win as any).Event('submit', { bubbles: true, cancelable: true })); });
    await waitFor(() => calls.some((c) => c.path === '/api/auth/reset-password'), '重置密码请求');
    const reset = calls.find((c) => c.path === '/api/auth/reset-password')!.body;
    assert.deepEqual(reset, { email: 'zhangsan@example.com', code: '123456', newPassword: 'new-password-1' });

    await waitFor(() => Boolean(ui.host.querySelector('#relogin-password')), '回到重新登录表单');
    assert.match(ui.host.textContent || '', /重新登录到 苏商E家/);
    assert.match(ui.host.textContent || '', /密码已重置，请使用新密码登录。/);
    assert.equal((ui.host.querySelector('#relogin-password') as HTMLInputElement).value, '');
    assert.equal((ui.host.querySelector('#relogin-email') as HTMLInputElement).value, 'zhangsan@example.com');
    assert.ok(ui.button('忘记密码？'));
  } finally {
    await ui.unmount();
  }
});

test('重新登录卡片：重置表单点「返回登录」回到重新登录表单，不改动已填邮箱', async () => {
  const ui = await mount({
    id: 'c3', serverUrl: base, teamName: 'T', token: 'tok', userId: 'u1', userName: '李四',
    email: 'lisi@example.com', isActive: true, joinedAt: new Date()
  });
  try {
    await ui.act(async () => { ui.button('忘记密码？')!.click(); });
    await ui.act(async () => { ui.button('返回登录')!.click(); });
    assert.match(ui.host.textContent || '', /重新登录到 T/);
    assert.equal((ui.host.querySelector('#relogin-email') as HTMLInputElement).value, 'lisi@example.com');
  } finally {
    await ui.unmount();
  }
});
