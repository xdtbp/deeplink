package com.dschat.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Calendar
import java.util.UUID
import java.util.concurrent.Executors

/**
 * 本地多账号：官方 API / DSH / DS 网页账号。
 *
 * 只负责账号资料、启用模型与余额查询；聊天与 DS 网页反代在后续模块接入。
 * 令牌只保存在本机 SharedPreferences，不写入网页 localStorage。
 */
class LocalAccounts(
    private val context: Context,
    private val emit: (String, JSONObject) -> Unit,
    private val logLine: (String, String) -> Unit = { tag, message ->
        android.util.Log.i(tag, message)
    },
) {
    private val prefs = context.getSharedPreferences("local_accounts", Context.MODE_PRIVATE)
    private val worker = Executors.newCachedThreadPool()
    private val dsUsageCache = HashMap<String, Pair<Long, JSONObject>>()

    companion object {
        const val TYPE_API = "api"
        const val TYPE_DSH = "dsh"
        const val TYPE_DS = "ds"
        const val DEFAULT_API_MODELS = "[\"deepseek-flash\"]"
        const val DEFAULT_DS_MODELS = "[\"ds-chat\"]"
        private const val ADMIN = "https://platform.deepseek.com"
    }

    init {
        migrateLegacyDsh()
    }

    /* ------------------------------------------------------------ 存储 */

    private fun load(): JSONArray = try {
        JSONArray(prefs.getString("accounts", "[]") ?: "[]")
    } catch (_: Exception) {
        JSONArray()
    }

    private fun save(list: JSONArray) {
        prefs.edit().putString("accounts", list.toString()).apply()
    }

    private fun find(list: JSONArray, id: String): JSONObject? {
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            if (item.optString("id") == id) return item
        }
        return null
    }

    private fun newId(type: String): String = "$type:${UUID.randomUUID()}"

    private fun modelsOf(type: String): JSONArray = try {
        JSONArray(if (type == TYPE_DS) DEFAULT_DS_MODELS else DEFAULT_API_MODELS)
    } catch (_: Exception) {
        JSONArray()
    }

    private fun baseAccount(type: String, name: String): JSONObject = JSONObject()
        .put("id", newId(type))
        .put("type", type)
        .put("name", name)
        .put("models", modelsOf(type))
        .put("defaultModel", if (type == TYPE_DS) "ds-chat" else "deepseek-flash")
        .put("enabled", true)
        .put("createdAt", System.currentTimeMillis())

    /** 旧版单 DSH 账号迁入列表，保留原来的登录状态与缓存余额 */
    private fun migrateLegacyDsh() {
        val list = load()
        val legacy = context.getSharedPreferences("dsh_account", Context.MODE_PRIVATE)
        val legacyToken = legacy.getString("token", null).orEmpty()
        var dshAccount: JSONObject? = null
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            if (item.optString("type") == TYPE_DSH) {
                if (dshAccount == null || item.optString("token") == legacyToken) {
                    dshAccount = item
                }
                if (legacyToken.isNotBlank() && item.optString("token") == legacyToken) break
            }
        }
        if (dshAccount != null) {
            // 老账号没有缓存余额时补一次，官方余额接口不可用时用得上
            if (
                legacyToken.isNotBlank() &&
                dshAccount.optString("token") == legacyToken &&
                dshAccount.optJSONArray("cachedBalance") == null
            ) {
                dshAccount.put("cachedBalance", legacy.getString("balance", "[]") ?: "[]")
                dshAccount.put("cachedBonus", legacy.getString("bonus", "[]") ?: "[]")
                save(list)
            }
            return
        }
        if (legacyToken.isBlank()) return
        val account = baseAccount(TYPE_DSH, legacy.getString("name", "")?.ifBlank { "DSH 账号" } ?: "DSH 账号")
            .put("token", legacyToken)
            .put("avatar", legacy.getString("avatar", "") ?: "")
            .put("email", legacy.getString("email", "") ?: "")
            .put("cachedBalance", legacy.getString("balance", "[]") ?: "[]")
            .put("cachedBonus", legacy.getString("bonus", "[]") ?: "[]")
        list.put(account)
        save(list)
    }

    fun tokenFor(id: String): String = find(load(), id)?.optString("token").orEmpty()

    fun listJson(): String {
        val list = load()
        // DSH 旧账号如果之后重新登录，资料可能更新；这里只返回存储内容
        return JSONObject().put("ok", true).put("accounts", list).toString()
    }

    fun addApi(name: String, key: String, baseUrl: String): String {
        val trimmedKey = key.trim()
        if (trimmedKey.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "API Key 不能为空").toString()
        }
        val base = baseUrl.trim().ifBlank { "https://api.deepseek.com" }.trimEnd('/')
        val list = load()
        val account = baseAccount(TYPE_API, name.trim().ifBlank { "官方 API" })
            .put("key", trimmedKey)
            .put("baseUrl", base)
        list.put(account)
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    fun addDsh(name: String, token: String, avatar: String, email: String): String {
        if (token.isBlank()) {
            return JSONObject().put("ok", false).put("error", "DSH 令牌为空").toString()
        }
        val list = load()
        // 同一个令牌重复登录直接复用原账号，避免接口管理里出现重复项
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            if (item.optString("type") == TYPE_DSH && item.optString("token") == token) {
                return JSONObject().put("ok", true).put("account", item).toString()
            }
        }
        val account = baseAccount(TYPE_DSH, name.trim().ifBlank { "DSH 账号" })
            .put("token", token)
            .put("avatar", avatar)
            .put("email", email)
        list.put(account)
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    fun addDs(name: String, token: String, avatar: String, uid: String = ""): String {
        if (token.isBlank()) {
            return JSONObject().put("ok", false).put("error", "DS 网页令牌为空").toString()
        }
        val list = load()
        // 同一用户（优先 uid，其次令牌）再次登录直接复用原账号，避免重复项
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            if (item.optString("type") != TYPE_DS) continue
            val sameUser = (uid.isNotBlank() && item.optString("uid") == uid) ||
                item.optString("token") == token
            if (sameUser) {
                item.put("token", token)
                if (uid.isNotBlank()) item.put("uid", uid)
                if (item.optString("name").isBlank() && name.isNotBlank()) {
                    item.put("name", name.trim())
                }
                if (item.optString("avatar").isBlank() && avatar.isNotBlank()) {
                    item.put("avatar", avatar)
                }
                save(list)
                return JSONObject().put("ok", true).put("account", item).toString()
            }
        }
        val account = baseAccount(TYPE_DS, name.trim().ifBlank { "DS 网页账号" })
            .put("token", token)
            .put("avatar", avatar)
            .put("uid", uid)
        list.put(account)
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    /** 重新登录后更新 DS 网页令牌；昵称/头像只在原值为空时补上，保留用户自定义备注 */
    fun updateDsToken(
        id: String,
        token: String,
        name: String = "",
        avatar: String = "",
        uid: String = "",
    ): String {
        if (token.isBlank()) {
            return JSONObject().put("ok", false).put("error", "DS 网页令牌为空").toString()
        }
        val list = load()
        val account = find(list, id)
            ?: return JSONObject().put("ok", false).put("error", "账号不存在").toString()
        if (account.optString("type") != TYPE_DS) {
            return JSONObject().put("ok", false).put("error", "不是 DS 网页账号").toString()
        }
        account.put("token", token)
        if (uid.isNotBlank()) account.put("uid", uid.trim())
        if (account.optString("name").isBlank() && name.isNotBlank()) {
            account.put("name", name.trim())
        }
        if (account.optString("avatar").isBlank() && avatar.isNotBlank()) {
            account.put("avatar", avatar)
        }
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    /** 把旧版设置里的 API Key 迁成第一个 API 账号（前端启动时调用一次） */
    fun migrateLegacyApi(key: String): String {
        if (key.isBlank()) return JSONObject().put("ok", true).put("migrated", false).toString()
        val list = load()
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            if (item.optString("type") == TYPE_API) {
                return JSONObject().put("ok", true).put("migrated", false).toString()
            }
        }
        val account = baseAccount(TYPE_API, "官方 API")
            .put("key", key.trim())
            .put("baseUrl", "https://api.deepseek.com")
        list.put(account)
        save(list)
        return JSONObject().put("ok", true).put("migrated", true).put("account", account).toString()
    }

    fun rename(id: String, name: String): String {
        val list = load()
        val account = find(list, id)
            ?: return JSONObject().put("ok", false).put("error", "账号不存在").toString()
        account.put("name", name.trim().ifBlank { account.optString("name", "账号") })
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    fun remove(id: String): String {
        val list = load()
        val next = JSONArray()
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            if (item.optString("id") != id) next.put(item)
        }
        save(next)
        return JSONObject().put("ok", true).toString()
    }

    fun setModels(id: String, modelsJson: String): String {
        val list = load()
        val account = find(list, id)
            ?: return JSONObject().put("ok", false).put("error", "账号不存在").toString()
        val models = try {
            JSONArray(modelsJson)
        } catch (_: Exception) {
            return JSONObject().put("ok", false).put("error", "模型列表无效").toString()
        }
        val isDs = account.optString("type") == TYPE_DS
        if (isDs && models.length() == 0) {
            return JSONObject().put("ok", false).put("error", "DS 账号模型必须启用").toString()
        }
        account.put("models", models)
        if (models.length() == 0) {
            // 保留账号可用，方便继续使用语音/搜索等接口；聊天模型为空即可
            account.put("defaultModel", "")
        } else {
            val current = account.optString("defaultModel")
            var matched = false
            for (i in 0 until models.length()) {
                if (models.optString(i) == current) matched = true
            }
            if (!matched) account.put("defaultModel", models.optString(0))
        }
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    fun setEnabled(id: String, enabled: Boolean): String {
        val list = load()
        val account = find(list, id)
            ?: return JSONObject().put("ok", false).put("error", "账号不存在").toString()
        account.put("enabled", enabled)
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    fun setDefaultModel(id: String, model: String): String {
        val list = load()
        val account = find(list, id)
            ?: return JSONObject().put("ok", false).put("error", "账号不存在").toString()
        val models = account.optJSONArray("models") ?: JSONArray()
        var allowed = false
        for (i in 0 until models.length()) {
            if (models.optString(i) == model) allowed = true
        }
        if (!allowed) {
            return JSONObject().put("ok", false).put("error", "该模型未启用").toString()
        }
        account.put("defaultModel", model)
        save(list)
        return JSONObject().put("ok", true).put("account", account).toString()
    }

    /* ------------------------------------------------------------ 余额 */

    fun refreshBalance(id: String) {
        val account = find(load(), id)
        if (account == null) {
            emit("balance", JSONObject().put("id", id).put("ok", false).put("error", "账号不存在"))
            return
        }
        worker.execute {
            try {
                val type = account.optString("type")
                val payload = when (type) {
                    TYPE_API -> apiBalance(account)
                    TYPE_DSH -> dshBalance(account)
                    else -> JSONObject()
                        .put("ok", false)
                        .put("error", "DS 网页账号暂不提供余额查询")
                }
                payload.put("id", id)
                payload.put("fetchedAt", System.currentTimeMillis())
                emit("balance", payload)
            } catch (e: Exception) {
                emit(
                    "balance",
                    JSONObject()
                        .put("id", id)
                        .put("ok", false)
                        .put("error", e.message ?: "余额查询失败")
                )
            }
        }
    }

    private fun apiBalance(account: JSONObject): JSONObject {
        val base = account.optString("baseUrl", "https://api.deepseek.com").trimEnd('/')
        val key = account.optString("key")
        val json = requestJson("$base/user/balance", "GET", mapOf("Authorization" to "Bearer $key"))
        val infos = json.optJSONArray("balance_infos")
            ?: json.optJSONObject("data")?.optJSONArray("balance_infos")
            ?: JSONArray()
        val fields = JSONArray()
        val parts = mutableListOf<String>()
        for (i in 0 until infos.length()) {
            val info = infos.optJSONObject(i) ?: continue
            val currency = info.optString("currency", "CNY")
            val total = info.optString("total_balance", info.optString("total", "0"))
            val granted = info.optString("granted_balance", "0")
            val topped = info.optString("topped_up_balance", "0")
            fields.put(
                JSONObject()
                    .put("label", "${currency} 可用余额")
                    .put("value", total)
                    .put("unit", "元")
            )
            fields.put(
                JSONObject()
                    .put("label", "${currency} 充值 / 赠送")
                    .put("value", "$topped / $granted")
                    .put("unit", "元")
            )
            parts.add(amountText(currency, total))
        }
        return JSONObject()
            .put("ok", true)
            .put("summary", parts.joinToString(" · ").ifBlank { "余额未知" })
            .put("fields", fields)
    }

    private fun cachedDshBalance(account: JSONObject): JSONObject? {
        fun asArray(value: Any?): JSONArray? = when (value) {
            is JSONArray -> value
            is String -> try {
                JSONArray(value)
            } catch (_: Exception) {
                null
            }
            else -> null
        }
        val cached = asArray(account.opt("cachedBalance")) ?: return null
        if (cached.length() == 0) return null
        val cachedBonus = asArray(account.opt("cachedBonus")) ?: JSONArray()
        val fields = JSONArray()
        val parts = mutableListOf<String>()
        appendWalletFields(cached, "账户余额", fields, parts)
        appendWalletFields(cachedBonus, "赠送余额", fields, parts)
        return JSONObject()
            .put("ok", true)
            .put("summary", parts.joinToString(" · ").ifBlank { "余额未知" })
            .put("fields", fields)
            .put("note", "官方余额暂不可用，显示上次缓存")
            .put("cached", true)
    }

    /**
     * 平台（platform.deepseek.com）接口请求：必须带浏览器 Origin/Referer 与移动端 UA，
     * 否则会被 WAF 拦截或返回空数据；同时禁用 HttpURLConnection 缓存，保证每次都是云端最新余额。
     */
    private fun platformJson(path: String, token: String): JSONObject {
        val connection = (URL("$ADMIN$path").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 20_000
            readTimeout = 20_000
            useCaches = false
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("Pragma", "no-cache")
            setRequestProperty(
                "User-Agent",
                "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) " +
                    "Chrome/124.0.0.0 Mobile Safari/537.36",
            )
            setRequestProperty("x-client-bundle-id", "")
            setRequestProperty("x-client-platform", "web")
            setRequestProperty("x-client-version", "1.1.1")
            setRequestProperty("x-client-locale", "zh_CN")
            setRequestProperty("x-client-timezone-offset", dsClientTimezoneOffset())
            setRequestProperty("Origin", ADMIN)
            setRequestProperty("Referer", "$ADMIN/")
            setRequestProperty("x-dsh-auth-token", token)
        }
        try {
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code ${text.take(120)}")
            }
            val payload = JSONObject(text)
            if (payload.optInt("code", 0) != 0) {
                throw IllegalStateException(payload.optString("msg", "平台错误 ${payload.optInt("code")}"))
            }
            val data = payload.optJSONObject("data") ?: JSONObject()
            val bizCode = data.optInt("biz_code", 0)
            if (bizCode != 0) {
                throw IllegalStateException(data.optString("biz_msg", "业务错误 $bizCode"))
            }
            return data.optJSONObject("biz_data") ?: JSONObject()
        } finally {
            connection.disconnect()
        }
    }

    private fun walletsJson(list: JSONArray?): JSONArray {
        val out = JSONArray()
        if (list == null) return out
        for (i in 0 until list.length()) {
            val wallet = list.optJSONObject(i) ?: continue
            out.put(
                JSONObject()
                    .put("currency", wallet.optString("currency", "CNY"))
                    .put("balance", wallet.optString("balance", "0"))
            )
        }
        return out
    }

    private fun dshBalance(account: JSONObject): JSONObject {
        val token = account.optString("token")
        if (token.isBlank()) {
            return JSONObject().put("ok", false).put("error", "DSH 登录已失效")
        }
        var lastError = ""
        val profile = try {
            platformJson("/auth-api/v0/users/current", token)
        } catch (e: Exception) {
            lastError = e.message ?: "资料接口不可用"
            null
        }
        val summary = try {
            platformJson("/api/v0/users/get_user_summary", token)
        } catch (e: Exception) {
            lastError = e.message ?: "余额接口不可用"
            null
        }
        if (summary == null) {
            cachedDshBalance(account)?.let { cached ->
                if (lastError.isNotBlank()) cached.put("note", "官方余额暂不可用，显示上次缓存：$lastError")
                return cached
            }
            return JSONObject()
                .put("ok", false)
                .put("error", if (lastError.isBlank()) "DSH 余额接口不可用" else lastError)
        }
        val idProfile = profile?.optJSONObject("id_profile")
        val name = idProfile?.optString("name").orEmpty()
        val avatar = idProfile?.optString("picture").orEmpty()
        val normalWallets = summary.optJSONArray("normal_wallets") ?: JSONArray()
        val bonusWallets = summary.optJSONArray("bonus_wallets") ?: JSONArray()
        val fields = JSONArray()
        val parts = mutableListOf<String>()
        appendWalletFields(normalWallets, "账户余额", fields, parts)
        appendWalletFields(bonusWallets, "赠送余额", fields, parts)
        if (fields.length() == 0) {
            cachedDshBalance(account)?.let { cached ->
                if (lastError.isNotBlank()) cached.put("note", "官方余额暂不可用，显示上次缓存：$lastError")
                return cached
            }
            return JSONObject().put("ok", false).put("error", "官方未返回余额数据")
        }
        // 云端查询成功：同步刷新本机缓存，下次网络异常时显示的也是最新值
        try {
            val list = load()
            val stored = find(list, account.optString("id"))
            if (stored != null) {
                stored.put("cachedBalance", walletsJson(normalWallets))
                stored.put("cachedBonus", walletsJson(bonusWallets))
                if (name.isNotBlank() && stored.optString("name").isBlank()) stored.put("name", name)
                if (avatar.isNotBlank()) stored.put("avatar", avatar)
                save(list)
            }
        } catch (_: Exception) {
        }
        return JSONObject()
            .put("ok", true)
            .put("name", name)
            .put("avatar", avatar)
            .put("summary", parts.joinToString(" · ").ifBlank { "余额未知" })
            .put("fields", fields)
            .put("fetchedAt", System.currentTimeMillis())
    }

    private fun appendWalletFields(
        list: JSONArray,
        label: String,
        fields: JSONArray,
        parts: MutableList<String>,
    ) {
        for (i in 0 until list.length()) {
            val wallet = list.optJSONObject(i) ?: continue
            val currency = wallet.optString("currency", "CNY")
            val balance = moneyText(wallet.optString("balance", "0"))
            fields.put(
                JSONObject()
                    .put("label", "$label（$currency）")
                    .put("value", balance)
                    .put("unit", "元")
            )
            parts.add(amountText(currency, balance))
        }
    }

    private fun amountText(currency: String, value: String): String =
        if (currency == "CNY") "¥$value" else "$value $currency"

    private fun moneyText(value: String): String = try {
        java.math.BigDecimal(value).setScale(2, java.math.RoundingMode.HALF_UP).toPlainString()
    } catch (_: Exception) {
        value
    }

    /* ------------------------------------------------------------ DS 网页会话 */

    private fun dsPage(token: String, cursor: String, pinned: Boolean): JSONObject {
        var path = "/api/v0/chat_session/fetch_page?lte_cursor.pinned=$pinned"
        if (cursor.isNotBlank()) {
            path += "&lte_cursor.updated_at=" + java.net.URLEncoder.encode(cursor, "UTF-8")
        }
        val raw = requestJson(
            "https://chat.deepseek.com$path",
            "GET",
            mapOf("Authorization" to "Bearer $token"),
        )
        return unwrapBiz(raw)
    }

    private fun unwrapBiz(raw: JSONObject): JSONObject {
        val code = raw.optInt("code", 0)
        if (code != 0) {
            throw IllegalStateException(raw.optString("msg", "DeepSeek 业务错误 $code"))
        }
        val data = raw.optJSONObject("data") ?: raw
        val bizCode = data.optInt("biz_code", 0)
        if (bizCode != 0) {
            throw IllegalStateException(data.optString("biz_msg", "DeepSeek 业务错误 $bizCode"))
        }
        return data.optJSONObject("biz_data") ?: JSONObject()
    }

    private fun dsText(value: Any?, max: Int = 300): String {
        val text = when (value) {
            null -> ""
            is String -> value
            is Number -> value.toString()
            is JSONArray -> (0 until value.length())
                .mapNotNull { dsText(value.opt(it), max).takeIf(String::isNotBlank) }
                .joinToString(" / ")
            is JSONObject -> {
                val keys = listOf("text", "title", "name", "query", "content", "url", "snippet")
                keys.firstNotNullOfOrNull { key ->
                    value.optString(key).takeIf(String::isNotBlank)
                } ?: ""
            }
            else -> value.toString()
        }
        return text.take(max)
    }

    private fun normalizeTime(value: Any?): Long {
        val number = when (value) {
            is Number -> value.toDouble()
            is String -> value.toDoubleOrNull()
            else -> null
        } ?: return System.currentTimeMillis()
        if (!number.isFinite() || number <= 0) return System.currentTimeMillis()
        return if (number < 1e12) Math.round(number * 1000) else Math.round(number)
    }

    /** 旧账号缺昵称/头像时，用官方当前用户接口补全；保留用户自定义备注 */
    fun refreshDsProfile(accountId: String, force: Boolean = false) {
        worker.execute {
            try {
                val list = load()
                val account = find(list, accountId) ?: return@execute
                val token = account.optString("token")
                if (token.isBlank()) return@execute
                val json = requestJson(
                    "https://chat.deepseek.com/api/v0/users/current",
                    "GET",
                    mapOf("authorization" to "Bearer $token"),
                )
                val biz = json.optJSONObject("data")?.optJSONObject("biz_data") ?: return@execute
                val profile = biz.optJSONObject("id_profile")
                    ?: biz.optJSONArray("id_profiles")?.optJSONObject(0)
                val name = profile?.optString("name").orEmpty().trim()
                val picture = profile?.optString("picture").orEmpty().trim()
                val uid = biz.optString("id").orEmpty().trim()
                var changed = false
                if (account.optString("name").isBlank() && name.isNotBlank()) {
                    account.put("name", name)
                    changed = true
                }
                if (picture.isNotBlank() && (force || account.optString("avatar").isBlank())) {
                    account.put("avatar", picture)
                    changed = true
                }
                if (account.optString("uid").isBlank() && uid.isNotBlank()) {
                    account.put("uid", uid)
                    changed = true
                }
                if (changed) save(list)
                emit("dsProfile", JSONObject().put("ok", true).put("account", account))
            } catch (e: Exception) {
                emit(
                    "dsProfile",
                    JSONObject()
                        .put("ok", false)
                        .put("id", accountId)
                        .put("error", e.message ?: "DS 资料读取失败"),
                )
            }
        }
    }

    fun dsList(accountId: String, cursor: String, requestId: String) {
        worker.execute {
            val startedAt = System.currentTimeMillis()
            logLine("dsList", "start account=$accountId cursor=${cursor.isNotBlank()} req=$requestId")
            try {
                val account = find(load(), accountId) ?: throw IllegalStateException("账号不存在")
                val token = account.optString("token")
                if (token.isBlank()) throw IllegalStateException("DS 登录已失效")
                val label = account.optString("name", "DS 网页账号")
                val items = JSONArray()
                val seen = HashSet<String>()
                fun append(page: JSONObject) {
                    val list = page.optJSONArray("chat_sessions") ?: return
                    for (i in 0 until list.length()) {
                        val session = list.optJSONObject(i) ?: continue
                        val id = session.optString("id")
                        if (id.isBlank() || !seen.add(id)) continue
                        items.put(
                            JSONObject()
                                .put("id", id)
                                .put("title", session.optString("title", "").take(255))
                                .put("source", "local-ds:$accountId")
                                .put("sourceKind", "ds")
                                .put("sourceLabel", label)
                                .put("createdAt", normalizeTime(session.opt("inserted_at")))
                                .put("updatedAt", normalizeTime(session.opt("updated_at")))
                                .put("size", 0)
                                .put("messageCount", 0)
                                .put("attachmentCount", 0)
                                .put("pinned", session.optBoolean("pinned", false))
                                .put("imported", false)
                        )
                    }
                }
                var pinnedCount = -1
                var pinnedError = ""
                // 置顶页与普通第一页并行拉取，缩短首屏等待；置顶页失败不影响历史列表
                val pinnedTask = if (cursor.isBlank()) {
                    java.util.concurrent.FutureTask<Pair<JSONObject?, String>> {
                        try {
                            val pinnedPage = dsPage(token, "", true)
                            pinnedPage to ""
                        } catch (e: Exception) {
                            logLine(
                                "dsList",
                                "pinned-fail account=$accountId req=$requestId ${e.message}"
                            )
                            null to (e.message ?: "置顶列表读取失败")
                        }
                    }.also { worker.execute(it) }
                } else {
                    null
                }
                var normalPage: JSONObject? = null
                var normalError = ""
                for (attempt in 1..2) {
                    try {
                        normalPage = dsPage(token, cursor, false)
                        break
                    } catch (e: Exception) {
                        normalError = e.message ?: "历史列表读取失败"
                        logLine(
                            "dsList",
                            "normal-fail account=$accountId req=$requestId attempt=$attempt ${e.message}"
                        )
                        if (attempt < 2) {
                            try {
                                Thread.sleep(300)
                            } catch (_: InterruptedException) {
                            }
                        }
                    }
                }
                val normal = normalPage
                    ?: throw IllegalStateException(normalError.ifBlank { "DS 列表读取失败" })
                append(normal)
                if (pinnedTask != null) {
                    val (pinned, error) = try {
                        pinnedTask.get(14, java.util.concurrent.TimeUnit.SECONDS)
                    } catch (e: Exception) {
                        null to (e.message ?: "置顶列表读取超时")
                    }
                    if (pinned != null) {
                        pinnedCount = pinned.optJSONArray("chat_sessions")?.length() ?: 0
                        append(pinned)
                    } else {
                        pinnedError = error
                    }
                }
                val normalList = normal.optJSONArray("chat_sessions") ?: JSONArray()
                val next = if (normal.optBoolean("has_more", false) && normalList.length() > 0) {
                    normalList.optJSONObject(normalList.length() - 1)?.opt("updated_at")?.toString().orEmpty()
                } else {
                    ""
                }
                val sorted = (0 until items.length())
                    .map { items.optJSONObject(it)!! }
                    .sortedWith(
                        compareByDescending<JSONObject> { it.optBoolean("pinned", false) }
                            .thenByDescending { it.optLong("updatedAt", 0) }
                    )
                val out = JSONArray()
                sorted.forEach { out.put(it) }
                logLine(
                    "dsList",
                    "ok account=$accountId req=$requestId pinned=$pinnedCount " +
                        "pinnedErr=${pinnedError.take(120)} normal=${normalList.length()} " +
                        "total=${out.length()} hasMore=${normal.optBoolean("has_more", false)} " +
                        "ms=${System.currentTimeMillis() - startedAt}"
                )
                emit(
                    "dsList",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("items", out)
                        .put("nextCursor", next)
                        .put("sourceLabel", label)
                )
            } catch (e: Exception) {
                logLine(
                    "dsList",
                    "fail account=$accountId req=$requestId ms=${System.currentTimeMillis() - startedAt} ${e.message}"
                )
                emit(
                    "dsList",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "DS 列表读取失败")
                )
            }
        }
    }

    fun dsShare(accountId: String, sessionId: String, messageIdsJson: String, requestId: String) {
        worker.execute {
            try {
                val account = find(load(), accountId) ?: throw IllegalStateException("账号不存在")
                val token = account.optString("token")
                if (token.isBlank()) throw IllegalStateException("DS 登录已失效")
                val ids = JSONArray()
                val incoming = JSONArray(messageIdsJson)
                for (i in 0 until incoming.length()) {
                    val value = incoming.optString(i).trim()
                    if (value.isEmpty()) continue
                    ids.put(if (value.matches(Regex("^\\d+$"))) value.toLong() else value)
                }
                val body = JSONObject()
                    .put("chat_session_id", numericId(sessionId))
                    .put("message_ids", ids)
                val raw = requestJson(
                    "https://chat.deepseek.com/api/v0/share/create",
                    "POST",
                    mapOf(
                        "Authorization" to "Bearer $token",
                        "Content-Type" to "application/json",
                        "Referer" to "https://chat.deepseek.com/",
                        "x-client-platform" to "web",
                        "x-client-version" to "1.0.0",
                    ),
                    body.toString(),
                )
                val data = unwrapBiz(raw)
                val shareId = data.optString("share_id")
                if (shareId.isBlank()) throw IllegalStateException("官方没有返回分享 id")
                emit(
                    "dsAction",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("url", "https://chat.deepseek.com/share/$shareId")
                )
            } catch (e: Exception) {
                emit(
                    "dsAction",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "DS 分享失败")
                )
            }
        }
    }

    fun dsFeedback(
        accountId: String,
        sessionId: String,
        messageId: String,
        type: String,
        requestId: String,
    ) {
        worker.execute {
            try {
                val account = find(load(), accountId) ?: throw IllegalStateException("账号不存在")
                val token = account.optString("token")
                if (token.isBlank()) throw IllegalStateException("DS 登录已失效")
                val feedback: Any = when (type) {
                    "like" -> "GOOD"
                    "dislike" -> "BAD"
                    else -> JSONObject.NULL
                }
                val body = JSONObject()
                    .put("chat_session_id", numericId(sessionId))
                    .put("message_id", numericId(messageId))
                    .put("feedback_type", feedback)
                requestJson(
                    "https://chat.deepseek.com/api/v0/chat/message_feedback",
                    "POST",
                    mapOf(
                        "Authorization" to "Bearer $token",
                        "Content-Type" to "application/json",
                        "Referer" to "https://chat.deepseek.com/",
                        "x-client-platform" to "web",
                        "x-client-version" to "1.0.0",
                    ),
                    body.toString(),
                )
                emit("dsAction", JSONObject().put("requestId", requestId).put("ok", true))
            } catch (e: Exception) {
                emit(
                    "dsAction",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "DS 反馈失败")
                )
            }
        }
    }

    private fun numericId(value: String): Any =
        if (value.matches(Regex("^\\d+$"))) value.toLong() else value

    /** 今日用量：按官方每条 assistant 的累计 token 差值求和 */
    fun dsUsage(accountId: String, requestId: String) {
        worker.execute {
            try {
                val account = find(load(), accountId) ?: throw IllegalStateException("账号不存在")
                val token = account.optString("token")
                if (token.isBlank()) throw IllegalStateException("DS 登录已失效")
                val dayStart = startOfTodaySeconds()
                val cacheKey = "$accountId:$dayStart"
                val cached = dsUsageCache[cacheKey]
                if (cached != null && System.currentTimeMillis() - cached.first < 60_000) {
                    emit("dsUsage", cached.second.put("requestId", requestId))
                    return@execute
                }
                val sessionIds = LinkedHashMap<String, Double>()
                fun collect(page: JSONObject) {
                    val list = page.optJSONArray("chat_sessions") ?: return
                    for (i in 0 until list.length()) {
                        val session = list.optJSONObject(i) ?: continue
                        val updated = rawSeconds(session.opt("updated_at"))
                        if (updated >= dayStart) {
                            sessionIds[session.optString("id")] = updated
                        }
                    }
                }
                collect(dsPage(token, "", true))
                var cursor = ""
                var pages = 0
                var done = false
                while (!done && pages < 30) {
                    val page = dsPage(token, cursor, false)
                    collect(page)
                    val list = page.optJSONArray("chat_sessions") ?: JSONArray()
                    var hasRecent = false
                    for (i in 0 until list.length()) {
                        val updated = rawSeconds(list.optJSONObject(i)?.opt("updated_at"))
                        if (updated >= dayStart) hasRecent = true
                    }
                    if (!hasRecent && list.length() > 0) done = true
                    val more = page.optBoolean("has_more", false)
                    val lastUpdated = list.optJSONObject(list.length() - 1)?.opt("updated_at")?.toString().orEmpty()
                    if (!more || lastUpdated.isBlank()) done = true else cursor = lastUpdated
                    pages += 1
                }

                var totalTokens = 0L
                var rounds = 0
                for (sessionId in sessionIds.keys.take(80)) {
                    try {
                        val raw = requestJson(
                            "https://chat.deepseek.com/api/v0/chat/history_messages?chat_session_id=" +
                                java.net.URLEncoder.encode(sessionId, "UTF-8") + "&cache_version=0",
                            "GET",
                            mapOf("Authorization" to "Bearer $token"),
                        )
                        val messages = unwrapBiz(raw).optJSONArray("chat_messages") ?: JSONArray()
                        var previous = 0.0
                        for (i in 0 until messages.length()) {
                            val message = messages.optJSONObject(i) ?: continue
                            if (message.optString("role").uppercase() != "ASSISTANT") continue
                            val at = rawSeconds(message.opt("inserted_at"))
                            val breakdown = message.optJSONObject("usage_breakdown")
                            val breakdownTotal = if (breakdown != null) breakdownTokens(breakdown) else -1L
                            val usage = message.optDouble("accumulated_token_usage", -1.0)
                            if (breakdownTotal >= 0) {
                                if (at >= dayStart && breakdownTotal > 0) {
                                    totalTokens += breakdownTotal
                                    rounds += 1
                                }
                                if (usage >= 0) previous = usage
                                continue
                            }
                            if (usage < 0) continue
                            val delta = usage - previous
                            if (at >= dayStart && delta > 0) {
                                totalTokens += delta.toLong()
                                rounds += 1
                            }
                            previous = usage
                        }
                    } catch (_: Exception) {
                        // 单个会话取不到不影响其他会话
                    }
                }
                val out = JSONObject()
                    .put("requestId", requestId)
                    .put("ok", true)
                    .put("dayStart", dayStart * 1000)
                    .put("totalTokens", totalTokens)
                    .put("sessions", sessionIds.size)
                    .put("rounds", rounds)
                    .put("fetchedAt", System.currentTimeMillis())
                dsUsageCache[cacheKey] = System.currentTimeMillis() to out
                emit("dsUsage", out)
            } catch (e: Exception) {
                emit(
                    "dsUsage",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "DS 用量统计失败")
                )
            }
        }
    }

    /** 从官方 usage_breakdown 的分项 quantity（如 "9,987 tokens"）汇总本轮真实 tokens */
    private fun breakdownTokens(breakdown: JSONObject): Long {
        val sections = breakdown.optJSONArray("sections") ?: return 0L
        val numberRegex = Regex("([0-9][0-9,]*(?:\\.[0-9]+)?)")
        var sum = 0L
        for (i in 0 until sections.length()) {
            val section = sections.optJSONObject(i) ?: continue
            val items = section.optJSONArray("items") ?: continue
            for (j in 0 until items.length()) {
                val item = items.optJSONObject(j) ?: continue
                val matched = numberRegex.find(item.optString("quantity")) ?: continue
                val value = matched.groupValues[1].replace(",", "").toDoubleOrNull() ?: continue
                sum += value.toLong()
            }
        }
        return sum
    }

    private fun startOfTodaySeconds(): Double {
        val calendar = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        return calendar.timeInMillis / 1000.0
    }

    private fun rawSeconds(value: Any?): Double {
        val number = when (value) {
            is Number -> value.toDouble()
            is String -> value.toDoubleOrNull()
            else -> null
        } ?: return 0.0
        return if (number > 1e12) number / 1000.0 else number
    }

    /** DS 网页全文搜索：POST /api/v0/index/query（SSE） */
    fun dsSearch(accountId: String, query: String, beforeSeqId: String, requestId: String) {
        worker.execute {
            try {
                val text = query.trim()
                if (text.isEmpty()) {
                    emit(
                        "dsSearch",
                        JSONObject().put("requestId", requestId).put("ok", true)
                            .put("items", JSONArray()).put("nextBeforeSeqId", "")
                    )
                    return@execute
                }
                val account = find(load(), accountId) ?: throw IllegalStateException("账号不存在")
                val token = account.optString("token")
                if (token.isBlank()) throw IllegalStateException("DS 登录已失效")
                val body = JSONObject().put("query", text).put(
                    "before_seq_id",
                    if (beforeSeqId.isBlank()) JSONObject.NULL else beforeSeqId
                )
                val connection = (URL("https://chat.deepseek.com/api/v0/index/query").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 15_000
                    readTimeout = 30_000
                    doOutput = true
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Content-Type", "application/json")
                    setRequestProperty("Authorization", "Bearer $token")
                    setRequestProperty("Referer", "https://chat.deepseek.com/")
                    setRequestProperty("x-client-bundle-id", "com.deepseek.chat")
                    setRequestProperty("x-client-platform", "web")
                    setRequestProperty("x-client-version", "2.10.2")
                    setRequestProperty("x-client-locale", dsClientLocale())
                    setRequestProperty("x-client-timezone-offset", dsClientTimezoneOffset())
                }
                try {
                    connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                    if (connection.responseCode !in 200..299) {
                        val error = (connection.errorStream ?: connection.inputStream)?.bufferedReader()
                            ?.use { it.readText() }.orEmpty()
                        throw IllegalStateException(
                            if (error.isBlank()) "搜索请求失败 HTTP ${connection.responseCode}"
                            else error.take(160)
                        )
                    }
                    val items = JSONArray()
                    val titles = HashMap<String, String>()
                    var event = ""
                    var data = ""
                    var lastSeq = ""
                    var closeReason = ""
                    var closed = false
                    fun dispatch() {
                        if (event.isBlank() || data.isBlank()) {
                            event = ""
                            data = ""
                            return
                        }
                        try {
                            val payload = JSONObject(data)
                            when (event) {
                                "item" -> {
                                    val sessionId = payload.optString("chat_session_id")
                                    val messageId = payload.optString("message_id")
                                    if (sessionId.isNotBlank() && messageId.isNotBlank()) {
                                        val files = JSONArray()
                                        val fileList = payload.optJSONArray("files") ?: JSONArray()
                                        for (i in 0 until fileList.length()) {
                                            val file = fileList.optJSONObject(i) ?: continue
                                            files.put(
                                                JSONObject()
                                                    .put("id", file.optString("id"))
                                                    .put("name", richText(file.opt("file_name")).ifBlank { "附件" })
                                            )
                                        }
                                        items.put(
                                            JSONObject()
                                                .put("type", "message")
                                                .put("sessionId", sessionId)
                                                .put("messageId", messageId)
                                                .put("role", payload.optString("message_role"))
                                                .put("parentMessageId", payload.opt("parent_message_id"))
                                                .put("timestamp", payload.opt("timestamp"))
                                                .put("seqId", payload.opt("seq_id")?.toString().orEmpty())
                                                .put("sessionTitle", richText(payload.opt("chat_session_title")))
                                                .put("content", richText(payload.opt("content")))
                                                .put("isThink", payload.optBoolean("is_think", false))
                                                .put("files", files)
                                                .put("branchIndex", payload.optInt("branch_index", 0))
                                                .put("totalBranches", payload.optInt("total_branches", 1))
                                        )
                                        val seq = payload.opt("seq_id")?.toString().orEmpty()
                                        if (seq.isNotBlank()) lastSeq = seq
                                    }
                                }
                                "chat_session_title_item" -> {
                                    val sessionId = payload.optString("id")
                                    val title = richText(payload.opt("title"))
                                    if (sessionId.isNotBlank()) {
                                        titles[sessionId] = title
                                        items.put(
                                            JSONObject()
                                                .put("type", "sessionTitle")
                                                .put("sessionId", sessionId)
                                                .put("messageId", "")
                                                .put("timestamp", payload.opt("timestamp"))
                                                .put("seqId", payload.opt("seq_id")?.toString().orEmpty())
                                                .put("sessionTitle", title)
                                                .put("content", "")
                                                .put("files", JSONArray())
                                        )
                                    }
                                }
                                "status" -> {
                                    val seq = payload.opt("queried_seq_id")?.toString().orEmpty()
                                    if (seq.isNotBlank()) lastSeq = seq
                                }
                                "close" -> {
                                    closeReason = payload.optString("close_reason")
                                    closed = true
                                }
                            }
                        } catch (_: Exception) {
                            // 跳过无法解析的单条事件
                        }
                        event = ""
                        data = ""
                    }
                    connection.inputStream.bufferedReader().use { reader ->
                        while (!closed) {
                            val line = reader.readLine() ?: break
                            when {
                                line.startsWith("event:") -> event = line.substring(6).trim()
                                line.startsWith("data:") -> data = line.substring(5).trim()
                                line.isEmpty() -> dispatch()
                            }
                        }
                        dispatch()
                    }
                    when (closeReason) {
                        "error" -> throw IllegalStateException("搜索失败")
                        "timeout" -> throw IllegalStateException("搜索超时")
                        "invalid_query" -> throw IllegalStateException("搜索词无效")
                        "rate_limit" -> throw IllegalStateException("搜索过于频繁，请稍后再试")
                    }
                    for (i in 0 until items.length()) {
                        val item = items.optJSONObject(i) ?: continue
                        if (item.optString("type") != "message") continue
                        if (item.optString("sessionTitle").isBlank()) {
                            val title = titles[item.optString("sessionId")]
                            if (!title.isNullOrBlank()) item.put("sessionTitle", title)
                        }
                    }
                    emit(
                        "dsSearch",
                        JSONObject()
                            .put("requestId", requestId)
                            .put("ok", true)
                            .put("items", items)
                            .put("nextBeforeSeqId", lastSeq)
                    )
                } finally {
                    connection.disconnect()
                }
            } catch (e: Exception) {
                emit(
                    "dsSearch",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "搜索失败")
                )
            }
        }
    }

    private fun richText(value: Any?): String {
        if (value !is JSONObject) return dsText(value, 2000)
        val parts = value.optJSONArray("parts") ?: return dsText(value, 2000)
        val builder = StringBuilder()
        for (i in 0 until parts.length()) {
            val part = parts.optJSONObject(i) ?: continue
            builder.append(part.optString("text"))
        }
        return builder.toString().take(2000)
    }

    fun dsDetail(accountId: String, sessionId: String, requestId: String) {
        worker.execute {
            try {
                val account = find(load(), accountId) ?: throw IllegalStateException("账号不存在")
                val token = account.optString("token")
                if (token.isBlank()) throw IllegalStateException("DS 登录已失效")
                val raw = requestJson(
                    "https://chat.deepseek.com/api/v0/chat/history_messages?chat_session_id=" +
                        java.net.URLEncoder.encode(sessionId, "UTF-8") + "&cache_version=0",
                    "GET",
                    mapOf("Authorization" to "Bearer $token"),
                )
                val biz = unwrapBiz(raw)
                val session = biz.optJSONObject("chat_session") ?: JSONObject()
                val list = biz.optJSONArray("chat_messages") ?: JSONArray()
                val messages = buildDsMessages(list, session)
                val title = session.optString("title").ifBlank {
                    messages.optJSONObject(0)?.optString("content")?.take(60) ?: "官方会话"
                }
                val detail = JSONObject()
                    .put(
                        "session",
                        JSONObject()
                            .put("id", session.optString("id").ifBlank { sessionId })
                            .put("title", title.take(255))
                            .put("source", "local-ds:$accountId")
                            .put("sourceKind", "ds")
                            .put("sourceLabel", account.optString("name", "DS 网页账号"))
                            .put("createdAt", normalizeTime(session.opt("inserted_at")))
                            .put("updatedAt", normalizeTime(session.opt("updated_at")))
                            .put("size", 0)
                            .put("messageCount", messages.length())
                            .put("attachmentCount", 0)
                            .put("pinned", session.optBoolean("pinned", false))
                            .put("imported", false)
                    )
                    .put("messages", messages)
                    .put("truncated", false)
                emit(
                    "dsDetail",
                    JSONObject().put("requestId", requestId).put("ok", true).put("detail", detail)
                )
            } catch (e: Exception) {
                emit(
                    "dsDetail",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "DS 会话读取失败")
                )
            }
        }
    }

    fun dsAction(
        accountId: String,
        sessionId: String,
        action: String,
        title: String,
        pinned: Boolean,
        requestId: String,
    ) {
        worker.execute {
            try {
                val account = find(load(), accountId) ?: throw IllegalStateException("账号不存在")
                val token = account.optString("token")
                if (token.isBlank()) throw IllegalStateException("DS 登录已失效")
                val path: String
                val payload: JSONObject
                when (action) {
                    "rename" -> {
                        if (title.isBlank()) throw IllegalStateException("标题不能为空")
                        path = "/api/v0/chat_session/update_title"
                        payload = JSONObject().put("chat_session_id", sessionId).put("title", title.take(200))
                    }
                    "pin" -> {
                        path = "/api/v0/chat_session/update_pinned"
                        payload = JSONObject().put("chat_session_id", sessionId).put("pinned", pinned)
                    }
                    "delete" -> {
                        path = "/api/v0/chat_session/delete"
                        payload = JSONObject().put("chat_session_id", sessionId)
                    }
                    else -> throw IllegalStateException("未知操作")
                }
                val raw = requestJson(
                    "https://chat.deepseek.com$path",
                    "POST",
                    mapOf(
                        "Authorization" to "Bearer $token",
                        "Content-Type" to "application/json",
                        "Referer" to "https://chat.deepseek.com/",
                        "x-client-platform" to "web",
                        "x-client-version" to "1.0.0",
                    ),
                    payload.toString(),
                )
                val code = raw.optInt("code", 0)
                if (code != 0) throw IllegalStateException(raw.optString("msg", "官方操作失败 $code"))
                val data = raw.optJSONObject("data") ?: raw
                val bizCode = data.optInt("biz_code", 0)
                if (bizCode != 0) throw IllegalStateException(data.optString("biz_msg", "官方操作失败 $bizCode"))
                emit(
                    "dsAction",
                    JSONObject().put("requestId", requestId).put("ok", true).put("action", action)
                )
            } catch (e: Exception) {
                emit(
                    "dsAction",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "官方操作失败")
                )
            }
        }
    }

private val dsStatusRegex = Regex(
        "(?:Found|Read|Searched)\\s+\\d+\\s+web\\s+pages?\\s*|(?:找到|已阅读|搜索到)\\s*\\d+\\s*个网页\\s*",
        RegexOption.IGNORE_CASE,
    )

    private fun stripDsStatus(text: String): String = text.replace(dsStatusRegex, "")

    private fun plainRefUrl(url: String): String = url.substringBefore('#').trimEnd('/')

    private fun dsPublishedAt(value: Any?): String? {
        if (value == null || value == JSONObject.NULL) return null
        val text = value.toString()
        val number = text.toDoubleOrNull()
        if (number != null && number > 0) {
            val ms = if (number < 1e12) (number * 1000).toLong() else number.toLong()
            val format = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US)
            format.timeZone = java.util.TimeZone.getTimeZone("UTC")
            return format.format(java.util.Date(ms))
        }
        return text.take(60).ifBlank { null }
    }

    /** 官方搜索结果 → 客户端可渲染的 web_search_result；保留 cite_index 用于正文引用编号 */
    private fun dsSearchResults(fragment: JSONObject, image: Boolean): JSONArray {
        val output = JSONArray()
        val list = fragment.optJSONArray("results") ?: JSONArray()
        for (i in 0 until minOf(list.length(), 60)) {
            val result = list.optJSONObject(i) ?: continue
            val url = if (image) {
                result.optString("source_page_url", result.optString("url"))
            } else {
                result.optString("url")
            }
            if (url.isBlank()) continue
            output.put(
                JSONObject()
                    .put("type", "web_search_result")
                    .put("title", dsText(result.opt("title")).take(160))
                    .put("url", url.take(600))
                    .put("snippet", dsText(result.opt("snippet")).take(240))
                    .put("site_icon", result.optString("site_icon").ifBlank { null })
                    .put("site_name", result.optString("site_name").ifBlank { null })
                    .put("encrypted_content", "")
                    .put("page_age", dsPublishedAt(result.opt("published_at")))
                    .put("citeIndex", result.optInt("cite_index", 0))
            )
        }
        return output
    }

    /** 官方正文的 [reference:N] / [citation:N] → 客户端来源编号 [citation:M] */
    private fun mapDsCitations(
        text: String,
        references: JSONArray?,
        registry: List<String>,
        byIndex: Map<Int, String>,
    ): String {
        val regex = Regex("\\[(reference|citation):(\\d+)\\]")
        return regex.replace(text) { match ->
            val kind = match.groupValues[1]
            val n = match.groupValues[2].toIntOrNull() ?: -1
            var url = ""
            if (kind == "reference") {
                val ref = references?.optJSONObject(n)
                val urls = ref?.optJSONArray("urls")
                if (urls != null && urls.length() > 0) url = urls.optString(0)
            } else {
                url = byIndex[n] ?: ""
                if (url.isEmpty() && n in 1..registry.size) url = registry[n - 1]
            }
            val at = if (url.isEmpty()) -1 else registry.indexOfFirst { plainRefUrl(it) == plainRefUrl(url) }
            if (at >= 0) "[citation:${at + 1}]" else ""
        }
    }

    private fun buildDsAssistant(item: JSONObject, index: Int): JSONObject? {
        val fragments = item.optJSONArray("fragments") ?: JSONArray()
        val registry = ArrayList<String>()
        val registryKeys = HashSet<String>()
        val byIndex = HashMap<Int, String>()
        for (f in 0 until fragments.length()) {
            val fragment = fragments.optJSONObject(f) ?: continue
            val type = fragment.optString("type")
            if (type != "TOOL_SEARCH" && type != "SEARCH" && type != "TOOL_IMAGE_SEARCH") continue
            val results = dsSearchResults(fragment, type == "TOOL_IMAGE_SEARCH")
            for (r in 0 until results.length()) {
                val result = results.optJSONObject(r) ?: continue
                val url = result.optString("url")
                val key = plainRefUrl(url)
                if (key.isNotEmpty() && registryKeys.add(key)) registry.add(url)
                val cite = result.optInt("citeIndex", 0)
                if (cite > 0 && !byIndex.containsKey(cite)) byIndex[cite] = url
            }
        }
        val thinking = StringBuilder()
        val content = StringBuilder()
        val blocks = JSONArray()
        for (f in 0 until fragments.length()) {
            val fragment = fragments.optJSONObject(f) ?: continue
            val type = fragment.optString("type")
            val raw = fragment.optString("content")
            when (type) {
                "THINK" -> {
                    val text = stripDsStatus(raw)
                    if (text.isNotBlank()) {
                        thinking.append(text)
                        blocks.put(JSONObject().put("type", "thinking").put("thinking", text))
                    }
                }
                "RESPONSE", "TEMPLATE_RESPONSE" -> {
                    val text = mapDsCitations(
                        stripDsStatus(raw),
                        fragment.optJSONArray("references"),
                        registry,
                        byIndex,
                    )
                    if (text.isNotBlank()) {
                        if (content.isNotEmpty()) content.append('\n')
                        content.append(text)
                        blocks.put(
                            JSONObject()
                                .put("type", "text")
                                .put("text", text)
                                .put("isTemplate", type == "TEMPLATE_RESPONSE")
                        )
                    }
                }
                "TIP", "CONTENT_RISK" -> {
                    val text = stripDsStatus(raw)
                    if (text.isNotBlank()) {
                        blocks.put(
                            JSONObject()
                                .put("type", "note")
                                .put("text", text)
                                .put("style", if (type == "CONTENT_RISK") "warning" else "info")
                        )
                    }
                }
                "TOOL_OPEN" -> {
                    val result = fragment.optJSONObject("result") ?: continue
                    val url = result.optString("url")
                    if (url.isBlank()) continue
                    val toolId = "ds-open-$index-$f"
                    val title = result.optString("title").ifBlank { url }.take(160)
                    blocks.put(
                        JSONObject()
                            .put("type", "server_tool_use")
                            .put("id", toolId)
                            .put("name", "deepseek_read_url")
                            .put("input", JSONObject().put("action", "open_page").put("url", url))
                            .put("caller", JSONObject().put("type", "direct"))
                            .put("kind", "read_link")
                    )
                    blocks.put(
                        JSONObject()
                            .put("type", "web_fetch_tool_result")
                            .put("tool_use_id", toolId)
                            .put(
                                "content",
                                JSONObject()
                                    .put("type", "web_fetch_result")
                                    .put("url", url)
                                    .put(
                                        "content",
                                        JSONObject()
                                            .put("type", "document")
                                            .put(
                                                "source",
                                                JSONObject()
                                                    .put("type", "text")
                                                    .put("media_type", "text/plain")
                                                    .put("data", "")
                                            )
                                            .put("title", title)
                                    )
                                    .put("site_icon", result.optString("site_icon").ifBlank { null })
                            )
                            .put("kind", "read_link")
                    )
                }
                "TOOL_SEARCH", "SEARCH", "TOOL_IMAGE_SEARCH" -> {
                    val image = type == "TOOL_IMAGE_SEARCH"
                    val kind = if (image) "image_search" else "search"
                    val results = dsSearchResults(fragment, image)
                    if (results.length() == 0) continue
                    val queries = JSONArray()
                    val queryList = fragment.optJSONArray("queries")
                    if (queryList != null) {
                        for (q in 0 until queryList.length()) {
                            val value = dsText(queryList.opt(q))
                            if (value.isNotBlank()) queries.put(value.take(300))
                        }
                    }
                    val toolId = "ds-search-$index-$f"
                    blocks.put(
                        JSONObject()
                            .put("type", "server_tool_use")
                            .put("id", toolId)
                            .put("name", "deepseek_web_search")
                            .put("input", JSONObject().put("action", "search").put("queries", queries))
                            .put("caller", JSONObject().put("type", "direct"))
                            .put("kind", kind)
                    )
                    blocks.put(
                        JSONObject()
                            .put("type", "web_search_tool_result")
                            .put("tool_use_id", toolId)
                            .put("content", results)
                            .put("kind", kind)
                    )
                }
            }
        }
        if (content.isEmpty() && thinking.isEmpty() && blocks.length() == 0) {
            val fallback = stripDsStatus(item.optString("content"))
            if (fallback.isNotBlank()) {
                content.append(fallback)
                blocks.put(JSONObject().put("type", "text").put("text", fallback))
            }
        }
        if (content.isEmpty() && thinking.isEmpty() && blocks.length() == 0) return null
        val officialId = item.optLong("message_id", item.optLong("id", index.toLong())).toString()
        val message = JSONObject()
            .put("id", officialId)
            .put("role", "assistant")
            .put("content", content.toString())
            .put("thinking", thinking.toString())
            .put("createdAt", normalizeTime(item.opt("inserted_at")))
            .put("status", "done")
            .put("blocks", blocks)
            .put("remoteMessageId", officialId)
        val feedbackRaw = item.optString("feedback_type")
            .ifBlank { item.optJSONObject("feedback")?.optString("type").orEmpty() }
            .ifBlank { item.optString("feedback") }
        when {
            feedbackRaw.contains("GOOD", true) || feedbackRaw.contains("LIKE", true) ->
                message.put("feedback", "like")
            feedbackRaw.contains("BAD", true) || feedbackRaw.contains("DISLIKE", true) ->
                message.put("feedback", "dislike")
        }
        item.optJSONObject("usage_breakdown")?.let { message.put("usageBreakdown", it) }
        val accumulated = item.optLong("accumulated_token_usage", 0)
        if (accumulated > 0) message.put("accumulatedTokenUsage", accumulated)
        return message
    }

    private fun dsHasAnswerText(message: JSONObject): Boolean {
        val blocks = message.optJSONArray("blocks") ?: return false
        for (i in 0 until blocks.length()) {
            val block = blocks.optJSONObject(i) ?: continue
            val type = block.optString("type")
            if (type == "text" && block.optString("text").isNotBlank()) return true
            if (type == "thinking" && (block.optString("thinking") + block.optString("text")).isNotBlank()) return true
        }
        return false
    }

    private fun buildDsMessages(list: JSONArray, session: JSONObject): JSONArray {
        val byId = HashMap<Long, JSONObject>()
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            val id = item.optLong("message_id", item.optLong("id", -1))
            if (id >= 0) byId[id] = item
        }
        val chain = ArrayList<JSONObject>()
        val current = session.optLong("current_message_id", -1)
        var node: JSONObject? = byId[current]
        if (node == null) {
            for (i in 0 until list.length()) list.optJSONObject(i)?.let { chain.add(it) }
        } else {
            val seen = HashSet<Long>()
            while (node != null) {
                val item = node!!
                val id = item.optLong("message_id", item.optLong("id", -1))
                if (!seen.add(id)) break
                chain.add(0, item)
                val parent = item.optLong("parent_id", -1)
                node = if (parent < 0) null else byId[parent]
            }
        }
        val messages = JSONArray()
        chain.forEachIndexed { index, item ->
            val role = item.optString("role").uppercase()
            val fragments = item.optJSONArray("fragments") ?: JSONArray()
            val at = normalizeTime(item.opt("inserted_at"))
            val id = item.optLong("message_id", item.optLong("id", index.toLong())).toString()
            if (role == "USER") {
                val text = StringBuilder()
                val files = JSONArray()
                for (f in 0 until fragments.length()) {
                    val fragment = fragments.optJSONObject(f) ?: continue
                    when (fragment.optString("type")) {
                        "REQUEST" -> {
                            if (text.isNotEmpty()) text.append('\n')
                            text.append(fragment.optString("content"))
                        }
                        "FILE" -> {
                            val fileList = fragment.optJSONArray("files") ?: continue
                            for (k in 0 until fileList.length()) {
                                val entry = fileList.optJSONObject(k) ?: continue
                                val fileId = entry.optString(
                                    "file_id",
                                    entry.optString("id", entry.optString("storage_id"))
                                )
                                val fileName = entry.optString("file_name", "附件").take(160)
                                val mime = entry.optString("mime_type")
                                val byExtension = Regex(
                                    "\\.(png|jpe?g|webp|gif|bmp|heic|heif)$",
                                    RegexOption.IGNORE_CASE,
                                ).containsMatchIn(fileName)
                                val isImage = entry.optBoolean("is_image", false) ||
                                    mime.startsWith("image/", ignoreCase = true) ||
                                    byExtension
                                val signed = entry.optString("signed_path")
                                val fileUrl = if (signed.isBlank()) {
                                    ""
                                } else {
                                    val sep = if (signed.contains("?")) "&" else "?"
                                    "https://files.deepseek.com/api$signed${sep}ty=${if (isImage) "p" else "r"}"
                                }
                                files.put(
                                    JSONObject()
                                        .put("id", fileId)
                                        .put("name", fileName)
                                        .put("mime", mime)
                                        .put("size", entry.optLong("file_size", 0))
                                        .put("isImage", isImage)
                                        .put("archived", false)
                                        .put("url", fileUrl)
                                )
                            }
                        }
                    }
                }
                if (text.isEmpty() && files.length() == 0) return@forEachIndexed
                messages.put(
                    JSONObject()
                        .put("id", id)
                        .put("role", "user")
                        .put("content", text.toString())
                        .put("createdAt", at)
                        .put("files", files)
                        .put("remoteMessageId", id)
                )
            } else {
                val activeOfficialId = item.optLong("message_id", item.optLong("id", -1))
                val parentId = item.optLong("parent_id", -1)
                val siblings = ArrayList<JSONObject>()
                for (s in 0 until list.length()) {
                    val candidate = list.optJSONObject(s) ?: continue
                    if (candidate.optString("role").uppercase() != "ASSISTANT") continue
                    if (candidate.optLong("parent_id", -1) != parentId) continue
                    val frags = candidate.optJSONArray("fragments")
                    if (frags == null || frags.length() == 0) continue
                    siblings.add(candidate)
                }
                if (siblings.none { it.optLong("message_id", it.optLong("id", -1)) == activeOfficialId }) {
                    siblings.add(item)
                }
                siblings.sortBy { normalizeTime(it.opt("inserted_at")) }
                val built = ArrayList<JSONObject>()
                for ((order, sibling) in siblings.withIndex()) {
                    buildDsAssistant(sibling, order)?.let { built.add(it) }
                }
                if (built.isEmpty()) return@forEachIndexed
                // 官方落库过程中会短暂出现没有正文的兄弟消息：不当作版本
                val completeIndexes = built.indices.filter { dsHasAnswerText(built[it]) }
                var activeIndex = built
                    .indexOfFirst { it.optString("remoteMessageId") == activeOfficialId.toString() }
                    .coerceAtLeast(0)
                // 官方刚生成时当前分支可能还是空壳：先用已有正文的姐妹回答兜底
                if (!dsHasAnswerText(built[activeIndex])) {
                    val fallbackIndex = completeIndexes.lastOrNull()
                    if (fallbackIndex != null) activeIndex = fallbackIndex
                }
                val message = built[activeIndex]
                val versionIndexes = if (completeIndexes.isNotEmpty()) completeIndexes else listOf(activeIndex)
                // 同一提问下的全部官方回答 = 重新生成版本，客户端据此展示版本切换
                if (versionIndexes.size > 1) {
                    val versions = JSONArray()
                    for (index in versionIndexes) {
                        val version = built[index]
                        val versionOfficialId = version.optString("remoteMessageId")
                        val versionJson = JSONObject()
                            .put("id", "v_$versionOfficialId")
                            .put("content", version.optString("content"))
                            .put("thinking", version.optString("thinking"))
                            .put("blocks", version.optJSONArray("blocks") ?: JSONArray())
                            .put("createdAt", version.optLong("createdAt"))
                            .put("remoteMessageId", versionOfficialId)
                        version.optJSONObject("usageBreakdown")?.let {
                            versionJson.put("usageBreakdown", it)
                        }
                        val versionAccumulated = version.optLong("accumulatedTokenUsage", 0)
                        if (versionAccumulated > 0) {
                            versionJson.put("accumulatedTokenUsage", versionAccumulated)
                        }
                        versions.put(versionJson)
                    }
                    message.put("versions", versions)
                    message.put("activeVersionId", "v_" + message.optString("remoteMessageId"))
                }
                messages.put(message)
            }
        }
        return messages
    }

    private fun dsClientLocale(): String {
        val saved = context.getSharedPreferences("ds_settings", Context.MODE_PRIVATE)
            .getString("web_locale", "")
            .orEmpty()
        if (saved.startsWith("en", ignoreCase = true)) return "en_US"
        if (saved.startsWith("zh", ignoreCase = true)) return "zh_CN"
        val tag = java.util.Locale.getDefault().toLanguageTag().replace('-', '_')
        return if (tag.isBlank() || tag == "und") "zh_CN" else tag
    }

    private fun dsClientTimezoneOffset(): String {
        val millis = java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis())
        return (millis / 1000).toString()
    }

    private fun requestJson(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String? = null,
    ): JSONObject {
        val merged = LinkedHashMap<String, String>()
        merged.putAll(headers)
        merged["x-client-bundle-id"] = "com.deepseek.chat"
        merged["x-client-platform"] = "web"
        merged["x-client-version"] = "2.10.2"
        merged["x-client-locale"] = dsClientLocale()
        merged["x-client-timezone-offset"] = dsClientTimezoneOffset()
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 12_000
            readTimeout = 12_000
            setRequestProperty("Accept", "application/json")
            setRequestProperty(
                "User-Agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 deeplink-app",
            )
            merged.forEach { (key, value) -> setRequestProperty(key, value) }
        }
        try {
            if (body != null) {
                connection.doOutput = true
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val stream: InputStream = if (connection.responseCode in 200..299) {
                connection.inputStream
            } else {
                connection.errorStream ?: connection.inputStream
            }
            val text = stream.bufferedReader().use { it.readText() }
            if (connection.responseCode !in 200..299) {
                throw IllegalStateException("HTTP ${connection.responseCode}")
            }
            return JSONObject(text)
        } finally {
            connection.disconnect()
        }
    }
}
