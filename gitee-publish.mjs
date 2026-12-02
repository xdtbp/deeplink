import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 把当前快照推到 Gitee 镜像仓库，并建同名 Release + 上传 APK。
 *
 * 用法：GITEE_TOKEN=xxxx node gitee-publish.mjs
 * 令牌需要 projects 权限（写仓库 + 发行版）。
 */

const TOKEN = process.env.GITEE_TOKEN
if (!TOKEN) {
  console.error('缺少 GITEE_TOKEN（Gitee → 设置 → 私人令牌，勾选 projects）')
  process.exit(1)
}

const OWNER = 'xdtbp'
const REPO = 'dafeiyu'
const BRANCH = 'main'
const REMOTE = `https://gitee.com/${OWNER}/${REPO}.git`
const API = `https://gitee.com/api/v5/repos/${OWNER}/${REPO}`

const gradle = fs.readFileSync('ds-app/app/build.gradle.kts', 'utf8')
const VERSION = /versionName\s*=\s*"([^"]+)"/.exec(gradle)?.[1]
if (!VERSION) {
  console.error('读不到 versionName')
  process.exit(1)
}
const APK = `DaFeiYu-v${VERSION}.apk`
if (!fs.existsSync(APK)) {
  console.error(`缺少 ${APK}，先构建并复制到仓库根目录`)
  process.exit(1)
}

const changelog = fs.readFileSync('CHANGELOG.md', 'utf8').replace(/\r\n/g, '\n')
// 取第一个版本段的主体：文件本身以 `## 1.0.0` 开头，用 split('\n## ') 会错位到下一段；
// 也要在一级标题 `# 更新记录` 处收尾，否则会把整份历史一起带进 release body
const section = /^##[^\n]*\n([\s\S]*?)(?=\n#{1,2}\s|$)/.exec(changelog)?.[1]?.trim() ?? ''
const releaseBody = [
  section,
  '',
  '---',
  '',
  `- 新仓库（Gitee）：https://gitee.com/xdtbp/deeplink`,
  `- 新仓库（GitHub）：https://github.com/xdtbp/deeplink`,
  `- 本页（旧仓库存档）：https://gitee.com/${OWNER}/${REPO}/releases/tag/v${VERSION}`,
].join('\n')

// 令牌走 http.extraheader，不写进 remote URL，避免报错时把令牌打进日志
const basic = Buffer.from(`${OWNER}:${TOKEN}`).toString('base64')
const git = (args, cwd) =>
  execFileSync(
    'git',
    ['-c', `http.https://gitee.com/.extraheader=Authorization: Basic ${basic}`, ...args],
    { cwd, stdio: 'pipe', encoding: 'utf8' }
  )

const files = JSON.parse(fs.readFileSync('publish-files.json', 'utf8'))
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gitee-push-'))
const repo = path.join(work, 'repo')
fs.mkdirSync(repo)

let cloned = false
try {
  git(['clone', '--quiet', '--depth', '1', '--branch', BRANCH, REMOTE, repo], work)
  cloned = true
  console.log('已克隆现有仓库（保留历史）')
} catch {
  console.log('远端为空或首次推送，改用全新快照')
  git(['init', '--quiet', '--initial-branch', BRANCH], repo)
  git(['remote', 'add', 'origin', REMOTE], repo)
}

if (cloned) {
  git(['rm', '-r', '--quiet', '--ignore-unmatch', '.'], repo)
}

for (const rel of files) {
  const target = path.join(repo, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(path.resolve(rel), target)
}
console.log('快照文件:', files.length)

git(['add', '-A'], repo)
const status = git(['status', '--porcelain'], repo).trim()
if (!status) {
  console.log('内容无变化，跳过 commit')
} else {
  git(['-c', 'user.name=xdtbp', '-c', 'user.email=xdtbp@users.noreply.github.com', 'commit', '--quiet', '-m', `release: v${VERSION}`], repo)
  console.log('commit 完成')
}
git(['tag', '-f', `v${VERSION}`], repo)
git(['push', '--quiet', '--force', 'origin', `HEAD:${BRANCH}`, '--tags'], repo)
console.log('分支与标签已推送')

const api = async (p, init = {}) => {
  const res = await fetch(`${API}${p}`, {
    ...init,
    headers: {
      Authorization: `token ${TOKEN}`,
      Accept: 'application/json',
      ...(init.headers ?? {}),
    },
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  if (!res.ok) {
    throw new Error(`${init.method ?? 'GET'} ${p} → ${res.status} ${String(text).slice(0, 300)}`)
  }
  return json
}

// 已存在同 tag 的发行版就复用，避免重复发布会报 400
const existing = await api('/releases')
const hit = Array.isArray(existing) ? existing.find((item) => item.tag_name === `v${VERSION}`) : null
const release =
  hit ??
  (await api('/releases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: `v${VERSION}`,
      name: `v${VERSION}`,
      body: releaseBody,
      target_commitish: BRANCH,
      prerelease: false,
    }),
  }))
console.log('Release:', release.html_url ?? release.tag_name)

const hasApk = Array.isArray(release.assets)
  ? release.assets.some((asset) => (asset.name ?? asset.file_name) === APK)
  : false
if (hasApk) {
  console.log('APK 已存在，跳过上传')
} else {
  const buf = fs.readFileSync(APK)
  const form = new FormData()
  form.append('file', new Blob([buf]), APK)
  const res = await fetch(`${API}/releases/${release.id}/attach_files`, {
    method: 'POST',
    headers: { Authorization: `token ${TOKEN}` },
    body: form,
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`上传 APK 失败 ${res.status} ${text.slice(0, 300)}`)
  }
  console.log('APK:', APK, buf.length, 'bytes')
}

fs.rmSync(work, { recursive: true, force: true })
console.log('完成：', `https://gitee.com/${OWNER}/${REPO}/releases/tag/v${VERSION}`)
