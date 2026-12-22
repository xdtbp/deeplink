import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
rmSync(path.join(root, "dist"), { recursive: true, force: true });
const cli = path.join(root, "node_modules", "@rspack", "cli", "bin", "rspack.js");
const result = spawnSync(process.execPath, [cli, "build", "-c", "rspack.config.ts"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "production" },
});
if (result.status === 0) {
  // MyGo 生成的网络安全配置只放行 localhost；中继多为局域网 http，构建前用应用内覆写版本（允许明文）替换
  const repoRoot = path.resolve(root, "..");
  const source = path.join(root, "scripts", "android", "mygo_network_security.xml");
  if (existsSync(path.join(repoRoot, "mygo.config.ts")) && existsSync(source)) {
    for (const variant of ["release", "debug"]) {
      const dir = path.join(repoRoot, ".mygo", "android", "app", "src", variant, "res", "xml");
      mkdirSync(dir, { recursive: true });
      cpSync(source, path.join(dir, "mygo_network_security.xml"));
    }
  }
}
process.exit(result.status ?? 1);
