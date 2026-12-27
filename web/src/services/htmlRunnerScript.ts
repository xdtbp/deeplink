export const HTML_RUNNER_MIN_SCALE = 0.5
export const HTML_RUNNER_MAX_SCALE = 3

/** 注入到沙箱文档 head 最前面的引导脚本：内存统计、超出上限冻结、缩放与能力桥接 */
export const buildRunnerBootstrapScript = (limitBytes: number) => `<script>(function(){
  var MARK = 1;
  var LIMIT = ${limitBytes};
  var baseline = -1;
  var warned = false;
  var disposed = false;
  var frozen = false;
  var hudEnabled = false;
  var memTimer = 0;
  var currentScale = 1;
  var MIN = ${HTML_RUNNER_MIN_SCALE};
  var MAX = ${HTML_RUNNER_MAX_SCALE};
  function post(msg, transfer, payload){
    try {
      var data = Object.assign({ __dsHtmlRunner: MARK }, msg);
      if (payload !== undefined) data.payload = payload;
      if (transfer && transfer.length) parent.postMessage(data, '*', transfer);
      else parent.postMessage(data, '*');
    } catch (e) {}
  }
  function denyError(message){
    try { return new DOMException(message || 'Permission denied', 'NotAllowedError'); } catch (e) {
      var err = new Error(message || 'Permission denied');
      err.name = 'NotAllowedError';
      return err;
    }
  }
  function failError(message){
    var err = new Error(message || 'Action failed');
    err.name = 'Error';
    return err;
  }
  function override(target, name, fn){
    try { target[name] = fn; } catch (e) {}
    try { if (target[name] !== fn) Object.defineProperty(target, name, { configurable: true, writable: true, value: fn }); } catch (e) {}
  }
  function quiet(value){
    try { if (value && typeof value.catch === 'function') value.catch(function(){}); } catch (e) {}
  }
  function heapUsed(){
    try {
      var m = performance.memory;
      if (m && typeof m.usedJSHeapSize === 'number') return m.usedJSHeapSize;
    } catch (e) {}
    return -1;
  }
  // performance.memory 只统计 JS 堆，不包含 TypedArray / ArrayBuffer 的堆外内存；
  // 这里包装相关构造函数，按缓冲区大小累计堆外占用，并在 GC 后可回收时扣减。
  var external = 0;
  var finalizer = null;
  try {
    if (typeof FinalizationRegistry === 'function') {
      finalizer = new FinalizationRegistry(function(bytes){
        external -= bytes;
        if (external < 0) external = 0;
      });
    }
  } catch (e) { finalizer = null; }
  function trackExternal(obj, bytes){
    if (!obj || !(bytes > 0)) return;
    external += bytes;
    if (finalizer) {
      try { finalizer.register(obj, bytes); } catch (e) {}
    }
  }
  function isBufferLike(v){
    if (!v || typeof v !== 'object') return false;
    try {
      if (typeof ArrayBuffer !== 'undefined' && v instanceof ArrayBuffer) return true;
      if (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer) return true;
    } catch (e) {}
    return false;
  }
  function wrapBufferCtor(name, isTypedArray){
    try {
      var Orig = window[name];
      if (typeof Orig !== 'function' || !Orig.prototype) return;
      var Wrapped = new Proxy(Orig, {
        construct: function(target, args, newTarget){
          var obj = Reflect.construct(target, args, newTarget === Wrapped ? target : newTarget);
          try {
            if (isTypedArray) {
              var first = args && args.length > 0 ? args[0] : undefined;
              if (!isBufferLike(first)) {
                trackExternal(obj.buffer, obj.byteLength || 0);
              }
            } else {
              trackExternal(obj, obj.byteLength || 0);
            }
          } catch (e) {}
          return obj;
        }
      });
      Object.defineProperty(window, name, { configurable: true, writable: true, value: Wrapped });
    } catch (e) {}
  }
  wrapBufferCtor('ArrayBuffer', false);
  wrapBufferCtor('SharedArrayBuffer', false);
  wrapBufferCtor('Int8Array', true);
  wrapBufferCtor('Uint8Array', true);
  wrapBufferCtor('Uint8ClampedArray', true);
  wrapBufferCtor('Int16Array', true);
  wrapBufferCtor('Uint16Array', true);
  wrapBufferCtor('Int32Array', true);
  wrapBufferCtor('Uint32Array', true);
  wrapBufferCtor('Float16Array', true);
  wrapBufferCtor('Float32Array', true);
  wrapBufferCtor('Float64Array', true);
  wrapBufferCtor('BigInt64Array', true);
  wrapBufferCtor('BigUint64Array', true);
  try {
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.prototype && ArrayBuffer.prototype.slice) {
      var origSlice = ArrayBuffer.prototype.slice;
      ArrayBuffer.prototype.slice = function(){
        var res = origSlice.apply(this, arguments);
        try { trackExternal(res, res.byteLength || 0); } catch (e) {}
        return res;
      };
    }
  } catch (e) {}
  try {
    if (typeof Int8Array !== 'undefined') {
      var typedArrayProto = Object.getPrototypeOf(Int8Array.prototype);
      if (typedArrayProto && typedArrayProto.slice) {
        var origTypedSlice = typedArrayProto.slice;
        typedArrayProto.slice = function(){
          var res = origTypedSlice.apply(this, arguments);
          try { trackExternal(res.buffer, res.byteLength || 0); } catch (e) {}
          return res;
        };
      }
    }
  } catch (e) {}

  // ---- 冻结 / 恢复页面执行 ----
  var nativeSetTimeout = window.setTimeout;
  var nativeClearTimeout = window.clearTimeout;
  var nativeSetInterval = window.setInterval;
  var nativeClearInterval = window.clearInterval;
  var nativeRaf = window.requestAnimationFrame;
  var nativeCancelRaf = window.cancelAnimationFrame;
  var timerRecs = {};
  var rafRecs = {};
  var pausedMedia = [];
  var audioContexts = [];
  var mediaStreams = [];
  var managedStreams = [];
  var micReceivers = {};
  var nativeMicTracks = typeof WeakMap === 'function' ? new WeakMap() : null;
  var NativeAudioContext = null;
  try { NativeAudioContext = window.AudioContext || window.webkitAudioContext; } catch (e) {}
  var rawGetUserMedia = null;
  var currentFacing = '';
  var switchingCamera = false;
  var mediaStateSeq = 0;
  var mediaStateTimer = 0;
  var freezeStyle = null;
  function callTimerFn(rec){
    if (typeof rec.fn === 'function') rec.fn.apply(rec.thisArg || window, rec.args || []);
    else if (typeof rec.fn === 'string') (0, eval)(rec.fn);
  }
  window.setTimeout = function(fn, delay){
    if (typeof fn !== 'function') return nativeSetTimeout.apply(window, arguments);
    var args = Array.prototype.slice.call(arguments, 2);
    var rec = { fn: fn, args: args, thisArg: this, interval: false, cancelled: false, pending: false, id: 0 };
    var id = nativeSetTimeout.call(window, function(){
      if (rec.cancelled) return;
      if (frozen) { rec.pending = true; return; }
      delete timerRecs[id];
      callTimerFn(rec);
    }, delay);
    rec.id = id;
    timerRecs[id] = rec;
    return id;
  };
  window.setInterval = function(fn, delay){
    if (typeof fn !== 'function') return nativeSetInterval.apply(window, arguments);
    var args = Array.prototype.slice.call(arguments, 2);
    var rec = { fn: fn, args: args, thisArg: this, interval: true, cancelled: false, id: 0 };
    var id = nativeSetInterval.call(window, function(){
      if (rec.cancelled || frozen) return;
      callTimerFn(rec);
    }, delay);
    rec.id = id;
    timerRecs[id] = rec;
    return id;
  };
  function clearTimer(id){
    var rec = timerRecs[id];
    if (rec) { rec.cancelled = true; delete timerRecs[id]; }
    nativeClearTimeout.call(window, id);
    nativeClearInterval.call(window, id);
  }
  window.clearTimeout = clearTimer;
  window.clearInterval = clearTimer;
  window.requestAnimationFrame = function(cb){
    if (typeof cb !== 'function') return nativeRaf.apply(window, arguments);
    var rec = { cb: cb, pending: false, cancelled: false, id: 0 };
    var id = nativeRaf.call(window, function(ts){
      delete rafRecs[id];
      if (frozen) { rec.pending = true; rafRecs[id] = rec; return; }
      cb(ts);
    });
    rec.id = id;
    rafRecs[id] = rec;
    return id;
  };
  window.cancelAnimationFrame = function(id){
    var rec = rafRecs[id];
    if (rec) { rec.cancelled = true; delete rafRecs[id]; }
    return nativeCancelRaf.call(window, id);
  };
  function freezeNow(){
    if (frozen || disposed) return;
    frozen = true;
    try {
      if (!freezeStyle) {
        freezeStyle = document.createElement('style');
        freezeStyle.id = '__ds_freeze_style';
        freezeStyle.textContent = 'html.__ds-runner-frozen *,html.__ds-runner-frozen *::before,html.__ds-runner-frozen *::after{animation-play-state:paused !important;transition:none !important}';
        (document.head || document.documentElement).appendChild(freezeStyle);
      }
      document.documentElement.classList.add('__ds-runner-frozen');
    } catch (e) {}
    try {
      var media = document.querySelectorAll('audio,video');
      for (var i = 0; i < media.length; i++) {
        if (!media[i].paused && !media[i].ended) {
          pausedMedia.push(media[i]);
          try { media[i].pause(); } catch (e) {}
        }
      }
    } catch (e) {}
    for (var j = 0; j < audioContexts.length; j++) {
      try { quiet(audioContexts[j].suspend()); } catch (e) {}
    }
  }
  function resumeNow(){
    if (!frozen) return;
    frozen = false;
    try { document.documentElement.classList.remove('__ds-runner-frozen'); } catch (e) {}
    var pendingTimeouts = [];
    Object.keys(timerRecs).forEach(function(key){
      var rec = timerRecs[key];
      if (rec && rec.pending) { rec.pending = false; delete timerRecs[key]; pendingTimeouts.push(rec); }
    });
    pendingTimeouts.forEach(function(rec){
      nativeSetTimeout.call(window, function(){ if (!rec.cancelled) callTimerFn(rec); }, 0);
    });
    var pendingRafs = [];
    Object.keys(rafRecs).forEach(function(key){
      var rec = rafRecs[key];
      if (rec && rec.pending) { rec.pending = false; pendingRafs.push(rec.cb); }
    });
    pendingRafs.forEach(function(cb){
      try { nativeRaf.call(window, function(ts){ cb(ts); }); } catch (e) {}
    });
    var media = pausedMedia;
    pausedMedia = [];
    for (var i = 0; i < media.length; i++) {
      try { quiet(media[i].play()); } catch (e) {}
    }
    for (var j = 0; j < audioContexts.length; j++) {
      try { quiet(audioContexts[j].resume()); } catch (e) {}
    }
  }
  function disposeNow(){
    if (disposed) return;
    disposed = true;
    frozen = true;
    try { nativeClearInterval.call(window, memTimer); } catch (e) {}
    Object.keys(timerRecs).forEach(function(key){
      var rec = timerRecs[key];
      if (rec) {
        rec.cancelled = true;
        try { nativeClearTimeout.call(window, rec.id); nativeClearInterval.call(window, rec.id); } catch (e) {}
      }
    });
    timerRecs = {};
    Object.keys(rafRecs).forEach(function(key){
      var rec = rafRecs[key];
      try { nativeCancelRaf.call(window, rec && rec.id ? rec.id : Number(key)); } catch (e) {}
    });
    rafRecs = {};
    for (var i = 0; i < mediaStreams.length; i++) {
      try {
        var tracks = mediaStreams[i].getTracks();
        for (var t = 0; t < tracks.length; t++) { try { tracks[t].stop(); } catch (e) {} }
      } catch (e) {}
    }
    mediaStreams = [];
    Object.keys(micReceivers).forEach(function(id){
      var rec = micReceivers[id];
      delete micReceivers[id];
      try { rec.node.onaudioprocess = null; } catch (e) {}
      try { rec.node.disconnect(); } catch (e) {}
      try { rec.silentGain.disconnect(); } catch (e) {}
      try { rec.dest.disconnect(); } catch (e) {}
      try { quiet(rec.ctx.close()); } catch (e) {}
    });
    micReceivers = {};
    managedStreams = [];
    if (mediaStateTimer) { try { nativeClearTimeout.call(window, mediaStateTimer); } catch (e) {} mediaStateTimer = 0; }
    for (var j = 0; j < audioContexts.length; j++) { try { quiet(audioContexts[j].close()); } catch (e) {} }
    audioContexts = [];
    Object.keys(capWaiters).forEach(function(key){
      try { capWaiters[key].reject(denyError('Runner closed')); } catch (e) {}
    });
    capWaiters = {};
    capPending = {};
  }

  // ---- 特殊能力桥接（由宿主弹出权限申请） ----
  var capSeq = 0;
  var capWaiters = {};
  var capGranted = {};
  var capPending = {};
  function capabilityCall(capability, details, payload, transfer){
    return new Promise(function(resolve, reject){
      var id = 'cap' + (++capSeq);
      capWaiters[id] = { resolve: resolve, reject: reject };
      post({ type: 'capability', id: id, capability: capability, details: details || {} }, transfer, payload);
    });
  }
  function permissionOnly(capability, details){
    if (capGranted[capability]) return Promise.resolve(true);
    if (capPending[capability]) return capPending[capability];
    var pending = capabilityCall(capability, details || {});
    capPending[capability] = pending;
    pending.then(function(){
      delete capPending[capability];
    }, function(){
      delete capPending[capability];
    });
    return pending;
  }
  function clipboardWrite(text){
    var value = text == null ? '' : String(text);
    return capabilityCall('clipboard.write', { text: value, preview: value.slice(0, 120) }).then(function(){ return undefined; });
  }
  function clipboardRead(){
    return capabilityCall('clipboard.read', {}).then(function(text){ return text == null ? '' : String(text); });
  }
  function blobToBuffer(blob){
    if (blob && typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
    return new Promise(function(resolve, reject){
      var reader = new FileReader();
      reader.onload = function(){ resolve(reader.result); };
      reader.onerror = function(){ reject(reader.error || new Error('read failed')); };
      reader.readAsArrayBuffer(blob);
    });
  }
  function toArrayBuffer(data){
    if (data == null) return Promise.resolve(new ArrayBuffer(0));
    if (typeof data === 'string') {
      try {
        if (typeof TextEncoder !== 'undefined') {
          var bytes = new TextEncoder().encode(data);
          return Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        }
      } catch (e) {}
      return blobToBuffer(new Blob([data]));
    }
    if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return Promise.resolve(data);
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(data)) {
      try { return Promise.resolve(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)); } catch (e) {}
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) return blobToBuffer(data);
    return blobToBuffer(new Blob([String(data)]));
  }
  function downloadFile(name, data, mime){
    var fileName = String(name || 'download.txt');
    var mimeType = String(mime || '');
    return toArrayBuffer(data).then(function(buffer){
      return capabilityCall('download', { name: fileName, mime: mimeType, size: buffer.byteLength }, buffer, [buffer]);
    });
  }
  function openExternal(url){
    var target = String(url || '');
    if (!/^https?:\\/\\//i.test(target)) return Promise.reject(failError('Unsupported URL'));
    return capabilityCall('openExternal', { url: target }).then(function(){ return true; });
  }
  function shareText(text, title){
    return capabilityCall('shareText', {
      text: String(text == null ? '' : text),
      title: String(title == null ? '' : title)
    }).then(function(){ return true; });
  }
  function installClipboard(){
    var clip = null;
    try { clip = navigator.clipboard; } catch (e) {}
    if (!clip) {
      clip = {};
      try { Object.defineProperty(navigator, 'clipboard', { configurable: true, get: function(){ return clip; } }); }
      catch (e) { try { navigator.clipboard = clip; } catch (_) {} }
    }
    try { override(clip, 'writeText', function(text){ return clipboardWrite(text); }); } catch (e) {}
    try { override(clip, 'readText', function(){ return clipboardRead(); }); } catch (e) {}
  }
  function base64Bytes(b64){
    var bin = atob(b64);
    var len = bin.length;
    var out = new Uint8Array(len);
    for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function resampleMicBytes(receiver, bytes){
    var count = Math.floor(bytes.length / 2);
    if (count <= 0) return;
    var input = new Float32Array(count);
    for (var i = 0; i < count; i++) {
      var lo = bytes[i * 2];
      var hi = bytes[i * 2 + 1];
      var s = (hi << 8) | lo;
      if (s >= 0x8000) s -= 0x10000;
      input[i] = s / 32768;
    }
    var out;
    if (receiver.srcRate === receiver.dstRate) {
      out = input;
    } else {
      var ratio = receiver.srcRate / receiver.dstRate;
      var outLen = Math.max(1, Math.round(count / ratio));
      out = new Float32Array(outLen);
      for (var j = 0; j < outLen; j++) {
        var pos = j * ratio;
        var idx = Math.floor(pos);
        var frac = pos - idx;
        var a = input[idx < count ? idx : count - 1];
        var b = input[idx + 1 < count ? idx + 1 : count - 1];
        out[j] = a + (b - a) * frac;
      }
    }
    receiver.pending.push({ data: out, pos: 0 });
    var maxChunks = Math.max(8, Math.ceil((receiver.dstRate * 2) / 1024));
    while (receiver.pending.length > maxChunks) receiver.pending.shift();
  }
  function cleanupMicReceiver(id, notify){
    var rec = micReceivers[id];
    if (!rec) return;
    delete micReceivers[id];
    try { rec.node.onaudioprocess = null; } catch (e) {}
    try { rec.node.disconnect(); } catch (e) {}
    try { rec.silentGain.disconnect(); } catch (e) {}
    try { rec.dest.disconnect(); } catch (e) {}
    try { quiet(rec.ctx.close()); } catch (e) {}
    if (notify && !disposed) {
      try { capabilityCall('mic.stop', { id: id }).catch(function(){}); } catch (e) {}
    }
  }
  function createNativeMicStream(info){
    return new Promise(function(resolve, reject){
      try {
        if (!NativeAudioContext) {
          reject(failError('AudioContext unavailable'));
          return;
        }
        var srcRate = Number(info && info.sampleRate) || 16000;
        var ctx = null;
        try { ctx = new NativeAudioContext({ sampleRate: srcRate }); } catch (e) { ctx = null; }
        if (!ctx) {
          try { ctx = new NativeAudioContext(); } catch (e2) { ctx = null; }
        }
        if (!ctx) {
          reject(failError('AudioContext failed'));
          return;
        }
        var dstRate = Number(ctx.sampleRate) || srcRate;
        var dest = ctx.createMediaStreamDestination();
        var node = ctx.createScriptProcessor(1024, 1, 1);
        var silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        var receiver = {
          pending: [],
          srcRate: srcRate,
          dstRate: dstRate,
          ctx: ctx,
          node: node,
          dest: dest,
          silentGain: silentGain,
          track: null
        };
        node.onaudioprocess = function(ev){
          var out = ev.outputBuffer.getChannelData(0);
          var offset = 0;
          while (offset < out.length) {
            if (!receiver.pending.length) {
              for (var z = offset; z < out.length; z++) out[z] = 0;
              break;
            }
            var chunk = receiver.pending[0];
            var need = out.length - offset;
            var avail = chunk.data.length - chunk.pos;
            var take = avail < need ? avail : need;
            out.set(chunk.data.subarray(chunk.pos, chunk.pos + take), offset);
            chunk.pos += take;
            offset += take;
            if (chunk.pos >= chunk.data.length) receiver.pending.shift();
          }
        };
        node.connect(dest);
        node.connect(silentGain);
        silentGain.connect(ctx.destination);
        micReceivers[info.id] = receiver;
        try { quiet(ctx.resume()); } catch (e) {}
        var stream = dest.stream;
        var track = stream.getAudioTracks()[0] || null;
        receiver.track = track;
        if (track && nativeMicTracks) {
          try { nativeMicTracks.set(track, info.id); } catch (e) {}
        }
        resolve(stream);
      } catch (e) {
        try { capabilityCall('mic.stop', { id: info && info.id }).catch(function(){}); } catch (err) {}
        reject(failError(e && e.message ? e.message : 'mic stream failed'));
      }
    });
  }
  function streamHasLiveVideo(stream){
    if (!stream) return false;
    try {
      var tracks = stream.getVideoTracks();
      for (var i = 0; i < tracks.length; i++) {
        if (tracks[i].readyState === 'live') return true;
      }
    } catch (e) {}
    return false;
  }
  function hasActiveVideoTrack(){
    for (var i = managedStreams.length - 1; i >= 0; i--) {
      if (streamHasLiveVideo(managedStreams[i].stream)) {
        var tracks = managedStreams[i].stream.getVideoTracks();
        for (var j = 0; j < tracks.length; j++) {
          if (tracks[j].readyState === 'live') return tracks[j];
        }
      }
    }
    return null;
  }
  function scheduleMediaStateUpdate(){
    if (disposed || mediaStateTimer) return;
    mediaStateTimer = nativeSetTimeout.call(window, function(){
      mediaStateTimer = 0;
      updateMediaState();
    }, 50);
  }
  function updateMediaState(){
    if (disposed) return;
    var seq = ++mediaStateSeq;
    var track = hasActiveVideoTrack();
    if (!track) {
      post({ type: 'mediaState', active: false, canSwitch: false, facing: '' });
      return;
    }
    if (!currentFacing) {
      try {
        var settings = track.getSettings ? track.getSettings() : null;
        if (settings && settings.facingMode) currentFacing = settings.facingMode;
      } catch (e) {}
    }
    var md = null;
    try { md = navigator.mediaDevices; } catch (e) {}
    if (!md || typeof md.enumerateDevices !== 'function') {
      post({ type: 'mediaState', active: true, canSwitch: false, facing: currentFacing });
      return;
    }
    md.enumerateDevices().then(function(devices){
      if (seq !== mediaStateSeq || disposed) return;
      var cameras = [];
      var frontKnown = false;
      var backKnown = false;
      for (var i = 0; i < devices.length; i++) {
        if (devices[i].kind !== 'videoinput') continue;
        cameras.push(devices[i]);
        var label = String(devices[i].label || '').toLowerCase();
        if (/front|前置|facing front/.test(label)) frontKnown = true;
        if (/back|rear|environment|后置|facing back/.test(label)) backKnown = true;
        try {
          var caps = devices[i].getCapabilities ? devices[i].getCapabilities() : null;
          if (caps && caps.facingMode) {
            if (caps.facingMode.indexOf('user') >= 0) frontKnown = true;
            if (caps.facingMode.indexOf('environment') >= 0) backKnown = true;
          }
        } catch (e) {}
      }
      var hasFront = frontKnown || (!backKnown && cameras.length >= 2);
      var canSwitch = cameras.length >= 2 && hasFront;
      post({ type: 'mediaState', active: true, canSwitch: canSwitch, facing: currentFacing });
    }, function(){
      if (seq === mediaStateSeq && !disposed) {
        post({ type: 'mediaState', active: true, canSwitch: false, facing: currentFacing });
      }
    });
  }
  function facingFromConstraints(video){
    if (!video) return '';
    if (typeof video === 'string') return (video === 'user' || video === 'environment') ? video : '';
    if (typeof video === 'object') {
      var fm = video.facingMode;
      if (typeof fm === 'string') return fm;
      if (fm && typeof fm === 'object') {
        if (typeof fm.exact === 'string') return fm.exact;
        if (typeof fm.ideal === 'string') return fm.ideal;
      }
    }
    return '';
  }
  function trackManagedStream(stream, constraints){
    if (!stream) return;
    var entry = {
      stream: stream,
      constraints: constraints || null,
      facing: facingFromConstraints(constraints && constraints.video)
    };
    managedStreams.push(entry);
    try {
      var vts = stream.getVideoTracks();
      for (var i = 0; i < vts.length; i++) {
        vts[i].addEventListener('ended', scheduleMediaStateUpdate);
        try {
          var settings = vts[i].getSettings ? vts[i].getSettings() : null;
          if (settings && settings.facingMode) {
            entry.facing = settings.facingMode;
            currentFacing = settings.facingMode;
          }
        } catch (e) {}
      }
      if (vts.length > 0) {
        if (!entry.facing && currentFacing) entry.facing = currentFacing;
        if (entry.facing) currentFacing = entry.facing;
        scheduleMediaStateUpdate();
      }
    } catch (e) {}
  }
  function switchCamera(){
    if (switchingCamera || disposed) return;
    var active = hasActiveVideoTrack();
    if (!active) return;
    var targets = [];
    for (var i = 0; i < managedStreams.length; i++) {
      if (streamHasLiveVideo(managedStreams[i].stream)) targets.push(managedStreams[i]);
    }
    if (!targets.length) return;
    var origGum = rawGetUserMedia;
    if (typeof origGum !== 'function') return;
    var next = currentFacing === 'user' ? 'environment' : 'user';
    var base = {};
    var vc = targets[0].constraints ? targets[0].constraints.video : null;
    if (vc && typeof vc === 'object') {
      for (var k in vc) {
        if (Object.prototype.hasOwnProperty.call(vc, k) && k !== 'deviceId' && k !== 'facingMode' && k !== 'advanced') {
          base[k] = vc[k];
        }
      }
    }
    base.facingMode = { exact: next };
    switchingCamera = true;
    var requestTrack = function(constraints){
      return origGum(constraints).catch(function(){
        return origGum({ video: { facingMode: next }, audio: false });
      }).catch(function(){
        return origGum({ video: true, audio: false });
      });
    };
    requestTrack({ video: base, audio: false }).then(function(newStream){
      var newTrack = newStream.getVideoTracks()[0];
      if (!newTrack) throw failError('no video track');
      var first = true;
      for (var t = 0; t < targets.length; t++) {
        var stream = targets[t].stream;
        var trackToAdd = newTrack;
        if (!first) {
          try { trackToAdd = newTrack.clone(); } catch (e) { trackToAdd = newTrack; }
        }
        first = false;
        var oldTracks = stream.getVideoTracks();
        var oldList = [];
        for (var o = 0; o < oldTracks.length; o++) oldList.push(oldTracks[o]);
        for (var p = 0; p < oldList.length; p++) {
          try { stream.removeTrack(oldList[p]); } catch (e) {}
          try { oldList[p].stop(); } catch (e) {}
        }
        try { stream.addTrack(trackToAdd); } catch (e) {}
        try { trackToAdd.addEventListener('ended', scheduleMediaStateUpdate); } catch (e) {}
        targets[t].facing = next;
      }
      var actualFacing = next;
      try {
        var settings = newTrack.getSettings ? newTrack.getSettings() : null;
        if (settings && settings.facingMode) actualFacing = settings.facingMode;
      } catch (e) {}
      currentFacing = actualFacing;
      switchingCamera = false;
      updateMediaState();
    }, function(err){
      switchingCamera = false;
      post({ type: 'mediaError', message: (err && err.message) ? err.message : String(err || 'switch failed') });
      updateMediaState();
    });
  }
  function installTrackHooks(){
    try {
      if (typeof MediaStreamTrack !== 'undefined' && MediaStreamTrack.prototype && MediaStreamTrack.prototype.stop) {
        var origStop = MediaStreamTrack.prototype.stop;
        MediaStreamTrack.prototype.stop = function(){
          var track = this;
          var micId = nativeMicTracks ? nativeMicTracks.get(track) : null;
          if (micId) {
            try { nativeMicTracks.delete(track); } catch (e) {}
            cleanupMicReceiver(micId, true);
          }
          var result = origStop.apply(track, arguments);
          scheduleMediaStateUpdate();
          return result;
        };
      }
    } catch (e) {}
  }
  function installMedia(){
    var md = null;
    try { md = navigator.mediaDevices; } catch (e) {}
    if (md && typeof md.getUserMedia === 'function') {
      var origGum = md.getUserMedia.bind(md);
      rawGetUserMedia = origGum;
      var requestOriginal = function(constraints){
        return origGum(constraints).catch(function(err){
          if (!err || err.name !== 'NotReadableError') throw err;
          var wantsVideo = !!(constraints && constraints.video);
          var wantsAudio = !!(constraints && constraints.audio);
          if (wantsVideo && wantsAudio) {
            // 部分机型同时申请摄像头与麦克风会启动音频源失败，拆开申请后再合并轨道
            return origGum({ video: constraints.video }).then(function(videoStream){
              return origGum({ audio: true }).then(function(audioStream){
                var merged = new MediaStream();
                videoStream.getTracks().forEach(function(track){ merged.addTrack(track); });
                audioStream.getTracks().forEach(function(track){ merged.addTrack(track); });
                return merged;
              }, function(){
                try { videoStream.getTracks().forEach(function(track){ track.stop(); }); } catch (e) {}
                throw err;
              });
            });
          }
          if (wantsAudio && constraints && constraints.audio !== true) {
            return origGum(Object.assign({}, constraints, { audio: true }));
          }
          throw err;
        });
      };
      var wrappedGum = function(constraints){
        var c = constraints || {};
        var wantsVideo = !!(c.video);
        var wantsAudio = !!(c.audio);
        if (!wantsVideo && !wantsAudio) return origGum(constraints);
        return permissionOnly('media', { camera: wantsVideo, microphone: wantsAudio }).then(function(){
          if (!wantsAudio) {
            return origGum(c);
          }
          // 优先用原生 AudioRecord 音频流，避免 WebView 麦克风无声或切换音频模式影响耳机
          return capabilityCall('mic.start', { sampleRate: 16000, frameMs: 40 }).then(function(info){
            if (!info || !info.native || !info.id) {
              return requestOriginal(constraints);
            }
            if (!wantsVideo) {
              return createNativeMicStream(info);
            }
            return origGum({ video: c.video, audio: false }).then(function(videoStream){
              return createNativeMicStream(info).then(function(audioStream){
                var merged = new MediaStream();
                videoStream.getTracks().forEach(function(track){ merged.addTrack(track); });
                audioStream.getAudioTracks().forEach(function(track){ merged.addTrack(track); });
                return merged;
              }, function(err){
                try { videoStream.getTracks().forEach(function(track){ track.stop(); }); } catch (e) {}
                try { capabilityCall('mic.stop', { id: info.id }).catch(function(){}); } catch (e) {}
                throw err;
              });
            }, function(err){
              try { capabilityCall('mic.stop', { id: info.id }).catch(function(){}); } catch (e) {}
              throw err;
            });
          }, function(){
            return requestOriginal(constraints);
          });
        }).then(function(stream){
          try { mediaStreams.push(stream); } catch (e) {}
          try { trackManagedStream(stream, c); } catch (e) {}
          return stream;
        });
      };
      try { override(md, 'getUserMedia', wrappedGum); } catch (e) {}
    }
    var legacyOrig = null;
    try { legacyOrig = navigator.getUserMedia || navigator.webkitGetUserMedia || navigator.mozGetUserMedia; } catch (e) {}
    if (typeof legacyOrig === 'function') {
      var wrappedLegacy = function(constraints, success, failure){
        var wantsVideo = !!(constraints && constraints.video);
        var wantsAudio = !!(constraints && constraints.audio);
        var call = function(){
          legacyOrig.call(navigator, constraints, function(stream){
            try { mediaStreams.push(stream); } catch (e) {}
            try { trackManagedStream(stream, constraints); } catch (e) {}
            if (typeof success === 'function') success(stream);
          }, function(err){ if (typeof failure === 'function') failure(err); });
        };
        if (!wantsVideo && !wantsAudio) { call(); return; }
        permissionOnly('media', { camera: wantsVideo, microphone: wantsAudio }).then(call, function(err){
          if (typeof failure === 'function') failure(err);
        });
      };
      try { if (navigator.getUserMedia) override(navigator, 'getUserMedia', wrappedLegacy); } catch (e) {}
      try { if (navigator.webkitGetUserMedia) override(navigator, 'webkitGetUserMedia', wrappedLegacy); } catch (e) {}
    }
  }
  function installAudio(){
    if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype && HTMLMediaElement.prototype.play) {
      var origPlay = HTMLMediaElement.prototype.play;
      var wrappedPlay = function(){
        var el = this;
        if (capGranted['audio']) return origPlay.apply(el, arguments);
        return permissionOnly('audio', { kind: 'media' }).then(function(){
          return origPlay.apply(el, arguments);
        });
      };
      try { HTMLMediaElement.prototype.play = wrappedPlay; } catch (e) {}
    }
    var AC = null;
    try { AC = window.AudioContext || window.webkitAudioContext; } catch (e) {}
    if (typeof AC === 'function') {
      try {
        var WrappedAC = new Proxy(AC, {
          construct: function(target, args, newTarget){
            var ctx = Reflect.construct(target, args, newTarget === WrappedAC ? target : newTarget);
            try { audioContexts.push(ctx); } catch (e) {}
            if (!capGranted['audio']) {
              try { quiet(ctx.suspend()); } catch (e) {}
              permissionOnly('audio', { kind: 'webaudio' }).then(function(){
                try { quiet(ctx.resume()); } catch (e) {}
              }, function(){ try { quiet(ctx.close()); } catch (e) {} });
            }
            return ctx;
          }
        });
        if (window.AudioContext) override(window, 'AudioContext', WrappedAC);
        if (window.webkitAudioContext) override(window, 'webkitAudioContext', WrappedAC);
        if (AC.prototype && AC.prototype.resume) {
          var origResume = AC.prototype.resume;
          AC.prototype.resume = function(){
            var ctx = this;
            if (capGranted['audio']) return origResume.apply(ctx, arguments);
            return permissionOnly('audio', { kind: 'webaudio' }).then(function(){
              return origResume.apply(ctx, arguments);
            });
          };
        }
      } catch (e) {}
    }
  }
  function installLinks(){
    try {
      window.open = function(url){
        if (url) openExternal(String(url)).catch(function(){});
        return null;
      };
    } catch (e) {}
    document.addEventListener('click', function(e){
      var target = e.target;
      if (!target || !target.closest) return;
      var link = target.closest('a[download]');
      if (link) {
        e.preventDefault();
        var name = link.getAttribute('download') || 'download';
        var href = link.href || link.getAttribute('href') || '';
        if (/^(blob:|data:)/i.test(href)) {
          fetch(href).then(function(r){ return r.blob(); }).then(function(blob){
            return downloadFile(name, blob, blob.type || '');
          }).catch(function(){});
        } else {
          capabilityCall('download', { name: name, url: href, mime: '' }).catch(function(){});
        }
        return;
      }
      var anchor = target.closest('a[href]');
      if (!anchor) return;
      var raw = anchor.href || '';
      if (!/^https?:/i.test(raw)) return;
      try { if (new URL(raw, location.href).origin === location.origin) return; } catch (err) {}
      e.preventDefault();
      openExternal(raw).catch(function(){});
    }, true);
  }
  function installBridgeAPI(){
    window.DsSandbox = {
      version: '1.0',
      clipboard: {
        writeText: function(text){ return clipboardWrite(text); },
        readText: function(){ return clipboardRead(); }
      },
      download: function(name, data, mime){ return downloadFile(name, data, mime); },
      getUserMedia: function(constraints){
        try {
          if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
            return navigator.mediaDevices.getUserMedia(constraints);
          }
        } catch (e) {}
        return Promise.reject(failError('getUserMedia is not available'));
      },
      openExternal: openExternal,
      shareText: shareText,
      requestPermission: function(capability, details){
        return capabilityCall(String(capability), details || {});
      }
    };
  }
  installClipboard();
  installTrackHooks();
  installMedia();
  installAudio();
  installLinks();
  installBridgeAPI();
  function clamp(v){
    v = Number(v);
    if (!isFinite(v)) return currentScale;
    return Math.min(MAX, Math.max(MIN, v));
  }
  function applyZoom(v){
    currentScale = v;
    var s = Math.round(v * 1000) / 1000;
    try {
      if (s === 1) document.documentElement.style.removeProperty('zoom');
      else document.documentElement.style.zoom = String(s);
    } catch (e) {}
  }
  function memoryStorage(){
    var data = Object.create(null);
    var api = {
      getItem: function(k){ k = String(k); return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function(k, v){ data[String(k)] = String(v); },
      removeItem: function(k){ delete data[String(k)]; },
      clear: function(){ data = Object.create(null); },
      key: function(i){ var keys = Object.keys(data); return i >= 0 && i < keys.length ? keys[i] : null; }
    };
    try { Object.defineProperty(api, 'length', { get: function(){ return Object.keys(data).length; } }); } catch (e) {}
    return api;
  }
  function ensureStorage(name){
    try { void window[name]; return; } catch (e) {}
    try {
      var store = memoryStorage();
      Object.defineProperty(window, name, { configurable: true, get: function(){ return store; } });
    } catch (e) {}
  }
  ensureStorage('localStorage');
  ensureStorage('sessionStorage');
  window.addEventListener('message', function(e){
    var d = e && e.data;
    if (!d || d.__dsHtmlRunnerCommand !== true) return;
    if (d.cmd === 'micChunk') {
      var receiver = micReceivers[d.id];
      if (receiver && d.pcm16) {
        try { resampleMicBytes(receiver, base64Bytes(String(d.pcm16))); } catch (e) {}
      }
      return;
    }
    if (d.cmd === 'micEnded') {
      var endedReceiver = micReceivers[d.id];
      if (endedReceiver && endedReceiver.track) {
        try { endedReceiver.track.stop(); } catch (e) {}
      }
      return;
    }
    if (d.cmd === 'switchCamera') {
      switchCamera();
      return;
    }
    if (d.cmd === 'capabilityResult') {
      var waiter = capWaiters[d.id];
      if (!waiter) return;
      delete capWaiters[d.id];
      if (d.allow) {
        capGranted[d.capability] = true;
        if (d.ok === false) waiter.reject(failError(d.error || 'Action failed'));
        else waiter.resolve(d.result);
      } else {
        waiter.reject(denyError(d.error || 'Permission denied'));
      }
      return;
    }
    if (d.cmd === 'zoom') {
      applyZoom(clamp(d.scale));
    } else if (d.cmd === 'continue') {
      warned = true;
      resumeNow();
    } else if (d.cmd === 'memoryHud') {
      hudEnabled = !!d.enabled;
      if (hudEnabled && !disposed) post({ type: 'memoryStats', used: sample() });
    } else if (d.cmd === 'dispose') {
      disposeNow();
    }
  });
  var pinchStart = null;
  var pinchRaf = 0;
  var pendingScale = null;
  function touchDistance(touches){
    var a = touches[0];
    var b = touches[1];
    var dx = a.clientX - b.clientX;
    var dy = a.clientY - b.clientY;
    return Math.sqrt(dx * dx + dy * dy) || 1;
  }
  document.addEventListener('touchstart', function(e){
    if (e.touches && e.touches.length === 2) {
      pinchStart = { distance: touchDistance(e.touches), scale: currentScale };
    }
  }, { passive: true });
  document.addEventListener('touchmove', function(e){
    if (e.touches && e.touches.length === 2 && pinchStart) {
      if (e.cancelable) e.preventDefault();
      var next = clamp(pinchStart.scale * (touchDistance(e.touches) / pinchStart.distance));
      pendingScale = next;
      if (!pinchRaf) {
        pinchRaf = requestAnimationFrame(function(){
          pinchRaf = 0;
          if (pendingScale === null) return;
          var s = pendingScale;
          pendingScale = null;
          applyZoom(s);
          post({ type: 'scale', scale: s });
        });
      }
    }
  }, { passive: false });
  document.addEventListener('touchend', function(e){
    if (!e.touches || e.touches.length < 2) pinchStart = null;
  }, { passive: true });
  document.addEventListener('touchcancel', function(){ pinchStart = null; }, { passive: true });
  document.addEventListener('wheel', function(e){
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    var next = clamp(currentScale * Math.exp(-e.deltaY * 0.002));
    applyZoom(next);
    post({ type: 'scale', scale: next });
  }, { passive: false });
  window.addEventListener('keydown', function(e){
    if (e.key === 'Escape' && !frozen) post({ type: 'escape' });
  });
  function pageExtras(){
    var bytes = 0;
    try {
      var elements = document.getElementsByTagName('*');
      bytes += (elements ? elements.length : 0) * 512;
    } catch (e) {}
    try {
      var canvases = document.getElementsByTagName('canvas');
      for (var i = 0; i < canvases.length; i++) {
        var w = Number(canvases[i].width) || 0;
        var h = Number(canvases[i].height) || 0;
        if (w > 0 && h > 0) bytes += w * h * 4;
      }
    } catch (e) {}
    try {
      var seenImages = {};
      var imgs = document.getElementsByTagName('img');
      for (var j = 0; j < imgs.length; j++) {
        var img = imgs[j];
        var src = img.currentSrc || img.src || '';
        if (src && seenImages[src]) continue;
        var iw = Number(img.naturalWidth) || 0;
        var ih = Number(img.naturalHeight) || 0;
        if (iw > 0 && ih > 0) {
          if (src) seenImages[src] = 1;
          bytes += iw * ih * 4;
        }
      }
    } catch (e) {}
    try {
      var videos = document.getElementsByTagName('video');
      for (var k = 0; k < videos.length; k++) {
        var vw = Number(videos[k].videoWidth) || 0;
        var vh = Number(videos[k].videoHeight) || 0;
        if (vw > 0 && vh > 0) bytes += vw * vh * 4;
      }
    } catch (e) {}
    return bytes;
  }
  var extrasCache = 0;
  var extrasAt = 0;
  function cachedExtras(){
    var now = 0;
    try { now = Date.now(); } catch (e) {}
    if (now - extrasAt >= 500 || extrasAt === 0) {
      extrasCache = pageExtras();
      extrasAt = now;
    }
    return extrasCache;
  }
  function sample(){
    var heap = heapUsed();
    var heapDelta = 0;
    var externalBytes = external;
    if (heap >= 0) {
      if (baseline < 0) {
        baseline = heap;
      } else {
        heapDelta = heap > baseline ? heap - baseline : 0;
      }
      if (external > 0 && heapDelta >= external * 0.85) {
        externalBytes = 0;
      }
    }
    var total = (heap >= 0 ? heap : 0) + externalBytes + cachedExtras();
    return total > 0 ? total : 0;
  }
  sample();
  memTimer = nativeSetInterval(function(){
    if (disposed) return;
    if (frozen) return;
    var usage = sample();
    if (hudEnabled) post({ type: 'memoryStats', used: usage });
    if (!warned && usage > LIMIT) {
      warned = true;
      freezeNow();
      post({ type: 'memory', used: usage, limit: LIMIT, frozen: true });
    } else if (warned && usage < LIMIT * 0.9) {
      warned = false;
    }
  }, 200);
})();</script>`
