/** 开发者选项内置的沙箱能力调用示例：剪贴板、下载、音频、媒体、外链、分享与本地存储 */
export const HTML_RUNNER_CAPABILITIES_DEMO = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>沙箱能力调用演示</title>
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
      width: min(680px, 94vw);
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 16px;
      padding: 22px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      margin: 18px 0;
    }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0 0 16px; font-size: 13px; line-height: 1.7; color: #94a3b8; }
    .section { margin-top: 16px; }
    .section-title { margin-bottom: 8px; font-size: 12px; font-weight: 600; color: #818cf8; letter-spacing: 0.02em; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    button, .file-label {
      padding: 10px 14px;
      font-size: 13px;
      font-weight: 600;
      border-radius: 10px;
      border: 1px solid #334155;
      background: #0f172a;
      color: #e2e8f0;
      cursor: pointer;
    }
    button.primary { background: #4f46e5; border-color: transparent; color: #fff; }
    button.warn { background: #b91c1c; border-color: transparent; color: #fff; }
    button:active, .file-label:active { transform: scale(0.97); }
    video {
      margin-top: 10px;
      width: 100%;
      max-height: 220px;
      border-radius: 10px;
      background: #0f172a;
      border: 1px solid #334155;
      display: none;
    }
    video.on { display: block; }
    .log {
      margin-top: 18px;
      max-height: 190px;
      overflow: auto;
      font-size: 12px;
      line-height: 1.6;
      color: #94a3b8;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 10px 12px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .meta { font-size: 11px; color: #64748b; margin-top: 10px; word-break: break-all; }
  </style>
</head>
<body>
  <div class="panel">
    <h1>沙箱能力调用演示</h1>
    <p>
      首次调用敏感能力时宿主会弹出权限申请；按“内存超限冻结”规则，超过限制时页面会暂停，选择继续后恢复。
      本地存储使用本次运行独立的源，退出后自动销毁。
    </p>

    <div class="section">
      <div class="section-title">剪贴板</div>
      <div class="actions">
        <button class="primary" id="copyBtn">写入剪贴板</button>
        <button id="pasteBtn">读取剪贴板</button>
      </div>
    </div>

    <div class="section">
      <div class="section-title">文件下载</div>
      <div class="actions">
        <button class="primary" id="anchorDownloadBtn">标准 &lt;a download&gt;</button>
        <button id="apiDownloadBtn">DsSandbox.download</button>
      </div>
    </div>

    <div class="section">
      <div class="section-title">音频输出</div>
      <div class="actions">
        <button class="primary" id="webaudioBtn">Web Audio 提示音</button>
        <button id="audioElBtn">HTMLAudioElement</button>
      </div>
    </div>

    <div class="section">
      <div class="section-title">摄像头 / 麦克风</div>
      <div class="actions">
        <button class="primary" id="mediaBothBtn">摄像头 + 麦克风</button>
        <button id="mediaMicBtn">仅麦克风</button>
        <button class="warn" id="mediaStopBtn">停止媒体</button>
      </div>
      <video id="preview" autoplay playsinline muted></video>
    </div>

    <div class="section">
      <div class="section-title">外部链接与分享</div>
      <div class="actions">
        <button class="primary" id="openExternalBtn">打开外部链接</button>
        <button id="windowOpenBtn">标准 window.open</button>
        <button id="shareBtn">分享文本</button>
      </div>
    </div>

    <div class="section">
      <div class="section-title">本地存储 / 文件选择</div>
      <div class="actions">
        <button id="storageWriteBtn">写入 localStorage</button>
        <button id="storageReadBtn">读取 localStorage</button>
        <label class="file-label">
          选择文件
          <input id="fileInput" type="file" hidden />
        </label>
      </div>
    </div>

    <div class="log" id="log">等待操作…</div>
    <div class="meta" id="meta"></div>
  </div>

  <script>
    const logEl = document.getElementById('log');
    const metaEl = document.getElementById('meta');
    const preview = document.getElementById('preview');
    let streams = [];

    metaEl.textContent = 'origin: ' + location.origin + ' · href: ' + location.href;

    function log(msg) {
      logEl.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg + '\\n' + logEl.textContent;
      const lines = logEl.textContent.split('\\n');
      if (lines.length > 200) logEl.textContent = lines.slice(0, 200).join('\\n');
    }

    function describeError(error) {
      if (!error) return 'unknown error';
      return (error.name ? error.name + ': ' : '') + (error.message || String(error));
    }

    async function run(label, fn) {
      try {
        const result = await fn();
        log(label + '：' + (result === undefined ? '成功' : result));
      } catch (error) {
        log(label + '失败：' + describeError(error));
      }
    }

    document.getElementById('copyBtn').addEventListener('click', () =>
      run('写入剪贴板', async () => {
        const text = '来自 HTML 沙箱的剪贴板文本 ' + new Date().toLocaleTimeString();
        await navigator.clipboard.writeText(text);
        return '已写入「' + text + '」';
      })
    );

    document.getElementById('pasteBtn').addEventListener('click', () =>
      run('读取剪贴板', async () => {
        const text = await navigator.clipboard.readText();
        return '内容「' + text + '」';
      })
    );

    document.getElementById('anchorDownloadBtn').addEventListener('click', () => {
      const blob = new Blob(['沙箱标准下载测试\\n' + new Date().toLocaleString()], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'sandbox-anchor-download.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      log('已触发标准 <a download> 下载');
    });

    document.getElementById('apiDownloadBtn').addEventListener('click', () =>
      run('DsSandbox.download', async () => {
        const data = { from: 'HTML 沙箱能力演示', time: new Date().toISOString() };
        await DsSandbox.download('sandbox-demo.json', JSON.stringify(data, null, 2), 'application/json');
        return 'sandbox-demo.json';
      })
    );

    function playWebAudio() {
      return run('Web Audio 提示音', async () => {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) throw new Error('Web Audio 不可用');
        const ctx = new Ctx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 660;
        gain.gain.setValueAtTime(0.0001, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.4);
        return '已调度 660Hz 提示音';
      });
    }
    document.getElementById('webaudioBtn').addEventListener('click', playWebAudio);

    function makeWavUrl(seconds) {
      const rate = 16000;
      const count = Math.floor(rate * seconds);
      const buffer = new ArrayBuffer(44 + count * 2);
      const view = new DataView(buffer);
      const writeStr = (offset, s) => { for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i)); };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + count * 2, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, rate, true);
      view.setUint32(28, rate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, 'data');
      view.setUint32(40, count * 2, true);
      for (let i = 0; i < count; i++) {
        const t = i / rate;
        const env = Math.min(1, i / 400) * Math.min(1, (count - i) / 800);
        const sample = Math.sin(2 * Math.PI * 520 * t) * env * 0.35;
        view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true);
      }
      return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
    }

    document.getElementById('audioElBtn').addEventListener('click', () =>
      run('HTMLAudioElement', async () => {
        const url = makeWavUrl(0.35);
        const audio = new Audio(url);
        await audio.play();
        return '开始播放';
      })
    );

    function stopStreams() {
      for (const stream of streams) {
        for (const track of stream.getTracks()) track.stop();
      }
      streams = [];
      preview.srcObject = null;
      preview.classList.remove('on');
    }

    async function requestMedia(constraints, label) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        streams.push(stream);
        const kinds = stream.getTracks().map((track) => track.kind + ':' + track.label).join(', ');
        if (constraints.video && stream.getVideoTracks().length > 0) {
          preview.srcObject = stream;
          preview.classList.add('on');
        }
        log(label + '：成功（' + kinds + '）');
      } catch (error) {
        log(label + '失败：' + describeError(error));
      }
    }

    document.getElementById('mediaBothBtn').addEventListener('click', () =>
      requestMedia({ video: { facingMode: 'user' }, audio: true }, '摄像头+麦克风')
    );
    document.getElementById('mediaMicBtn').addEventListener('click', () =>
      requestMedia({ audio: true }, '仅麦克风')
    );
    document.getElementById('mediaStopBtn').addEventListener('click', () => {
      stopStreams();
      log('已停止全部媒体轨道');
    });

    document.getElementById('openExternalBtn').addEventListener('click', () =>
      run('DsSandbox.openExternal', async () => {
        await DsSandbox.openExternal('https://example.com/');
        return 'https://example.com/';
      })
    );

    document.getElementById('windowOpenBtn').addEventListener('click', () => {
      window.open('https://example.com/', '_blank');
      log('已调用标准 window.open');
    });

    document.getElementById('shareBtn').addEventListener('click', () =>
      run('DsSandbox.shareText', async () => {
        await DsSandbox.shareText('来自 HTML 沙箱的分享内容', '沙箱能力演示');
        return '已调用分享';
      })
    );

    document.getElementById('storageWriteBtn').addEventListener('click', () =>
      run('写入 localStorage', () => {
        const value = 'stored-' + Date.now();
        localStorage.setItem('sandbox-demo', value);
        return value + '（本次运行独立源）';
      })
    );

    document.getElementById('storageReadBtn').addEventListener('click', () =>
      run('读取 localStorage', () => localStorage.getItem('sandbox-demo') || '（空）')
    );

    document.getElementById('fileInput').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      log('文件选择：' + file.name + '（' + file.size + ' 字节，' + (file.type || '未知类型') + '）');
    });

    window.addEventListener('beforeunload', stopStreams);
  </script>
</body>
</html>
`
