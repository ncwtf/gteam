import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import http from 'node:http';
import { Window } from 'happy-dom';

// 在 happy-dom 里真正渲染「成员设置」面板，验证按钮可见性和提升 / 取消后的权限变化。
const win = new Window({ url: 'http://localhost/' });
for (const k of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'getComputedStyle']) {
  try { (globalThis as any)[k] = (win as any)[k]; } catch { /* ignore */ }
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ids = {
  team: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  member: '33333333-3333-4333-8333-333333333333'
};

// 模拟服务端：成员的管理员身份存在 members 里，team-info 按「当前登录用户」返回 isAdmin。
const state = {
  me: ids.admin,
  members: [
    { userId: ids.admin, name: '管理员甲', role: '后端', isAdmin: true, kind: 'human' },
    { userId: ids.member, name: '成员乙', role: '前端', isAdmin: false, kind: 'human' }
  ],
  puts: [] as Array<{ path: string; body: any }>,
  teamMembersStatus: 200
};

let server: http.Server;
let base = '';

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://x');
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && url.pathname === `/api/teams/${ids.team}/members`) {
        if (state.teamMembersStatus !== 200) return send(state.teamMembersStatus, { success: false, error: 'not found' });
        return send(200, { success: true, data: state.members });
      }
      if (req.method === 'GET' && url.pathname === '/api/auth/team-info') {
        const me = state.members.find((m) => m.userId === state.me);
        return send(200, { success: true, data: { id: ids.team, name: 'T', isAdmin: Boolean(me?.isAdmin) } });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/agents')) {
        return send(200, { success: true, data: [] });
      }
      const m = url.pathname.match(/^\/api\/teams\/([^/]+)\/members\/([^/]+)\/admin$/);
      if (req.method === 'PUT' && m) {
        const body = JSON.parse(raw || '{}');
        state.puts.push({ path: url.pathname, body });
        const target = state.members.find((x) => x.userId === m[2]);
        if (target) target.isAdmin = Boolean(body.isAdmin);
        return send(200, { success: true, data: { isAdmin: body.isAdmin, changed: true } });
      }
      return send(404, { success: false, error: `no route ${req.method} ${url.pathname}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// 假的 WebSocket：让 store.connectWebSocket 真正走 onmessage 分支，验证事件 → 刷新权限的接线。
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) { FakeWebSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.onclose?.(); }
  receive(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}
(globalThis as any).WebSocket = FakeWebSocket;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, label: string, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error(`等待超时：${label}`);
}

async function mount(isAdmin: boolean, me: string) {
  state.me = me;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { default: Panel } = await import('../src/components/TeamMembersPanel.tsx');
  const { useStore } = await import('../src/store.ts');
  const connection = {
    id: 'conn-1', serverUrl: base, teamName: 'T', token: 'tok', userId: me, userName: 'me',
    isActive: true, joinedAt: new Date(), teamId: ids.team, isAdmin
  };
  useStore.setState({ connections: [connection as any], activeConnectionId: 'conn-1' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  // 和 SettingsView 一样：面板拿到的是 store 里的连接，store 更新后重新渲染
  function Host() {
    const conn = useStore((s: any) => s.connections.find((c: any) => c.id === 'conn-1'));
    return React.createElement(Panel as any, { connection: conn });
  }
  await act(async () => { root.render(React.createElement(Host)); });
  return {
    host,
    act,
    buttons: () => [...host.querySelectorAll('[data-testid^="admin-toggle-"]')] as HTMLElement[],
    unmount: async () => { await act(async () => { root.unmount(); }); host.remove(); }
  };
}

function reset() {
  state.members[0].isAdmin = true;
  state.members[1].isAdmin = false;
  state.puts = [];
  state.teamMembersStatus = 200;
}

test('界面可见性：管理员在「成员设置」看到「设为管理员 / 取消管理员」按钮（团队没有项目组也能看到）', async () => {
  reset();
  const ui = await mount(true, ids.admin);
  try {
    await waitFor(() => ui.buttons().length === 2, '管理员看到两个按钮');
    const labels = ui.buttons().map((b) => `${b.getAttribute('data-testid')}=${b.textContent}`);
    assert.ok(labels.includes(`admin-toggle-${ids.member}=设为管理员`), labels.join(','));
    assert.ok(labels.includes(`admin-toggle-${ids.admin}=取消管理员`), labels.join(','));
  } finally {
    await ui.unmount();
  }
});

test('界面可见性：普通成员看不到任何「设为管理员 / 取消管理员」按钮', async () => {
  reset();
  const ui = await mount(false, ids.member);
  try {
    await waitFor(() => ui.host.textContent!.includes('成员乙'), '成员列表加载');
    assert.equal(ui.buttons().length, 0);
  } finally {
    await ui.unmount();
  }
});

test('提升：管理员点「设为管理员」→ PUT isAdmin=true；成员列表刷新后变成「取消管理员」', async () => {
  reset();
  const ui = await mount(true, ids.admin);
  try {
    await waitFor(() => ui.buttons().length === 2, '按钮出现');
    const btn = ui.host.querySelector(`[data-testid="admin-toggle-${ids.member}"]`) as HTMLElement;
    await ui.act(async () => { btn.click(); });
    await waitFor(() => state.puts.length === 1, 'PUT 发出');
    assert.equal(state.puts[0].path, `/api/teams/${ids.team}/members/${ids.member}/admin`);
    assert.deepEqual(state.puts[0].body, { isAdmin: true });
    await waitFor(
      () => ui.host.querySelector(`[data-testid="admin-toggle-${ids.member}"]`)?.textContent === '取消管理员',
      '按钮变成取消管理员'
    );
    assert.match(ui.host.textContent || '', /已把「成员乙」设为管理员/);
  } finally {
    await ui.unmount();
  }
});

async function connectWs() {
  const { useStore } = await import('../src/store.ts');
  useStore.getState().disconnectWebSocket('conn-1');
  const before = FakeWebSocket.instances.length;
  useStore.getState().connectWebSocket('conn-1');
  const ws = FakeWebSocket.instances[before];
  ws.onopen?.();
  ws.receive({ type: 'auth_success' });
  await sleep(50);
  return ws;
}

test('实时：被提升的普通成员收到 team:updated(reason=member-admin) 后，不用重新登录就出现管理员界面', async () => {
  reset();
  const ui = await mount(false, ids.member);
  try {
    const ws = await connectWs();
    await waitFor(() => ui.host.textContent!.includes('成员乙'), '成员列表加载');
    assert.equal(ui.buttons().length, 0);
    assert.match(ui.host.textContent || '', /仅团队管理员可修改/);

    // 别的 team:updated（改名）不会误触发权限刷新
    state.members[1].isAdmin = true;
    ws.receive({ type: 'team:updated', teamId: ids.team, payload: { id: ids.team, name: 'T2' } });
    await sleep(150);
    assert.equal(ui.buttons().length, 0);

    // 服务端把乙提升为管理员，并向团队广播 team:updated(reason=member-admin)
    await ui.act(async () => {
      ws.receive({ type: 'team:updated', teamId: ids.team, payload: { reason: 'member-admin', userId: ids.member, isAdmin: true } });
    });
    await waitFor(() => ui.buttons().length === 2, '提升后出现管理员按钮');
    const { useStore } = await import('../src/store.ts');
    assert.equal(useStore.getState().connections.find((c: any) => c.id === 'conn-1')!.isAdmin, true);
    assert.doesNotMatch(ui.host.textContent || '', /仅团队管理员可修改/);
  } finally {
    await ui.unmount();
  }
});

test('实时：管理员被别人取消后收到事件，管理员按钮和改团队名表单消失', async () => {
  reset();
  state.members[1].isAdmin = true;
  const ui = await mount(true, ids.admin);
  try {
    const ws = await connectWs();
    await waitFor(() => ui.buttons().length === 2, '按钮出现');
    state.members[0].isAdmin = false;
    await ui.act(async () => {
      ws.receive({ type: 'team:updated', teamId: ids.team, payload: { reason: 'member-admin', userId: ids.admin, isAdmin: false } });
    });
    await waitFor(() => (ui.host.textContent || '').includes('仅团队管理员可修改'), '取消后管理员界面消失');
    await waitFor(() => !(ui.host.textContent || '').includes('加载成员'), '列表加载完');
    assert.equal(ui.buttons().length, 0);
    const { useStore } = await import('../src/store.ts');
    assert.equal(useStore.getState().connections.find((c: any) => c.id === 'conn-1')!.isAdmin, false);
    assert.match(ui.host.textContent || '', /仅团队管理员可修改/);
  } finally {
    await ui.unmount();
  }
});

test('实时：断线期间被提升，重连认证成功后以服务端为准刷新权限', async () => {
  reset();
  const ui = await mount(false, ids.member);
  try {
    const ws = await connectWs();
    await waitFor(() => ui.host.textContent!.includes('成员乙'), '成员列表加载');
    assert.equal(ui.buttons().length, 0);
    state.members[1].isAdmin = true; // 断线期间被提升，事件没收到
    await ui.act(async () => { ws.receive({ type: 'auth_success' }); });
    await waitFor(() => ui.buttons().length === 2, '重连后出现管理员按钮');
  } finally {
    await ui.unmount();
  }
});

test('其他管理员改了别人：已打开的成员列表收到事件后刷新「取消管理员」按钮', async () => {
  reset();
  const ui = await mount(true, ids.admin);
  try {
    const ws = await connectWs();
    await waitFor(() => ui.buttons().length === 2, '按钮出现');
    state.members[1].isAdmin = true;
    await ui.act(async () => {
      ws.receive({ type: 'team:updated', teamId: ids.team, payload: { reason: 'member-admin', userId: ids.member, isAdmin: true } });
    });
    await waitFor(
      () => ui.host.querySelector(`[data-testid="admin-toggle-${ids.member}"]`)?.textContent === '取消管理员',
      '列表刷新'
    );
  } finally {
    await ui.unmount();
  }
});

test('自己取消自己的管理员：本机立刻刷新，按钮消失', async () => {
  reset();
  state.members[1].isAdmin = true;
  const ui = await mount(true, ids.admin);
  try {
    await waitFor(() => ui.buttons().length === 2, '按钮出现');
    const btn = ui.host.querySelector(`[data-testid="admin-toggle-${ids.admin}"]`) as HTMLElement;
    await ui.act(async () => { btn.click(); });
    await waitFor(() => state.puts.length === 1, 'PUT 发出');
    assert.deepEqual(state.puts[0].body, { isAdmin: false });
    await waitFor(() => ui.buttons().length === 0, '自己取消后按钮消失');
  } finally {
    await ui.unmount();
  }
});

test('旧服务端没有团队成员接口（404）且没有项目组：列表为空，不报错', async () => {
  reset();
  state.teamMembersStatus = 404;
  const ui = await mount(true, ids.admin);
  try {
    await sleep(300);
    assert.equal(ui.buttons().length, 0);
    assert.doesNotMatch(ui.host.textContent || '', /加载成员失败/);
  } finally {
    await ui.unmount();
  }
});
