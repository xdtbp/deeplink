/* DeepSeek 网页版聊天引擎：在 chat.deepseek.com 同源 WebView 里执行 PoW + SSE。
 * 只依赖页面同源 fetch、localStorage 与 WebAssembly，不把 token 写进页面存储。 */
(function () {
  if (window.__dsWebChat) return

  var controllers = {}
  var uploads = {}
  var wasmPromise = null

  function L(zh, en) {
    try {
      return String(window.__dsClientLocale || 'zh-CN').toLowerCase().indexOf('en') === 0 ? en : zh
    } catch (e) {
      return zh
    }
  }

  function clientHeaders(token) {
    var locale = 'zh_CN'
    try {
      var raw = String(window.__dsClientLocale || navigator.language || 'zh-CN').replace('-', '_')
      if (raw) locale = raw
    } catch (e) {}
    var offset = 28800
    try {
      offset = -new Date().getTimezoneOffset() * 60
    } catch (e) {}
    return {
      authorization: 'Bearer ' + token,
      'x-client-bundle-id': 'com.deepseek.chat',
      'x-client-platform': 'web',
      'x-client-version': '2.10.2',
      'x-client-locale': locale,
      'x-client-timezone-offset': String(offset)
    }
  }

  function headers(token, extra) {
    var base = clientHeaders(token)
    base['content-type'] = 'application/json'
    if (extra) for (var k in extra) base[k] = extra[k]
    return base
  }

  async function findWasmUrl() {
    var html = await (await fetch('/')).text()
    var re = /<script[^>]+src="([^"]+\.js)"/g
    var m
    while ((m = re.exec(html))) {
      try {
        var url = new URL(m[1], location.href).href
        var js = await (await fetch(url)).text()
        var hit = js.match(/static\/sha3_wasm_bg\.[a-f0-9]+\.wasm/)
        if (hit) return 'https://fe-static.deepseek.com/chat/' + hit[0]
      } catch (e) {}
    }
    throw new Error(L('没有找到 PoW WASM', 'PoW WASM not found'))
  }

  async function compileWasm() {
    if (!wasmPromise) {
      wasmPromise = (async function () {
        var url = await findWasmUrl()
        var buf = await (await fetch(url)).arrayBuffer()
        return WebAssembly.compile(buf)
      })()
    }
    return wasmPromise
  }

  async function solve(challenge) {
    if (!challenge || challenge.algorithm !== 'DeepSeekHashV1') {
      throw new Error(L('不支持的 PoW 算法', 'Unsupported PoW algorithm'))
    }
    var module = await compileWasm()
    var instance = await WebAssembly.instantiate(module, {})
    var ex = instance.exports
    var enc = new TextEncoder()
    var c = enc.encode(String(challenge.challenge))
    var s = enc.encode(String(challenge.salt) + '_' + String(challenge.expire_at) + '_')
    var ptrC = ex.__wbindgen_export_0(c.length, 1) >>> 0
    var ptrS = ex.__wbindgen_export_0(s.length, 1) >>> 0
    var mem = new Uint8Array(ex.memory.buffer)
    mem.set(c, ptrC)
    mem.set(s, ptrS)
    var retptr = ex.__wbindgen_add_to_stack_pointer(-16)
    var status = 0
    var answer = 0
    try {
      ex.wasm_solve(retptr, ptrC, c.length, ptrS, s.length, Number(challenge.difficulty))
      var view = new DataView(ex.memory.buffer)
      status = view.getInt32(retptr, true)
      answer = view.getFloat64(retptr + 8, true)
    } finally {
      ex.__wbindgen_add_to_stack_pointer(16)
    }
    if (!status || !isFinite(answer) || answer <= 0) throw new Error(L('PoW 求解失败', 'PoW solve failed'))
    var payload = {
      algorithm: challenge.algorithm,
      challenge: challenge.challenge,
      salt: challenge.salt,
      answer: answer,
      signature: challenge.signature,
      target_path: challenge.target_path
    }
    return btoa(unescape(encodeURIComponent(JSON.stringify(payload))))
  }

  async function createPow(token, targetPath, signal) {
    var res = await fetch('/api/v0/chat/create_pow_challenge', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ target_path: targetPath }),
      signal: signal
    })
    var json = await res.json().catch(function () { return null })
    var challenge = json && json.data && json.data.biz_data && json.data.biz_data.challenge
    if (!challenge) {
      throw new Error((json && json.data && json.data.biz_msg) || (json && json.msg) || L('获取 PoW 挑战失败', 'Failed to get PoW challenge'))
    }
    return solve(challenge)
  }

  async function createSession(token) {
    var res = await fetch('/api/v0/chat_session/create', {
      method: 'POST',
      headers: headers(token),
      body: '{}'
    })
    var json = await res.json().catch(function () { return null })
    var id = json && json.data && json.data.biz_data && json.data.biz_data.chat_session && json.data.biz_data.chat_session.id
    if (!id) throw new Error((json && json.data && json.data.biz_msg) || (json && json.msg) || L('创建会话失败', 'Failed to create chat'))
    return id
  }

  async function currentMessageId(token, sessionId) {
    try {
      var res = await fetch('/api/v0/chat/history_messages?chat_session_id=' + encodeURIComponent(sessionId) + '&cache_version=0', {
        headers: headers(token)
      })
      var json = await res.json().catch(function () { return null })
      var s = json && json.data && json.data.biz_data && json.data.biz_data.chat_session
      return s && s.current_message_id != null ? s.current_message_id : null
    } catch (e) {
      return null
    }
  }

  function isToolKind(raw) {
    return raw.indexOf('TOOL_') === 0 || raw === 'SEARCH' || raw === 'READ_LINK'
  }
  function fragKind(f) {
    var raw = String((f && f.type) || '')
    if (raw === 'THINK') return 'THINK'
    if (isToolKind(raw)) return raw
    // 未知的文本片段类型按正文处理，避免官方调整字段名后关闭思考时整段不显示
    return 'RESPONSE'
  }
  function isSpeakable(type) {
    return type === 'THINK' || type === 'RESPONSE'
  }
  function isToolFragment(f) {
    return isToolKind(String((f && f.type) || ''))
  }
  function ensureFragment(state, index) {
    var target = index
    if (target === undefined || target === null || target < 0 || target >= state.fragments.length) {
      target = state.fragments.length > 0 ? state.fragments.length - 1 : 0
    }
    if (!state.fragments[target]) {
      state.fragments.push({ type: 'RESPONSE', content: '' })
      target = state.fragments.length - 1
    }
    return state.fragments[target]
  }

  function applyPatch(state, payload) {
    if (!payload || typeof payload !== 'object') return
    if (payload.v && payload.v.response && !payload.p) {
      var response = payload.v.response
      var fragments = Array.isArray(response.fragments) ? response.fragments : []
      for (var i = 0; i < fragments.length; i++) {
        var f = fragments[i]
        var kind = fragKind(f)
        var content = String(f.content || '')
        state.fragments.push({ type: kind, content: content })
        if (content && isSpeakable(kind)) state.delta(kind, content)
        if (isToolFragment(f)) state.tool(f)
      }
      state.usage = Number(response.accumulated_token_usage) || state.usage
      return
    }
    if (payload.p) state.path = payload.p
    if (payload.o === 'BATCH' && Array.isArray(payload.v)) {
      for (var j = 0; j < payload.v.length; j++) {
        var item = payload.v[j]
        if (item && item.p === 'accumulated_token_usage') state.usage = Number(item.v) || state.usage
        if (item && item.p === 'quasi_status' && item.v === 'FINISHED') state.finished = true
      }
      return
    }
    if (payload.p && payload.p.indexOf('response/usage_breakdown') === 0) {
      if (payload.p === 'response/usage_breakdown') {
        state.usageBreakdown = payload.v || null
      } else if (state.usageBreakdown && payload.v !== undefined) {
        // 局部 patch：response/usage_breakdown/xxx
        var keys = payload.p.slice('response/usage_breakdown/'.length).split('/')
        var node = state.usageBreakdown
        for (var ki = 0; ki < keys.length - 1; ki++) {
          if (!node || typeof node !== 'object') break
          if (node[keys[ki]] == null) node[keys[ki]] = {}
          node = node[keys[ki]]
        }
        if (node && typeof node === 'object') node[keys[keys.length - 1]] = payload.v
      }
      return
    }
    if (payload.p === 'response/status' && payload.v === 'FINISHED') {
      state.finished = true
      return
    }
    if (payload.p === 'response/fragments') {
      var rawFragments = Array.isArray(payload.v)
        ? payload.v
        : (payload.v && typeof payload.v === 'object' ? [payload.v] : [])
      for (var k = 0; k < rawFragments.length; k++) {
        var frag = rawFragments[k]
        if (!frag || typeof frag !== 'object') continue
        var type = fragKind(frag)
        var text = String(frag.content || '')
        state.fragments.push({ type: type, content: text })
        if (text && isSpeakable(type)) state.delta(type, text)
        if (isToolFragment(frag)) state.tool(frag)
      }
      return
    }
    if (payload.p && payload.p.indexOf('fragments') >= 0 && /\/content$/.test(payload.p)) {
      var index = payload.p.indexOf('/-1/') >= 0
        ? state.fragments.length - 1
        : Number(payload.p.split('/')[2])
      var target = ensureFragment(state, index)
      if (payload.o === 'APPEND') {
        var appendText = String(payload.v == null ? '' : payload.v)
        target.content += appendText
        if (appendText && isSpeakable(target.type)) state.delta(target.type, appendText)
      } else if (payload.v !== undefined) {
        var prevContent = target.content
        var nextContent = String(payload.v)
        target.content = nextContent
        if (isSpeakable(target.type)) {
          if (prevContent === '') {
            if (nextContent) state.delta(target.type, nextContent)
          } else if (nextContent.length > prevContent.length && nextContent.indexOf(prevContent) === 0) {
            var suffix = nextContent.slice(prevContent.length)
            if (suffix) state.delta(target.type, suffix)
          }
        }
      }
      return
    }
    if (
      payload.v !== undefined &&
      typeof payload.v === 'string' &&
      state.fragments.length > 0 &&
      (!state.path || state.path.indexOf('fragments') >= 0)
    ) {
      // 初始快照之后可能直接跟裸增量（关闭思考时官方只回 RESPONSE 片段），此时还没有显式片段路径
      var last = ensureFragment(state, state.fragments.length - 1)
      last.content += payload.v
      if (isSpeakable(last.type)) state.delta(last.type, payload.v)
    }
  }

  /** 官方要求的 id 形式：纯数字转 Number，其余原样传 */
  function numeric(value) {
    return /^\d+$/.test(String(value)) ? Number(value) : value
  }

  async function run(payload) {
    var requestId = payload.requestId
    var token = payload.token
    var sessionId = payload.sessionId || ''
    var regenerating = payload.mode === 'regenerate'
    var editing = payload.mode === 'edit'
    var controller = new AbortController()
    var entry = {
      controller: controller,
      token: token,
      sessionId: sessionId,
      responseMessageId: null,
      stopped: false
    }
    controllers[requestId] = entry
    var batch = { THINK: '', RESPONSE: '' }
    var receivedCount = 0
    var timer = null
    var firstDelta = true
    function flush() {
      timer = null
      if (batch.THINK) AndroidDsChat.onDelta(requestId, 'THINK', batch.THINK)
      if (batch.RESPONSE) AndroidDsChat.onDelta(requestId, 'RESPONSE', batch.RESPONSE)
      batch.THINK = ''
      batch.RESPONSE = ''
    }
    function delta(kind, text) {
      receivedCount += 1
      batch[kind === 'THINK' ? 'THINK' : 'RESPONSE'] += text
      if (firstDelta) {
        firstDelta = false
        flush()
        return
      }
      if (!timer) timer = setTimeout(flush, 16)
    }
    try {
      if (!sessionId) {
        sessionId = await createSession(token)
        AndroidDsChat.onMeta(requestId, sessionId)
      }
      entry.sessionId = sessionId
      // 重新生成：替换同一提问下的回答（旧分支由官方保留），不新增用户消息
      var endpoint = regenerating
        ? '/api/v0/chat/regenerate'
        : editing
          ? '/api/v0/chat/edit_message'
          : '/api/v0/chat/completion'
      var body
      if (regenerating) {
        var chatMessageId = payload.chatMessageId
        if (chatMessageId == null || chatMessageId === '') {
          throw new Error(L('没有可重新生成的回答', 'No answer available to regenerate'))
        }
        // 官方网页实际使用 child_message_id 指向要替换的旧回答，不是 chat_message_id
        body = {
          chat_session_id: sessionId,
          child_message_id: numeric(chatMessageId),
          search_enabled: !!payload.search,
          thinking_enabled: !!payload.thinking,
          user_options: {}
        }
      } else if (editing) {
        if (payload.chatMessageId == null || payload.chatMessageId === '') {
          throw new Error(L('没有可修改的消息', 'No message available to edit'))
        }
        body = {
          chat_session_id: sessionId,
          message_id: numeric(payload.chatMessageId),
          ref_file_ids: [],
          prompt: payload.prompt,
          search_enabled: !!payload.search,
          thinking_enabled: !!payload.thinking,
          action: null
        }
      } else {
        var parentId = payload.parentMessageId
        if (parentId == null) parentId = await currentMessageId(token, sessionId)
        body = {
          chat_session_id: sessionId,
          parent_message_id: parentId == null ? null : parentId,
          model_type: 'default',
          prompt: payload.prompt,
          ref_file_ids: Array.isArray(payload.refFileIds) ? payload.refFileIds : [],
          thinking_enabled: !!payload.thinking,
          search_enabled: !!payload.search,
          preempt: false
        }
      }
      for (var attempt = 0; attempt < 2; attempt++) {
      receivedCount = 0
      var pow = await createPow(token, endpoint)
      var res = await fetch(endpoint, {
        method: 'POST',
        headers: headers(token, {
          'x-ds-pow-response': pow,
          accept: 'text/event-stream'
        }),
        body: JSON.stringify(body),
        signal: controller.signal
      })
      if (!res.ok) throw new Error(L('发送失败', 'Send failed') + ' HTTP ' + res.status)
      var type = res.headers.get('content-type') || ''
      if (type.indexOf('text/event-stream') < 0) {
        var data = await res.json().catch(function () { return null })
        throw new Error((data && data.data && data.data.biz_msg) || (data && data.msg) || L('网页接口返回非流式错误', 'Web API returned a non-stream error'))
      }
      var toolsSeen = {}
      receivedCount = 0
      var state = {
        path: '',
        fragments: [],
        usage: 0,
        usageBreakdown: null,
        finished: false,
        delta: delta,
        tool: function (fragment) {
          var key = fragment && fragment.id
            ? String(fragment.id)
            : String(fragment && fragment.type) + ':' + JSON.stringify(fragment && fragment.queries)
          if (toolsSeen[key]) return
          toolsSeen[key] = true
          receivedCount += 1
          AndroidDsChat.onSearch(requestId, JSON.stringify(fragment))
        }
      }
      var reader = res.body.getReader()
      var decoder = new TextDecoder()
      var buffer = ''
      var event = ''
      while (!state.finished) {
        var step = await reader.read()
        if (step.done) break
        buffer += decoder.decode(step.value, { stream: true })
        var index
        while ((index = buffer.indexOf('\n')) >= 0) {
          var line = buffer.slice(0, index).replace(/\r$/, '')
          buffer = buffer.slice(index + 1)
          if (line === '') {
            // SSE 事件块以空行结束，事件类型随之重置；避免省略 update_session 时后续 data 被当成 ready 跳过
            event = ''
            continue
          }
          if (line.indexOf('event:') === 0) {
            event = line.slice(6).trim()
            continue
          }
          if (line.indexOf('data:') !== 0) continue
          var raw = line.slice(5).trim()
          if (!raw) continue
          var dataObj
          try { dataObj = JSON.parse(raw) } catch (e) { continue }
          if ((event === 'hint' || event === 'toast') && dataObj && dataObj.type === 'error') {
            var reason = String(dataObj.content || dataObj.message || L('网页接口返回错误', 'Web API returned an error'))
            throw new Error(/regeneration limit|regenerate limit|too frequent|too many|重新生成.{0,6}(上限|限制|频繁)|次数.{0,4}(上限|用完)|(编辑|重新生成).{0,4}频繁/i.test(reason)
              ? L('官方重新生成过于频繁，请稍后再试', 'Official regenerate requests are too frequent. Please try again later')
              : reason)
          }
          if (event === 'ready') {
            if (dataObj && dataObj.response_message_id != null) {
              entry.responseMessageId = dataObj.response_message_id
            }
            continue
          }
          if (event === 'close' || event === 'finish') {
            state.finished = true
            break
          }
          applyPatch(state, dataObj)
        }
      }
      try { reader.cancel() } catch (e) {}
      if (receivedCount > 0 || controller.signal.aborted) break
      if (attempt === 0 && regenerating) {
        // 旧分支偶发被官方拒绝：退回当前叶子分支重新生成
        var leaf = await currentMessageId(token, sessionId)
        if (leaf != null) body.child_message_id = numeric(leaf)
        await new Promise(function (r) { setTimeout(r, 1500) })
        continue
      }
      throw new Error(L('官方没有返回内容，请重试', 'The service returned no content. Please try again'))
      }
      if (timer) { clearTimeout(timer); flush() }
      if (state.usageBreakdown) {
        AndroidDsChat.onSearch(requestId, JSON.stringify({ type: 'USAGE_BREAKDOWN', value: state.usageBreakdown }))
      }
      AndroidDsChat.onDone(requestId, state.usage || 0)
    } catch (e) {
      if (timer) { clearTimeout(timer); flush() }
      AndroidDsChat.onError(requestId, controller.signal.aborted ? L('已停止', 'Stopped') : (e && e.message) || L('发送失败', 'Send failed'))
    } finally {
      delete controllers[requestId]
    }
  }

  function base64ToBytes(base64) {
    var binary = atob(base64)
    var bytes = new Uint8Array(binary.length)
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  }

  function base64ToBlob(base64, mime) {
    return new Blob([base64ToBytes(base64)], { type: mime || 'application/octet-stream' })
  }

  var uploadBuffers = {}

  function uploadErrorText(e) {
    return (e && e.message) || L('附件上传失败', 'Attachment upload failed')
  }

  async function uploadOne(payload, overrideBlob) {
    var requestId = payload.requestId
    var token = payload.token
    var uploadController = new AbortController()
    uploads[requestId] = uploadController
    try {
      if (!overrideBlob && typeof payload.base64 !== 'string') throw new Error(L('附件数据无效', 'Invalid attachment data'))
      var pow = await createPow(token, '/api/v0/file/upload_file', uploadController.signal)
      if (uploadController.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      var form = new FormData()
      var blob = overrideBlob || base64ToBlob(payload.base64, payload.mime)
      form.append('file', blob, payload.name || 'file')
      var uploadHeaders = clientHeaders(token)
      uploadHeaders['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
      uploadHeaders['x-ds-pow-response'] = pow
      var res = await fetch('/api/v0/file/upload_file', {
        method: 'POST',
        headers: uploadHeaders,
        body: form,
        signal: uploadController.signal
      })
      var json = await res.json().catch(function () { return null })
      var id = json && json.data && json.data.biz_data && json.data.biz_data.id
      if (!id) throw new Error((json && json.data && json.data.biz_msg) || (json && json.msg) || L('附件上传失败', 'Attachment upload failed'))
      // 等官方解析完成（250ms 轮询，缩短首字前等待）
      for (var i = 0; i < 60; i++) {
        if (uploadController.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        await new Promise(function (r) { setTimeout(r, 250) })
        if (uploadController.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        var fetchedRes = await fetch('/api/v0/file/fetch_files?file_ids=' + encodeURIComponent(id), {
          headers: headers(token),
          signal: uploadController.signal
        })
        var fetched = await fetchedRes.json().catch(function () { return null })
        var file = fetched && fetched.data && fetched.data.biz_data && fetched.data.biz_data.files && fetched.data.biz_data.files[0]
        if (file && file.status === 'SUCCESS') {
          AndroidDsChat.onUploaded(requestId, id)
          return
        }
        if (file && file.status === 'FAILED') throw new Error(L('附件解析失败', 'Failed to parse attachment'))
      }
      AndroidDsChat.onUploaded(requestId, id)
    } catch (e) {
      AndroidDsChat.onUploadError(requestId, uploadErrorText(e))
    } finally {
      if (uploads[requestId] === uploadController) delete uploads[requestId]
    }
  }

  window.__dsWebChat = function (payload) { run(payload) }
  window.__dsWebRegenerate = function (payload) {
    payload.mode = 'regenerate'
    run(payload)
  }
  window.__dsWebEdit = function (payload) {
    payload.mode = 'edit'
    run(payload)
  }
  window.__dsWebUpload = function (payload) { uploadOne(payload) }
  window.__dsWebPrewarm = function () {
    try {
      if (typeof WebAssembly === 'object') compileWasm().catch(function () {})
    } catch (e) {}
    return true
  }
  window.__dsWebUploadBegin = function (payload) {
    if (!payload || !payload.requestId) return false
    uploadBuffers[payload.requestId] = {
      token: payload.token,
      name: payload.name || 'file',
      mime: payload.mime || 'application/octet-stream',
      chunks: []
    }
    return true
  }
  window.__dsWebUploadChunk = function (requestId, base64) {
    var entry = uploadBuffers[requestId]
    if (!entry) return false
    try {
      entry.chunks.push(base64ToBytes(String(base64 || '')))
      return true
    } catch (e) {
      delete uploadBuffers[requestId]
      return false
    }
  }
  window.__dsWebUploadEnd = function (requestId) {
    var entry = uploadBuffers[requestId]
    if (!entry) return false
    delete uploadBuffers[requestId]
    try {
      var blob = new Blob(entry.chunks, { type: entry.mime })
      uploadOne({ requestId: requestId, token: entry.token, name: entry.name, mime: entry.mime }, blob)
      return true
    } catch (e) {
      AndroidDsChat.onUploadError(requestId, uploadErrorText(e))
      return false
    }
  }
  window.__dsWebUploadAbort = function (requestId) {
    delete uploadBuffers[requestId]
    var upload = uploads[requestId]
    if (upload) {
      try { upload.abort() } catch (e) {}
      delete uploads[requestId]
    }
    return true
  }
  async function stopOfficialStream(entry) {
    try {
      if (!entry || !entry.token || !entry.sessionId || entry.responseMessageId == null) return
      var stopHeaders = headers(entry.token, {})
      try {
        var pow = await createPow(entry.token, '/api/v0/chat/stop_stream')
        stopHeaders['x-ds-pow-response'] = pow
      } catch (e) {}
      await fetch('/api/v0/chat/stop_stream', {
        method: 'POST',
        headers: stopHeaders,
        body: JSON.stringify({
          chat_session_id: entry.sessionId,
          message_id: numeric(entry.responseMessageId)
        })
      })
    } catch (e) {}
  }

  window.__dsWebChatStop = function (requestId) {
    var upload = uploads[requestId]
    if (upload) {
      try { upload.abort() } catch (e) {}
      delete uploads[requestId]
    }
    var entry = controllers[requestId]
    if (!entry) return
    entry.stopped = true
    try { entry.controller.abort() } catch (e) {}
    stopOfficialStream(entry)
  }
})()
