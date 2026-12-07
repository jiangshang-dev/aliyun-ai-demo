import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'

const root = process.cwd()
const appEnv = process.env.APP_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development')

for (const name of ['.env', `.env.${appEnv}`, '.env.local', `.env.${appEnv}.local`]) {
  const file = path.join(root, name)
  if (fs.existsSync(file)) dotenv.config({ path: file, override: true })
}

export { appEnv, root }
