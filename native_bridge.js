(function () {
  if (window.__mygoNativeCall) return;
  // 离屏分享渲染页只使用 AndroidShare 接口，不参与主应用的桥接握手，避免误切主页面的事件模式
  if (window.AndroidShare) return;
  function call(method, args) {
    var payload = args || [];
    var encoded = JSON.stringify(payload);
    if (encoded.length > 16 * 1024) {
      return callPost(method, encoded);
    }
    var base = location.protocol === "https:" ? "https://bridge.localhost" : "http://bridge.localhost";
    var url = base + "/call?method=" + encodeURIComponent(method) + "&args=" + encodeURIComponent(encoded);
    var xhr = new XMLHttpRequest();
    xhr.open("GET", url, false);
    xhr.send(null);
    if (xhr.status < 200 || xhr.status >= 300) {
      throw new Error("bridge " + xhr.status + ": " + xhr.responseText);
    }
    var res = JSON.parse(xhr.responseText || "{}");
    if (res.error) throw new Error(res.error);
    return res.result;
  }
  window.__mygoNativeCall = call;

  function base64Utf8(text) {
    var ascii = true;
    for (var i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) > 0x7f) {
        ascii = false;
        break;
      }
    }
    if (ascii) return btoa(text);
    if (typeof TextEncoder === "function") {
      var bytes = new TextEncoder().encode(text);
      var binary = "";
      for (var i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return btoa(binary);
    }
    return btoa(unescape(encodeURIComponent(text)));
  }

  function parseBridgeXhr(xhr) {
    if (xhr.status < 200 || xhr.status >= 300) {
      throw new Error("bridge " + xhr.status + ": " + xhr.responseText);
    }
    var res = JSON.parse(xhr.responseText || "{}");
    if (res.error) throw new Error(res.error);
    return res.result;
  }

  function callPost(method, args) {
    var base = location.protocol === "https:" ? "https://bridge.localhost" : "http://bridge.localhost";
    var argsJson = typeof args === "string" ? args : JSON.stringify(args || []);
    var body = '{"method":' + JSON.stringify(String(method || "")) + ',"args":' + argsJson + "}";
    var encoded = base64Utf8(body);
    // 同步 XHR 不能像异步 XHR 那样由 MyGo 的 body 脚本代存请求体；
    // 只有旧的同步 putBody 接口能安全配合同步 XHR。beta17+ 的 WebMessageListener
    // postMessage 是异步投递，会在同步 XHR 阻塞主线程时无法送达导致挂死，
    // 因此直接走下面的分块 GET 后备通道。
    var native = window.mygoAndroid;
    if (native && typeof native.putBody === "function") {
      var xhr = null;
      var sent = false;
      try {
        var id = "b" + Date.now().toString(36) + Math.random().toString(36).slice(2);
        native.putBody(id, encoded);
        xhr = new XMLHttpRequest();
        xhr.open("POST", base + "/call", false);
        xhr.setRequestHeader("Content-Type", "text/plain");
        xhr.setRequestHeader("X-MyGo-Body", id);
        xhr.send(null);
        sent = true;
      } catch (err) {
        // 仅传输层失败时退回分块 GET；业务错误（res.error）必须原样抛出，避免重复执行
        sent = false;
      }
      if (sent && xhr) {
        if (xhr.status >= 200 && xhr.status < 300) {
          return parseBridgeXhr(xhr);
        }
        if (xhr.status !== 0 && xhr.status !== 404 && xhr.status !== 405 && xhr.status !== 501) {
          return parseBridgeXhr(xhr);
        }
      }
    }
    // 兜底：把 base64 载荷切成小块，用普通 GET /call 逐块上传后在 Go 侧重组成完整请求
    var uploadId = "u" + Date.now().toString(36) + Math.random().toString(36).slice(2);
    call("bridge.uploadBegin", [uploadId]);
    var chunk = 12000;
    try {
      for (var offset = 0; offset < encoded.length; offset += chunk) {
        call("bridge.uploadChunk", [uploadId, encoded.slice(offset, offset + chunk)]);
      }
      return call("bridge.uploadFinish", [uploadId]);
    } catch (err) {
      try { call("bridge.uploadAbort", [uploadId]); } catch (e) {}
      throw err;
    }
  }

  // Go->page 回调统一通过 MyGo 事件批量送达；没有事件总线时回退到页面全局调度器
  function dispatchNativeCall(payload) {
    if (!payload || typeof payload.fn !== "string") return;
    var fn = window[payload.fn];
    if (typeof fn !== "function") return;
    try {
      fn.apply(null, payload.args || []);
    } catch (err) {}
  }
  window.__dsNativeCallDispatch = dispatchNativeCall;
  var nativeCallHooked = false;
  var nativeHookSent = false;
  function hookNativeCalls() {
    if (nativeCallHooked) return;
    var rt = window.mygo;
    var useEvents = false;
    if (rt && typeof rt.on === "function") {
      try {
        rt.on("native:webcall", dispatchNativeCall);
        nativeCallHooked = true;
        useEvents = true;
      } catch (err) {}
    }
    if (!nativeHookSent) {
      nativeHookSent = true;
      sendHandshake(useEvents);
    }
  }
  hookNativeCalls();

  if (typeof window.__dsNativeModifiers !== "number") {
    window.__dsNativeModifiers = 0;
  }
  window.__dsSetNativeModifiers = function (mask) {
    window.__dsNativeModifiers = Number(mask) || 0;
  };

  function bridgeBase() {
    return location.protocol === "https:" ? "https://bridge.localhost" : "http://bridge.localhost";
  }

  function sendHandshake(useEvents) {
    var args = [!!useEvents];
    if (typeof fetch === "function") {
      try {
        var url = bridgeBase() + "/call?method=" + encodeURIComponent("app.setEventMode") +
          "&args=" + encodeURIComponent(JSON.stringify(args));
        fetch(url, { cache: "no-store" }).catch(function () {});
        return;
      } catch (err) {}
    }
    try {
      call("app.setEventMode", args);
    } catch (err) {}
  }

  // 老 WebView（Android 8 自带 WebView 等没有 MyGo document-start 脚本）没有
  // window.mygo 时，高频原生调用改为异步 fetch，不阻塞渲染线程；同一方法的
  // 待发调用只保留最新一次，避免打字/拖动时排队。
  var legacyAsyncQueue = [];
  var legacyAsyncSending = false;
  function pumpLegacyAsync() {
    if (legacyAsyncSending || legacyAsyncQueue.length === 0) return;
    if (typeof fetch !== "function") {
      legacyAsyncQueue = [];
      return;
    }
    legacyAsyncSending = true;
    var item = legacyAsyncQueue.shift();
    var url = bridgeBase() + "/call?method=" + encodeURIComponent(item.method) +
      "&args=" + encodeURIComponent(JSON.stringify(item.args || []));
    var done = function () {
      legacyAsyncSending = false;
      pumpLegacyAsync();
    };
    try {
      fetch(url, { cache: "no-store" }).then(done, done);
    } catch (err) {
      done();
    }
  }
  function enqueueLegacyAsync(method, args) {
    if (typeof fetch !== "function") return false;
    var compact = method !== "app.haptic";
    if (compact) {
      for (var i = legacyAsyncQueue.length - 1; i >= 0; i--) {
        if (legacyAsyncQueue[i].method === method) {
          legacyAsyncQueue[i] = { method: method, args: args };
          return true;
        }
      }
    }
    legacyAsyncQueue.push({ method: method, args: args });
    pumpLegacyAsync();
    return true;
  }

  function fireBound(boundMethod, boundArgs, legacyMethod, legacyArgs) {
    var rt = window.mygo;
    if (rt && typeof rt.call === "function") {
      try {
        var p = rt.call.apply(rt, [boundMethod].concat(boundArgs || []));
        if (p && typeof p.catch === "function") {
          p.catch(function () {});
        }
        return true;
      } catch (err) {}
    }
    return enqueueLegacyAsync(legacyMethod, legacyArgs);
  }
  var nativeCallEpoch = String(Date.now()) + ":" + Math.random().toString(36).slice(2);
  var nativeCallSeq = {};
  function nextNativeSeq(kind) {
    var next = (nativeCallSeq[kind] || 0) + 1;
    nativeCallSeq[kind] = next;
    return next;
  }
  var lastImeAnchorSig = "";

  var app = window.AndroidApp || (window.AndroidApp = {});
  app.version = function () { return call("app.version"); };
  app.mygoVersion = function () { return call("app.mygoVersion"); };
  app.webviewVersion = function () { return call("app.webviewVersion"); };
  app.safeArea = function () { return call("app.safeArea"); };
  app.renderShareImage = function (payload, requestId) {
    var data = String(payload || "");
    var rid = String(requestId || "");
    if (data.length <= 16 * 1024) return call("app.renderShareImage", [data, rid]);
    if (!call("share.begin", [])) return false;
    try {
      // 按块做 UTF-8 + base64，避免先把整份长对话载荷编码成一份超长 base64 常驻内存
      var chunkChars = 144 * 1024;
      var offset = 0;
      while (offset < data.length) {
        var end = Math.min(data.length, offset + chunkChars);
        if (end < data.length) {
          var last = data.charCodeAt(end - 1);
          if (last >= 0xd800 && last <= 0xdbff) end -= 1;
        }
        var chunkB64 = base64Utf8(data.slice(offset, end));
        if (!callPost("share.append", [chunkB64])) {
          call("share.abort", []);
          return false;
        }
        offset = end;
      }
      return call("share.end", [rid]);
    } catch (err) {
      try { call("share.abort", []); } catch (e) {}
      throw err;
    }
  };
  app.isTablet = function () {
    return Math.min(window.screen.width || 0, window.screen.height || 0) >= 600;
  };
  app.hardwareModifiersMask = function () {
    var mask = Number(window.__dsNativeModifiers);
    return Number.isFinite(mask) && mask > 0 ? mask : 0;
  };
  app.setLocale = function (locale) {
    var value = String(locale || "");
    if (fireBound("NativeBridge.SetLocale", [nativeCallEpoch, nextNativeSeq("locale"), value], "app.setLocale", [value])) return true;
    return call("app.setLocale", [value]);
  };
  app.setComposerInputActive = function (active) {
    var value = !!active;
    if (fireBound("NativeBridge.SetComposerInputActive", [nativeCallEpoch, nextNativeSeq("composerInput"), value], "app.setComposerInputActive", [value])) return true;
    return call("app.setComposerInputActive", [value]);
  };
  app.setComposerNewlineAction = function (enabled, focused) {
    var e = !!enabled, f = !!focused;
    if (fireBound("NativeBridge.SetComposerNewlineAction", [nativeCallEpoch, nextNativeSeq("composerNewline"), e, f], "app.setComposerNewlineAction", [e, f])) return true;
    return call("app.setComposerNewlineAction", [e, f]);
  };
  app.setKeyFloatActive = function (active) {
    var value = !!active;
    if (fireBound("NativeBridge.SetKeyFloatActive", [nativeCallEpoch, nextNativeSeq("keyFloat"), value], "app.setKeyFloatActive", [value])) return true;
    return call("app.setKeyFloatActive", [value]);
  };
  app.setKeyTestActive = function (active) {
    var value = !!active;
    if (fireBound("NativeBridge.SetKeyTestActive", [nativeCallEpoch, nextNativeSeq("keyTest"), value], "app.setKeyTestActive", [value])) return true;
    return call("app.setKeyTestActive", [value]);
  };
  app.updateImeCursorAnchor = function (x, y, top, bottom, selectionStart, selectionEnd) {
    var args = [Number(x) || 0, Number(y) || 0, Number(top) || 0, Number(bottom) || 0, Number(selectionStart) || 0, Number(selectionEnd) || 0];
    var sig = args.join(",");
    if (sig === lastImeAnchorSig) return;
    lastImeAnchorSig = sig;
    if (fireBound("NativeBridge.UpdateImeCursorAnchor", [nativeCallEpoch, nextNativeSeq("ime")].concat(args), "app.updateImeCursorAnchor", args)) return;
    return call("app.updateImeCursorAnchor", args);
  };
  app.haptic = function () {
    if (fireBound("NativeBridge.Haptic", [], "app.haptic", [])) return true;
    return call("app.haptic");
  };
  app.logDump = function () { return call("app.logDump"); };
  app.saveLog = function (name, base64) { return call("app.saveLog", [String(name || ""), String(base64 || "")]); };
  app.shareText = function (text, title, target) { return call("app.shareText", [String(text || ""), String(title || ""), String(target || "")]); };
  app.clipboardWrite = function (text) { return call("app.clipboardWrite", [String(text == null ? "" : text)]); };
  app.clipboardRead = function () { return call("app.clipboardRead"); };
  app.openExternal = function (url) { return call("app.openExternal", [String(url || "")]); };
  app.shareImage = function (target, name, mime, base64) { return call("app.shareImage", [String(target || ""), String(name || ""), String(mime || ""), String(base64 || "")]); };
  app.webviewDebugEnabled = function () { return call("app.webviewDebugEnabled"); };
  app.setWebviewDebug = function (enabled) { return call("app.setWebviewDebug", [!!enabled]); };
  app.setKeyboardResize = function (enabled) {
    var value = !!enabled;
    if (fireBound("NativeBridge.SetKeyboardResize", [nativeCallEpoch, nextNativeSeq("keyboardResize"), value], "app.setKeyboardResize", [value])) return true;
    return call("app.setKeyboardResize", [value]);
  };
  app.keyboardResizeEnabled = function () { return call("app.keyboardResizeEnabled"); };
  app.exitApp = function () { return call("app.exitApp"); };
  app.requestPermission = function (name) { return call("app.requestPermission", [String(name || "")]); };
  app.permissionState = function (name) { return call("app.permissionState", [String(name || "")]); };
  app.downloadApk = function (url, name) { return call("app.downloadApk", [String(url || ""), String(name || "")]); };
  app.installUpdate = function () { return call("app.installUpdate"); };
  app.canInstallApk = function () { return call("app.canInstallApk"); };
  app.openInstallSettings = function () { return call("app.openInstallSettings"); };

  window.AndroidTheme = window.AndroidTheme || {};
  window.AndroidTheme.applyTheme = function (background, dark) {
    var bg = String(background || "");
    var isDark = !!dark;
    if (fireBound("NativeBridge.ApplyTheme", [nativeCallEpoch, nextNativeSeq("theme"), bg, isDark], "theme.applyTheme", [bg, isDark])) return true;
    return call("theme.applyTheme", [bg, isDark]);
  };
  window.AndroidTheme.setTextZoom = function (percent) {
    var value = Number(percent) || 100;
    if (fireBound("NativeBridge.SetTextZoom", [nativeCallEpoch, nextNativeSeq("textZoom"), value], "theme.setTextZoom", [String(percent)])) return true;
    return call("theme.setTextZoom", [String(percent)]);
  };
  window.AndroidTheme.isSystemDark = function () { return call("theme.isSystemDark"); };

  window.AndroidPower = window.AndroidPower || {};
  window.AndroidPower.begin = function (reason) { return call("power.begin", [String(reason || "")]); };
  window.AndroidPower.end = function () { return call("power.end"); };
  window.AndroidPower.stopAll = function () { return call("power.stopAll"); };

  var file = window.AndroidFile || (window.AndroidFile = {});
  file.openFile = function (base64, name, mime) { return call("file.openFile", [String(base64 || ""), String(name || ""), String(mime || "")]); };
  file.pickArchive = function () { return call("file.pickArchive"); };
  file.archiveState = function () { return call("file.archiveState"); };
  file.resetArchiveState = function () { return call("file.resetArchiveState"); };
  file.releaseArchive = function () { return call("file.releaseArchive"); };
  file.takeSharedFiles = function () { return call("file.takeSharedFiles"); };
  file.takeSharedText = function () { return call("file.takeSharedText"); };
  file.releaseSharedFiles = function (batches) { return call("file.releaseSharedFiles", [String(batches || "[]")]); };
  file.begin = function (name) { return call("file.begin", [String(name || "")]); };
  file.append = function (base64) { return call("file.append", [String(base64 || "")]); };
  file.end = function () { return call("file.end"); };
  file.abort = function () { return call("file.abort"); };
  file.saveFile = function (base64, name, mime) { return call("file.saveFile", [String(base64 || ""), String(name || ""), String(mime || "")]); };
  file.beginSave = function (name, mime) { return call("file.beginSave", [String(name || ""), String(mime || "")]); };
  file.appendSave = function (base64) { return call("file.appendSave", [String(base64 || "")]); };
  file.endSave = function () { return call("file.endSave"); };
  file.abortSave = function () { try { return call("file.abortSave"); } catch (e) { return false; } };
  file.beginAlbum = function (name, mime) { return call("file.beginAlbum", [String(name || ""), String(mime || "")]); };
  file.appendAlbum = function (base64) { return call("file.appendAlbum", [String(base64 || "")]); };
  file.endAlbum = function () { return call("file.endAlbum"); };
  file.abortAlbum = function () { try { return call("file.abortAlbum"); } catch (e) { return false; } };
  file.saveImageToAlbum = function (base64, name, mime) {
    var data = String(base64 || "");
    var safeName = String(name || "");
    var safeMime = String(mime || "");
    var chunk = 256 * 1024;
    if (data.length <= chunk) {
      return call("file.saveImageToAlbum", [data, safeName, safeMime]);
    }
    if (!call("file.beginAlbum", [safeName, safeMime])) return false;
    try {
      for (var offset = 0; offset < data.length; offset += chunk) {
        if (!call("file.appendAlbum", [data.slice(offset, offset + chunk)])) {
          call("file.abortAlbum");
          return false;
        }
      }
      return call("file.endAlbum");
    } catch (err) {
      try { call("file.abortAlbum"); } catch (e) {}
      throw err;
    }
  };
  file.storageInfo = function (requestId) { return call("file.storageInfo", [String(requestId || "")]); };
  file.clearWebCache = function (requestId) { return call("file.clearWebCache", [String(requestId || "")]); };
  file.clearTempCache = function (requestId) { return call("file.clearTempCache", [String(requestId || "")]); };
  file.legacyWebState = function () { return call("file.legacyWebState"); };
  file.legacyWebCleanup = function () { return call("file.legacyWebCleanup"); };

  window.AndroidVoice = window.AndroidVoice || {};
  window.AndroidVoice.hasPermission = function () { return call("voice.hasPermission"); };
  window.AndroidVoice.requestPermission = function () { return call("voice.requestPermission"); };
  window.AndroidVoice.start = function () { return call("voice.start"); };
  window.AndroidVoice.stop = function () { return call("voice.stop"); };
  window.AndroidVoice.cancel = function () { return call("voice.cancel"); };
  window.AndroidVoice.localAsrStatus = function (modelId) { return call("voice.localAsrStatus", [String(modelId || "")]); };
  window.AndroidVoice.localAsrDownload = function (modelId) { return call("voice.localAsrDownload", [String(modelId || "")]); };
  window.AndroidVoice.localAsrTranscribe = function (base64, modelId, requestId) { return call("voice.localAsrTranscribe", [String(base64 || ""), String(modelId || ""), String(requestId || "")]); };
  window.AndroidVoice.localAsrRelease = function () { return call("voice.localAsrRelease"); };
  window.AndroidVoice.localAsrClear = function () { return call("voice.localAsrClear"); };

  window.AndroidPreview = window.AndroidPreview || {};
  window.AndroidPreview.open = function (id, name) { return call("preview.openNative", [String(id || ""), String(name || "")]); };

  window.AndroidPicker = window.AndroidPicker || {};
  window.AndroidPicker.capturePhoto = function () { return call("picker.capturePhoto"); };
  window.AndroidPicker.pickFiles = function (accepts, multiple) { return call("picker.pickFiles", [String(accepts || "[]"), multiple !== false]); };
  window.AndroidPicker.pickImages = function (multiple) { return call("picker.pickImages", [multiple !== false]); };
  window.AndroidPicker.state = function () { return call("picker.state"); };
  window.AndroidPicker.reset = function () { return call("picker.reset"); };

  window.AndroidMedia = window.AndroidMedia || {};
  window.AndroidMedia.ping = function () { return call("media.ping"); };
  window.AndroidMedia.listRecentPhotos = function (limit) { return call("media.listRecentPhotos", [String(limit || 12)]); };
  window.AndroidMedia.getRecentPhotos = function (limit) { return call("media.getRecentPhotos", [String(limit || 12)]); };
  window.AndroidMedia.getPhotoPreview = function (id, size) { return call("media.getPhotoPreview", [String(id || ""), String(size || 512)]); };
  window.AndroidMedia.getPhotoData = function (id) { return call("media.getPhotoData", [String(id || "")]); };

  function callAsync(method, args) {
    var rt = window.mygo;
    if (rt && typeof rt.call === "function") {
      return rt.call.apply(rt, [method].concat(args || []));
    }
    if (typeof fetch !== "function") {
      return Promise.resolve(call(method, args));
    }
    var url = bridgeBase() + "/call?method=" + encodeURIComponent(method) +
      "&args=" + encodeURIComponent(JSON.stringify(args || []));
    return fetch(url, { cache: "no-store" }).then(function (res) {
      if (!res.ok) throw new Error("bridge " + res.status);
      return res.json();
    }).then(function (data) {
      if (data && data.error) throw new Error(data.error);
      return data ? data.result : undefined;
    });
  }
  window.AndroidMedia.listRecentPhotosAsync = function (limit) {
    var value = Number(limit) || 12;
    var rt = window.mygo;
    if (rt && typeof rt.call === "function") {
      return rt.call("NativeBridge.ListRecentPhotos", value);
    }
    return callAsync("media.listRecentPhotos", [String(value)]);
  };
  window.AndroidMedia.getPhotoPreviewAsync = function (id, size) {
    var value = Number(size) || 512;
    var rt = window.mygo;
    if (rt && typeof rt.call === "function") {
      return rt.call("NativeBridge.PhotoPreview", String(id || ""), value);
    }
    return callAsync("media.getPhotoPreview", [String(id || ""), String(value)]);
  };
  window.AndroidMedia.getPhotoDataAsync = function (id) {
    var rt = window.mygo;
    if (rt && typeof rt.call === "function") {
      return rt.call("NativeBridge.PhotoData", String(id || ""));
    }
    return callAsync("media.getPhotoData", [String(id || "")]);
  };
  window.AndroidMedia.getPhotoFileAsync = function (id) {
    var rt = window.mygo;
    if (rt && typeof rt.call === "function") {
      return rt.call("NativeBridge.PhotoFile", String(id || ""));
    }
    return callAsync("media.getPhotoFile", [String(id || "")]);
  };

  window.AndroidAccounts = window.AndroidAccounts || {};
  var accounts = window.AndroidAccounts;
  accounts.list = function () { return call("accounts.list"); };
  accounts.addApi = function (name, key, baseUrl) { return call("accounts.addApi", [name, key, baseUrl]); };
  accounts.addDsh = function (name, token, avatar, email) { return call("accounts.addDsh", [name, token, avatar, email]); };
  accounts.addDs = function (name, token, avatar) { return call("accounts.addDs", [name, token, avatar]); };
  accounts.addDsImported = function (name, token, avatar, uid) { return call("accounts.addDsImported", [name, token, avatar, uid]); };
  accounts.updateDsToken = function (id, token, name, avatar, uid) { return call("accounts.updateDsToken", [id, token, name || "", avatar || "", uid || ""]); };
  accounts.migrateLegacyApi = function (key) { return call("accounts.migrateLegacyApi", [key]); };
  accounts.rename = function (id, name) { return call("accounts.rename", [id, name]); };
  accounts.remove = function (id) { return call("accounts.remove", [id]); };
  accounts.setModels = function (id, modelsJson) { return call("accounts.setModels", [id, modelsJson]); };
  accounts.setEnabled = function (id, enabled) { return call("accounts.setEnabled", [id, enabled]); };
  accounts.setDefaultModel = function (id, model) { return call("accounts.setDefaultModel", [id, model]); };
  accounts.refreshBalance = function (id) { return call("accounts.refreshBalance", [id]); };
  accounts.refreshDsProfile = function (id, force) { return call("accounts.refreshDsProfile", [id, !!force]); };
  accounts.dsList = function (accountId, cursor, requestId) { return call("accounts.dsList", [accountId, cursor || "", requestId || ""]); };
  accounts.dsDetail = function (accountId, sessionId, requestId) { return call("accounts.dsDetail", [accountId, sessionId, requestId || ""]); };
  accounts.dsSearch = function (accountId, query, beforeSeqId, requestId) { return call("accounts.dsSearch", [accountId, query || "", beforeSeqId || "", requestId || ""]); };
  accounts.dsUsage = function (accountId, requestId) { return call("accounts.dsUsage", [accountId, requestId || ""]); };
  accounts.dsAction = function (accountId, sessionId, action, title, pinned, requestId) { return call("accounts.dsAction", [accountId, sessionId, action, title || "", !!pinned, requestId || ""]); };
  accounts.dsShare = function (accountId, sessionId, messageIdsJson, requestId) { return call("accounts.dsShare", [accountId, sessionId, messageIdsJson || "[]", requestId || ""]); };
  accounts.dsFeedback = function (accountId, sessionId, messageId, type, requestId) { return call("accounts.dsFeedback", [accountId, sessionId, messageId, type || "", requestId || ""]); };
  accounts.loginDs = function (accountId) { return call("accounts.loginDs", [accountId || ""]); };

  window.AndroidAuth = window.AndroidAuth || {};
  window.AndroidAuth.cached = function () { return call("auth.cached"); };
  window.AndroidAuth.token = function () { return call("auth.token"); };
  window.AndroidAuth.signIn = function () { return call("auth.signIn"); };
  window.AndroidAuth.loginDsh = function () { return call("auth.loginDsh"); };
  window.AndroidAuth.refresh = function () { return call("auth.refresh"); };
  window.AndroidAuth.signOut = function () { return call("auth.signOut"); };

  window.AndroidDsChat = window.AndroidDsChat || {};
  var chat = window.AndroidDsChat;
  chat.prewarm = function (accountId) { return call("dschat.prewarm", [accountId || ""]); };
  chat.start = function (accountId, sessionId, prompt, thinking, search, refFileIds, requestId) {
    return call("dschat.start", [accountId, sessionId || "", prompt || "", !!thinking, !!search, refFileIds || "[]", requestId || ""]);
  };
  chat.regenerate = function (accountId, sessionId, chatMessageId, parentMessageId, thinking, search, requestId) {
    return call("dschat.regenerate", [accountId, sessionId || "", chatMessageId || "", parentMessageId || "", !!thinking, !!search, requestId || ""]);
  };
  chat.edit = function (accountId, sessionId, messageId, prompt, thinking, search, requestId) {
    return call("dschat.edit", [accountId, sessionId || "", messageId || "", prompt || "", !!thinking, !!search, requestId || ""]);
  };
  chat.upload = function (accountId, base64, name, mime, requestId) {
    return call("dschat.upload", [accountId, base64 || "", name || "", mime || "", requestId || ""]);
  };
  chat.uploadBegin = function (accountId, name, mime, requestId) {
    return call("dschat.uploadBegin", [String(accountId || ""), name || "", mime || "", requestId || ""]) === true;
  };
  chat.uploadChunk = function (requestId, base64) {
    return call("dschat.uploadChunk", [requestId || "", base64 || ""]) === true;
  };
  chat.uploadEnd = function (requestId) {
    return call("dschat.uploadEnd", [requestId || ""]) === true;
  };
  chat.uploadAbort = function (requestId) {
    try { return call("dschat.uploadAbort", [requestId || ""]) === true; } catch (e) { return true; }
  };
  chat.download = function (url, requestId) {
    return call("dschat.download", [url || "", requestId || ""]);
  };
  chat.stop = function (requestId) {
    return call("dschat.stop", [requestId || ""]);
  };

  console.log("MYGO_BRIDGE_READY");
})();
