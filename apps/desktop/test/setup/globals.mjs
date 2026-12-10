// Node 18 没有的浏览器全局（桌面端运行在 WebView 里是有的）。仅测试用，不进产物。
// - crypto：Node 19 起才默认挂在 globalThis 上
// - CustomEvent：Node 19 起才有
import { webcrypto } from 'node:crypto';

if (typeof globalThis.crypto === 'undefined') {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true, writable: true });
}

if (typeof globalThis.CustomEvent === 'undefined') {
  globalThis.CustomEvent = class CustomEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.detail = init.detail ?? null;
    }
  };
}
