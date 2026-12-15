import fs from 'node:fs'
import path from 'node:path'

const TOKEN = process.env.GITHUB_TOKEN
if (!TOKEN) {
  console.error('缺少 GITHUB_TOKEN')
  process.exit(1)
}
const OWNER = 'xdtbp'
const REPO = 'DaFeiYu'
const BRANCH = 'main'

// 版本号以安卓构建配置为准，避免脚本里的硬编码落后于实际包
const gradle = fs.readFileSync('ds-app/app/build.gradle.kts', 'utf8')
const VERSION = /versionName\s*=\s*"([^"]+)"/.exec(gradle)?.[1]
if (!VERSION) {
  console.error('读不到 versionName')
  process.exit(1)
}
const APK = 'ds-app/app/build/outputs/apk/debug/app-arm64-v8a-debug.apk'
const ASSET_NAME = `DaFeiYu-v${VERSION}.apk`

const api = async (p, init = {}) => {
  // 弱网环境（国内直连/代理）常见连接超时与 ECONNRESET，同一请求重试几次，
  // blob 创建是幂等的（相同内容相同 sha），重试不会产生重复数据
  let lastError = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** (attempt - 1)))
    }
    try {
      const res = await fetch(`https://api.github.com${p}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
      })
      const text = await res.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { json = text }
      if (!res.ok) {
        // 4xx 是请求本身的问题（400/401/403…），重试无意义
        if (res.status >= 500) {
          lastError = new Error(`${init.method ?? 'GET'} ${p} → ${res.status} ${text.slice(0, 300)}`)
          continue
        }
        throw new Error(`${init.method ?? 'GET'} ${p} → ${res.status} ${text.slice(0, 300)}`)
      }
      return json
    } catch (error) {
      if (error instanceof TypeError) {
        // fetch 网络层失败（超时/重置），可重试
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError ?? new Error('请求失败')
}


// 1. 当前 head
const ref = await api(`/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`)
const headSha = ref.object.sha
const headCommit = await api(`/repos/${OWNER}/${REPO}/git/commits/${headSha}`)
console.log('远端 head:', headSha.slice(0, 7), '—', headCommit.message.split('\n')[0])

// 2. 本次要推送的文件
const files = JSON.parse(fs.readFileSync('publish-files.json', 'utf8'))
console.log('待推送文件:', files.length)

// 3. 建 blob
const tree = []
for (const rel of files) {
  const buf = fs.readFileSync(path.resolve(rel))
  const blob = await api(`/repos/${OWNER}/${REPO}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: buf.toString('base64'), encoding: 'base64' }),
  })
  tree.push({ path: rel, mode: '100644', type: 'blob', sha: blob.sha })
  console.log('  blob', rel, blob.sha.slice(0, 7))
}

// 4. 建 tree / commit
const newTree = await api(`/repos/${OWNER}/${REPO}/git/trees`, {
  method: 'POST',
  body: JSON.stringify({ base_tree: headCommit.tree.sha, tree }),
})
const changelog = fs.readFileSync('CHANGELOG.md', 'utf8').replace(/\r\n/g, '\n')
// 取第一个版本段的主体：文件本身以 `## 1.0.0` 开头，用 split('\n## ') 会错位到下一段；
// 也要在一级标题 `# 更新记录` 处收尾，否则会把整份历史一起带进 release body
const section = /^##[^\n]*\n([\s\S]*?)(?=\n#{1,2}\s|$)/.exec(changelog)?.[1]?.trim() ?? ''
const commit = await api(`/repos/${OWNER}/${REPO}/git/commits`, {
  method: 'POST',
  body: JSON.stringify({
    message: `release: v${VERSION}`,
    tree: newTree.sha,
    parents: [headSha],
  }),
})
console.log('新 commit:', commit.sha)

// 5. 更新分支
await api(`/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`, {
  method: 'PATCH',
  body: JSON.stringify({ sha: commit.sha, force: false }),
})
console.log('分支已更新')

// 6. 建 Release（正式版：非 draft、非 prerelease、标记 latest）
const body = [
  section,
  '',
  '---',
  '',
  `- 新仓库（GitHub）：https://github.com/xdtbp/deeplink`,
  `- 新仓库（Gitee，国内）：https://gitee.com/xdtbp/deeplink`,
  `- 本页（旧仓库存档）：https://github.com/${OWNER}/${REPO}/releases/tag/v${VERSION}`,
].join('\n')
const release = await api(`/repos/${OWNER}/${REPO}/releases`, {
  method: 'POST',
  body: JSON.stringify({
    tag_name: `v${VERSION}`,
    target_commitish: commit.sha,
    name: `v${VERSION}`,
    body,
    draft: false,
    prerelease: false,
    make_latest: 'true',
  }),
})
console.log('Release:', release.html_url, 'prerelease =', release.prerelease)

// 7. 上传 APK
const apkBuf = fs.readFileSync(APK)
const uploadRes = await fetch(`https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${ASSET_NAME}`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Length': String(apkBuf.length),
  },
  body: apkBuf,
})
if (!uploadRes.ok) throw new Error(`上传 APK 失败 ${uploadRes.status} ${(await uploadRes.text()).slice(0, 300)}`)
const asset = await uploadRes.json()
console.log('APK:', asset.name, asset.size, 'bytes →', asset.browser_download_url)
