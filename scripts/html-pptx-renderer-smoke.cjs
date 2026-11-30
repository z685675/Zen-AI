// Run with the repository's Electron binary: electron scripts/html-pptx-renderer-smoke.cjs <prototype decks dir> <output dir>
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow } = require('electron')
const AdmZip = require('adm-zip')
const sharp = require('sharp')

require('tsx/cjs/api').register({ tsconfig: path.join(__dirname, '../tsconfig.node.json') })
const {
  auditAndPreviewHtmlSlides,
  exportHtmlToPptxBuffer
} = require('../src/main/mcpServers/assistantHtmlPptxRenderer.ts')
const { postProcessCjkSafePptx } = require('../src/main/mcpServers/assistantHtmlPptxPostProcess.ts')
const { verifyGeneratedOutput } = require('../src/main/mcpServers/assistantOutputValidation.ts')

const [decksDir, outputDir] = process.argv.slice(-2).map((arg) => path.resolve(arg))

async function checkDeck(name) {
  const options = { htmlPath: path.join(decksDir, name + '.html'), allowedRoots: [decksDir] }
  const preview = await auditAndPreviewHtmlSlides({ ...options, pages: [1, 2, 3, 4, 5] })
  assert.equal(preview.slideCount, 5)
  assert.equal(preview.pagePngsBase64.length, 5)
  const sheet = Buffer.from(preview.contactSheetPngBase64, 'base64')
  const { width, height } = await sharp(sheet).metadata()
  assert.deepEqual([width, height], [1920, 776])
  await fs.writeFile(path.join(outputDir, name + '.png'), sheet)
  const screenshots = new Set()
  for (const { base64 } of preview.pagePngsBase64) {
    const page = sharp(Buffer.from(base64, 'base64'))
    const { width, height } = await page.metadata()
    assert.deepEqual([width, height], [1920, 1080])
    assert(
      (await page.stats()).channels.some((channel) => channel.stdev > 5),
      name + ' contains a blank page'
    )
    screenshots.add(base64)
  }
  assert.equal(screenshots.size, 5, 'Every screenshot must represent a different slide')
  assert.equal(BrowserWindow.getAllWindows().length, 0)

  const raw = await exportHtmlToPptxBuffer(options)
  const buffer = await postProcessCjkSafePptx(raw.buffer)
  await verifyGeneratedOutput({ format: 'pptx', buffer, expectedSlides: 5, renderValidation: 'skip' })
  const zip = new AdmZip(buffer)
  const notes = zip.getEntries().filter(({ entryName }) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(entryName))
  assert.equal(notes.length, 5)
  assert.match(notes[0].getData().toString('utf8'), /开场页|浅色杂志/)
  if (name === '02-brand-consulting') assert.match(zip.readAsText('ppt/slides/slide4.xml'), /<a:tbl>/)
  await fs.writeFile(path.join(outputDir, name + '.pptx'), buffer)
  assert.equal(BrowserWindow.getAllWindows().length, 0)
  process.stdout.write(name + ': 5 distinct nonblank pages, 5 notes, valid PPTX (' + buffer.length + ' bytes)\n')
}

async function checkIsolation() {
  const root = path.join(outputDir, 'isolated')
  await fs.mkdir(root, { recursive: true })
  const server = http.createServer((_request, response) => {
    requests++
    response.end()
  })
  let requests = 0
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const remote = 'http://127.0.0.1:' + server.address().port
  try {
    const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
    const external = path.join(outputDir, 'outside.png')
    await fs.writeFile(external, image)
    await fs.writeFile(path.join(root, 'inside.png'), image)
    await fs.writeFile(path.join(root, 'local.css'), '.slide { width: 1920px; height: 1080px; background: #223344; }')
    const htmlPath = path.join(root, 'isolation.html')
    await fs.writeFile(
      htmlPath,
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="local.css">' +
        '<style>body{margin:0}.slide{position:relative;overflow:hidden}img{display:block;width:16px;height:16px;color:#223344}</style>' +
        '<section class="slide"><img src="inside.png"><img src="' +
        pathToFileURL(external).href +
        '">' +
        '<img src="' +
        remote +
        '/image"><link rel="stylesheet" href="' +
        remote +
        '/style">' +
        '<script>document.body.style.backgroundColor="red";document.querySelector(".slide").style.width="999px";fetch("' +
        remote +
        '/script")</script>' +
        '<div style="position:absolute;left:1910px;width:200px;height:18px;overflow:hidden">overflow audit fixture<br>text on line two</div></section>'
    )
    const options = { htmlPath, allowedRoots: [root], pages: [1] }
    const preview = await auditAndPreviewHtmlSlides(options)
    assert.equal(preview.audit[0].width, 1920)
    assert(preview.audit[0].warnings.some((warning) => warning.includes('outside slide bounds')))
    assert(preview.audit[0].warnings.some((warning) => warning.includes('Clipped vertical text')))
    const { data, info } = await sharp(Buffer.from(preview.pagePngsBase64[0].base64, 'base64'))
      .raw()
      .toBuffer({ resolveWithObject: true })
    const pixel = (x, y) =>
      data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)
    assert.deepEqual([...pixel(8, 8)], [255, 0, 0], 'authorized local image should render')
    assert.notDeepEqual([...pixel(8, 24)], [255, 0, 0], 'out-of-root image should be blocked')
    assert.equal(requests, 0)
    await assert.rejects(auditAndPreviewHtmlSlides({ ...options, allowedRoots: [decksDir] }), /authorized workspace/)
    const raw = await exportHtmlToPptxBuffer(options)
    assert(
      new AdmZip(raw.buffer).getEntries().some(({ entryName }) => /^ppt\/media\/.+\.png$/.test(entryName)),
      'authorized image should be embedded'
    )
    assert.equal(requests, 0)

    const active = auditAndPreviewHtmlSlides(options)
    const controller = new AbortController()
    const queued = auditAndPreviewHtmlSlides({ ...options, signal: controller.signal })
    controller.abort(new Error('Queued smoke cancellation'))
    await assert.rejects(queued, /Queued smoke cancellation/)
    await active
    const runningController = new AbortController()
    const running = auditAndPreviewHtmlSlides({ ...options, signal: runningController.signal })
    while (BrowserWindow.getAllWindows().length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    runningController.abort(new Error('Running smoke cancellation'))
    await assert.rejects(running, /Running smoke cancellation/)
    await auditAndPreviewHtmlSlides(options)
    assert.equal(requests, 0)
    assert.equal(BrowserWindow.getAllWindows().length, 0)
    process.stdout.write(
      'Isolation: local assets rendered and embedded, zero network hits, overflow audited, cancellations and cleanup passed\n'
    )
  } finally {
    server.close()
  }
}

app.on('window-all-closed', () => {})
app
  .whenReady()
  .then(async () => {
    assert(decksDir && outputDir, 'Expected prototype decks and output directories')
    await fs.mkdir(outputDir, { recursive: true })
    await checkDeck('01-zen-ai-launch')
    await checkDeck('02-brand-consulting')
    await checkIsolation()
    app.exit(0)
  })
  .catch((error) => {
    process.stderr.write(String(error.stack || error) + '\n')
    app.exit(1)
  })
