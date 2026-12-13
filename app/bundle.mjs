import {createHash} from 'node:crypto'
import {createReadStream, readFileSync, lstatSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'

const app = fileURLToPath(new URL('.', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('./bundle.json', import.meta.url), 'utf8'))
const entry = 'ungoogled-chromium/chrome.exe'
export const release = manifest.version

export class BundleError extends Error {
  constructor(file) {
    super('Missing or changed package file: ' + file + '. Extract the entire Web Surfer ZIP into a new folder.')
  }
}

function checkFile(name) {
  const path = join(app, name)
  const info = lstatSync(path, {throwIfNoEntry: false})
  if (!info?.isFile() || info.size !== manifest.files[name][0]) throw new BundleError(name)
  return path
}

// The only supported host browser is the portable build shipped alongside this file.
export function bundledBrowser() {
  const root = lstatSync(join(app, 'ungoogled-chromium'), {throwIfNoEntry:false})
  if (!root?.isDirectory()) throw new BundleError('ungoogled-chromium')
  const exe = checkFile(entry)
  const hash = createHash('sha256').update(readFileSync(exe)).digest('hex')
  if (hash !== manifest.files[entry][1]) throw new BundleError(entry)
  for (const name of ['chrome.dll', 'chrome_elf.dll', 'icudtl.dat', 'resources.pak', 'v8_context_snapshot.bin']) {
    checkFile('ungoogled-chromium/' + name)
  }
  return exe
}

// Full validation is available in Check Web Surfer without delaying each session.
export async function verifyBundle() {
  bundledBrowser()
  for (const [name, [, expected]] of Object.entries(manifest.files)) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(checkFile(name))) hash.update(chunk)
    if (hash.digest('hex') !== expected) throw new BundleError(name)
  }
  return Object.keys(manifest.files).length
}
