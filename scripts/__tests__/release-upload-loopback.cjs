const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const YAML = require('yaml')
const { checkReleaseDownload, releaseDownloadConfig } = require('../verify-release-downloads.js')
const bash =
  process.env.TEST_RELEASE_BASH || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash')
const bytes = Buffer.from('MZ synthetic release installer fixture')
const name = 'Zen-AI-1.2.4-windows-x64-setup.exe'

async function server(handler, run) {
  const local = http.createServer(handler)
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve))
  try {
    return await run('http://127.0.0.1:' + local.address().port)
  } finally {
    local.closeAllConnections()
    await new Promise((resolve) => local.close(resolve))
  }
}

void test('validates 200 and 206, redirects and malformed candidate responses', async () => {
  let contacted = 0
  await server(
    (_req, res) => {
      contacted++
      res.end('unexpected')
    },
    (blocked) =>
      server(
        (req, res) => {
          if (req.url === '/redirect') return res.writeHead(302, { location: '/206' }).end()
          if (req.url === '/200') return res.writeHead(200, { 'content-length': bytes.length }).end(bytes)
          if (req.url === '/206')
            return res
              .writeHead(206, { 'content-range': 'bytes 0-7/' + bytes.length, 'content-length': 8 })
              .end(bytes.subarray(0, 8))
          if (req.url === '/302') return res.writeHead(302, { location: blocked + '/must-not-request' }).end()
          if (req.url === '/html')
            return res.writeHead(200, { 'content-type': 'text/html', 'content-length': bytes.length }).end(bytes)
          if (req.url === '/bad-200') return res.writeHead(200, { 'content-length': bytes.length + 1 }).end(bytes)
          if (req.url === '/bad-206')
            return res.writeHead(206, { 'content-range': 'bytes 0-7/' + (bytes.length + 1) }).end(bytes.subarray(0, 8))
          if (req.url === '/spoof')
            return res.writeHead(206, { 'content-range': 'bytes 0-7/' + bytes.length }).end('<html>!!')
          res.writeHead(206, { 'content-range': 'bytes 0-7/' + bytes.length }).end(bytes.subarray(0, 7))
        },
        async (base) => {
          const prefix = bytes.subarray(0, 8)
          const { validate } = releaseDownloadConfig(base)
          for (const route of ['/200', '/redirect'])
            await checkReleaseDownload(new URL(base + route), bytes.length, prefix, validate)
          for (const [route, error] of [
            ['302', /not permitted/],
            ['html', /HTML/],
            ['bad-200', /Content-Length/],
            ['bad-206', /Content-Range/],
            ['short-206', /Incomplete/],
            ['spoof', /HTML/]
          ])
            await assert.rejects(
              checkReleaseDownload(new URL(base + '/' + route), bytes.length, prefix, validate),
              error
            )
          assert.equal(contacted, 0)
        }
      )
  )
})
function runBash(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(bash, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (data) => (output += data))
    child.stderr.on('data', (data) => (output += data))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
  })
}
const shellPath = (value) =>
  process.platform === 'win32'
    ? value.replace(/^([a-z]):/i, (_, drive) => '/' + drive.toLowerCase()).replaceAll('\\', '/')
    : value
const sshShim = `#!/usr/bin/env bash
set -e
while [[ "$1" == -* ]]; do shift 2; done
[[ "$1" = fixture@primary || "$1" = fixture@feed ]] || exit 99
target="$1"; shift
if [[ "$FAIL_MODE" = disconnect && "$target" = fixture@feed && "$*" = "bash -s -- 'feed'"* ]]; then
  bash -c "$*"
  exit 255
fi
bash -c "$*"
`
const rsyncShim = `#!/usr/bin/env bash
set -e
while [[ "$1" == -* ]]; do
  if [[ "$1" == -e ]]; then shift 2; else shift; fi
done
files=("$@")
dest="\${files[-1]#*:}"
for ((i=0;i<\${#files[@]}-1;i++)); do
  cp -- "\${files[i]}" "$dest"
  if [[ "$FAIL_MODE" = partial && "$dest" == */payload/ ]]; then exit 23; fi
done
`
for (const mode of ['success', 'partial', 'disconnect', 'candidate-failed', 'feed-move-failed']) {
  void test('runs actual upload transaction via local filesystem shims: ' + mode, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-release-'))
    const source = path.join(root, 'source'),
      primary = path.join(root, 'primary'),
      feed = path.join(root, 'feed'),
      bin = path.join(root, 'bin')
    try {
      for (const dir of [source, primary, feed, bin]) await fs.mkdir(dir)
      await fs.writeFile(path.join(bin, 'ssh'), sshShim, { mode: 0o755 })
      await fs.writeFile(path.join(bin, 'rsync'), rsyncShim, { mode: 0o755 })
      await fs.writeFile(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
      await fs.writeFile(path.join(source, name), bytes)
      const sha512 = createHash('sha512').update(bytes).digest('base64')
      const old = 'old feed\n'
      const candidate = YAML.stringify({ version: '1.2.4', files: [{ url: name, sha512, size: bytes.length }] })
      await fs.writeFile(path.join(source, 'latest.yml'), candidate)
      await fs.writeFile(path.join(source, 'latest-alt.yml'), candidate)
      for (const dir of [primary, feed]) await fs.writeFile(path.join(dir, 'latest.yml'), old)
      if (mode === 'feed-move-failed') await fs.mkdir(path.join(feed, 'latest-alt.yml'))
      await fs.writeFile(path.join(primary, name), 'old asset')
      let requests = 0
      await server(
        async (_req, res) => {
          requests++
          assert.equal(await fs.readFile(path.join(primary, 'latest.yml'), 'utf8'), old)
          const data = await fs.readFile(path.join(primary, name))
          if (mode === 'candidate-failed')
            return res.writeHead(200, { 'content-type': 'text/html', 'content-length': data.length }).end(data)
          res.writeHead(200, { 'content-length': data.length }).end(data)
        },
        async (base) => {
          const env = {
            ...process.env,
            LOCAL_RELEASE_BIN: shellPath(bin),
            FAIL_MODE: mode,
            ALI_SSH_HOST: 'primary',
            ALI_SSH_USER: 'fixture',
            ALI_SSH_PORT: '22',
            ALI_DEPLOY_PATH: shellPath(primary),
            META_SSH_HOST: 'feed',
            META_SSH_USER: 'fixture',
            META_SSH_PORT: '22',
            META_DEPLOY_PATH: shellPath(feed),
            RELEASE_ASSETS_DIR: shellPath(source),
            RELEASE_TAG: 'v1.2.4',
            RELEASE_DOWNLOAD_BASE_URL: base,
            RELEASE_DOWNLOAD_ALLOWED_HOSTS: '',
            UPLOAD_PARALLEL_JOBS: '1',
            KEEP_RELEASES: '2'
          }
          const result = await runBash(
            ['-c', 'export PATH="$LOCAL_RELEASE_BIN:$PATH"; bash scripts/upload-release-assets.sh'],
            env
          )
          assert.equal(result.code, mode === 'success' ? 0 : mode === 'disconnect' ? 255 : 1, result.output)
          for (const dir of [primary, feed]) {
            assert.equal(
              await fs.readFile(path.join(dir, 'latest.yml'), 'utf8'),
              mode === 'success' ? candidate : old,
              result.output
            )
            assert.equal(
              (await fs.readdir(dir)).some((file) => file.startsWith('.zen-release-')),
              false,
              result.output
            )
          }
          assert.equal(
            await fs.readFile(path.join(primary, name), 'utf8'),
            mode === 'success' ? bytes.toString() : 'old asset'
          )
          assert.equal(requests, mode === 'partial' ? 0 : 1, result.output)
        }
      )
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
}
