import {defineConfig} from 'vite';
import {formalGatewayPlugin} from './server/formal-dispatch-gateway.mjs';
import {harnessGatewayPlugin} from './server/harness-gateway.mjs';

// Node dependencies may be shared through a junction (the start-fresh E2E does
// this), so the optimized-deps cache must not live in the shared node_modules.
// start-fresh points this at its own data directory; a normal `start-office`
// leaves it unset and keeps Vite's default node_modules/.vite.
const viteCacheDir = String(process.env.OFFICE_VITE_CACHE_DIR || '').trim();

// These server-only variables deliberately have NO VITE_ prefix.
export default defineConfig({
  ...(viteCacheDir ? {cacheDir: viteCacheDir} : {}),
  // The office checkout may be reached through a junction; Vite dev resolves the
  // real path, which then sits outside the served root and every module fails
  // to load. Keeping symlinks as written serves the files under the configured
  // root. `vite build` is unaffected.
  resolve: {preserveSymlinks: true},
  plugins: [formalGatewayPlugin({
    upstream: process.env.OFFICE_FORMAL_UPSTREAM,
    tokenFile: process.env.OFFICE_FORMAL_TOKEN_FILE,
    adminTokenFile: process.env.OFFICE_FORMAL_ADMIN_TOKEN_FILE,
    memberTokenFile: process.env.OFFICE_FORMAL_MEMBER_TOKEN_FILE,
    memberId: process.env.OFFICE_FORMAL_MEMBER_ID,
    project: process.env.OFFICE_FORMAL_PROJECT,
    group: process.env.OFFICE_FORMAL_GROUP,
  }), harnessGatewayPlugin()],
  server: {
    host: '127.0.0.1',
    // 端口必须写在这里，否则 vite 用它的默认 5173 —— 而脚本、README 里都说
    // 4174，人按文档的地址打不开（这台机器上实测过）。OFFICE_PORT 留给人改。
    port: Number(process.env.OFFICE_PORT || 4174),
  },
  preview: { host: '127.0.0.1', port: Number(process.env.OFFICE_PORT || 4174) },
  build: {
    target: 'esnext',
    // 独立页面有四个：办公室本体、与管理员的私聊、各窗口说了什么、运行观测。
    rollupOptions: {
      input: { main: 'index.html', direct: 'direct.html', outputs: 'outputs.html', observe: 'observe.html' },
    },
  },
});
