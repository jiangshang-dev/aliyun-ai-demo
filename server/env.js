import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'

const root = process.cwd()
// Windows 的 cmd 不支持 APP_ENV=development 这种前缀，改由启动参数设置。
const production = process.argv.includes('--production')
if (!process.env.APP_ENV) {
  process.env.APP_ENV = production ? 'production' : 'development'
}
if (production) process.env.NODE_ENV = 'production'
const appEnv = process.env.APP_ENV

for (const name of ['.env', `.env.${appEnv}`, '.env.local', `.env.${appEnv}.local`]) {
  const file = path.join(root, name)
  if (fs.existsSync(file)) dotenv.config({ path: file, override: true })
}

export { appEnv, root }
