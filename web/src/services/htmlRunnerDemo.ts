/** 开发者选项内置的 HTML 入口默认示例：持续分配 Float64Array，用于验证 100MB 内存限制提示 */
export const HTML_RUNNER_MEMORY_DEMO = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>高内存占用演示</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0f172a;
      color: #e2e8f0;
      font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif;
    }
    .panel {
      width: min(560px, 92vw);
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 16px;
      padding: 24px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    }
    h1 { margin: 0 0 12px; font-size: 20px; }
    p { margin: 0 0 18px; font-size: 14px; line-height: 1.7; color: #94a3b8; }
    .stats {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-bottom: 18px;
    }
    .stat {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 10px 12px;
    }
    .stat span { display: block; font-size: 12px; color: #64748b; }
    .stat strong { font-size: 18px; color: #818cf8; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    button {
      flex: 1;
      min-width: 140px;
      padding: 11px 16px;
      font-size: 14px;
      font-weight: 600;
      border-radius: 10px;
      border: 1px solid transparent;
      cursor: pointer;
    }
    .primary { background: #4f46e5; color: #fff; }
    .ghost { background: transparent; color: #e2e8f0; border-color: #334155; }
    .warn { background: #b91c1c; color: #fff; }
    .log {
      margin-top: 16px;
      max-height: 160px;
      overflow: auto;
      font-size: 12px;
      line-height: 1.6;
      color: #94a3b8;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 10px 12px;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <div class="panel">
    <h1>高内存占用演示</h1>
    <p>
      点击「开始占用」后，脚本会持续创建大数组并保留引用，浏览器内存会不断上升。
      点击「释放内存」会清空引用，方便观察内存回落。
    </p>

    <div class="stats">
      <div class="stat">
        <span>保留的数组数量</span>
        <strong id="count">0</strong>
      </div>
      <div class="stat">
        <span>累计分配（约）</span>
        <strong id="allocated">0 MB</strong>
      </div>
    </div>

    <div class="actions">
      <button class="primary" id="startBtn">开始占用</button>
      <button class="warn" id="stopBtn">停止分配</button>
      <button class="ghost" id="releaseBtn">释放内存</button>
    </div>

    <div class="log" id="log">等待开始…</div>
  </div>

  <script>
    // 用一个大数组模拟占用：每个元素是长度为 1,000,000 的 Float64Array
    // 每个 Float64Array 约 8MB
    const CHUNK_SIZE = 1_000_000;        // 1,000,000 个 64 位浮点数
    const CHUNK_BYTES = CHUNK_SIZE * 8;  // ≈ 8MB

    const chunks = [];                   // 保留引用，防止被 GC
    let timer = null;
    let totalChunks = 0;

    const countEl = document.getElementById('count');
    const allocatedEl = document.getElementById('allocated');
    const logEl = document.getElementById('log');
    const startBtn = document.getElementById('startBtn');
    const stopBtn = document.getElementById('stopBtn');
    const releaseBtn = document.getElementById('releaseBtn');

    function log(msg) {
      logEl.textContent = \`[\${new Date().toLocaleTimeString()}] \${msg}\\n\` + logEl.textContent;
      // 只保留最近 200 行日志
      const lines = logEl.textContent.split('\\n');
      if (lines.length > 200) {
        logEl.textContent = lines.slice(0, 200).join('\\n');
      }
    }

    function updateStats() {
      countEl.textContent = chunks.length;
      allocatedEl.textContent = \`\${(totalChunks * CHUNK_BYTES / (1024 * 1024)).toFixed(1)} MB\`;
    }

    function allocateOnce() {
      // 分配一个 8MB 的数组，并写入数据防止被优化掉
      const arr = new Float64Array(CHUNK_SIZE);
      for (let i = 0; i < CHUNK_SIZE; i++) {
        arr[i] = i * 0.5;
      }
      chunks.push(arr);
      totalChunks++;
      updateStats();
    }

    startBtn.addEventListener('click', () => {
      if (timer) return;
      log('开始持续分配内存…');
      // 每 150ms 分配一个约 8MB 的数组，持续占用
      timer = setInterval(() => {
        allocateOnce();
        log(\`已分配 \${chunks.length} 个数组，约 \${(chunks.length * CHUNK_BYTES / (1024 * 1024)).toFixed(1)} MB\`);
      }, 150);
    });

    stopBtn.addEventListener('click', () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      log('已停止分配，但已分配的内存仍被保留。');
    });

    releaseBtn.addEventListener('click', () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      chunks.length = 0;        // 清空引用，允许 GC 回收
      totalChunks = 0;
      updateStats();
      log('已清空引用，等待浏览器垃圾回收…');
    });

    // 页面关闭前自动释放，避免残留
    window.addEventListener('beforeunload', () => {
      if (timer) clearInterval(timer);
      chunks.length = 0;
    });
  </script>
</body>
</html>
`
