import { existsSync, renameSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const source = resolve(scriptDir, '../dist/index.html')
const destination = resolve(scriptDir, '../dist/studio.html')

if (!existsSync(source)) {
  throw new Error('Vite did not generate dist/index.html')
}

if (existsSync(destination)) {
  throw new Error('dist/studio.html already exists before the rename step')
}

renameSync(source, destination)
