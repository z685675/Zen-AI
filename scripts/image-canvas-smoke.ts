import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import { build } from 'vite'

// A real Electron smoke check with an isolated userData directory and local
// mock upstream. It never reads user providers or sends paid model requests.
async function main() {
  const workbench = true
  const benchmark = process.argv.includes('--benchmark')
  const packagedIndex = process.argv.indexOf('--packaged-app')
  const packagedApp = packagedIndex >= 0 ? process.argv[packagedIndex + 1] : undefined
  if (packagedIndex >= 0 && (!packagedApp || !packagedApp.endsWith('.asar')))
    throw new Error('--packaged-app requires the path to app.asar')
  const artifactsIndex = process.argv.indexOf('--artifacts-dir')
  const artifactsPath = artifactsIndex >= 0 ? process.argv[artifactsIndex + 1] : '../workspace-docs/artifacts'
  if (!artifactsPath || artifactsPath.startsWith('--')) throw new Error('--artifacts-dir requires a directory')
  const artifacts = resolve(artifactsPath)
  mkdirSync(artifacts, { recursive: true })
  mkdirSync(resolve('local'), { recursive: true })
  const directory = mkdtempSync(resolve('local/image-canvas-smoke-'))
  const root = process.cwd()
  const data = mkdtempSync(resolve(tmpdir(), 'zen-image-canvas-smoke-'))
  writeFileSync(
    resolve(directory, 'logger.ts'),
    `export const loggerService = { withContext: () => ({ info: () => {}, warn: () => {}, error: (...args: unknown[]) => process.stderr.write(String(args[1]) + '\\n') }) }`
  )
  writeFileSync(
    resolve(directory, 'entry.ts'),
    `
import { app, BrowserWindow } from 'electron'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { WebSocketServer } from 'ws'
import { ImageCanvasService } from ${JSON.stringify(resolve('src/main/services/ImageCanvasService.ts').replaceAll('\\', '/'))}
app.disableHardwareAcceleration()
app.setPath('userData', ${JSON.stringify(data)})
app.whenReady().then(async () => {
 let server
 try {
  const image = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="960" height="640"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#dce4ff"/><stop offset="1" stop-color="#f7e8dd"/></linearGradient></defs><rect width="960" height="640" fill="url(#g)"/><circle cx="690" cy="190" r="90" fill="#f8f6ef"/><path d="M0 480L260 220 510 480 690 300 960 540V640H0Z" fill="#a3b2d5"/><path d="M0 580L300 420 590 550 780 440 960 520V640H0Z" fill="#788da9"/><text x="46" y="66" font-family="Arial" font-size="24" fill="#425272">OFFLINE TEST IMAGE</text></svg>')).png().toBuffer()
  let calls=0
  let videoCalls=0
  let visionCalls=0
  let enhanceCalls=0
  const variants=await Promise.all(['#f7c673','#84c3ea'].map(color=>sharp(image).composite([{input:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="960" height="640"><circle cx="690" cy="190" r="90" fill="'+color+'"/><path d="M0 480L260 220 510 480" fill="'+color+'"/></svg>')}]).png().toBuffer()))
  server=createServer((req,res)=>{
   if(req.headers.authorization==='Bearer offline-test-key' && req.url==='/v1/vision/enhance-prompt' && req.method==='POST'){
    const chunks=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{
     enhanceCalls++;
     res.setHeader('Content-Type','application/json');
     res.end(JSON.stringify({prompt:'一只在阳光温暖的木质窗台上慵懒打盹的橘猫，柔和逆光勾勒金色绒毛，浅景深电影质感。',mode:'text2img',model:'qwen3-vl-plus',duration_ms:42}))
    });
    return
   }
   if(req.headers.authorization==='Bearer offline-test-key' && req.url==='/v1/chat/completions' && req.method==='POST'){
    const chunks=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{
     const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
     if(body.model!=='qwen3-vl-plus'||body.enable_thinking!==false||req.headers['x-image-studio']){res.writeHead(400).end();return}
     const sysText=String(body.messages?.[0]?.content||'');
     if(sysText.includes('visual prompt enhancement assistant')){
      enhanceCalls++;
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({prompt:'一只在阳光温暖的木质窗台上慵懒打盹的橘猫，柔和逆光勾勒金色绒毛，浅景深电影质感。'})}}]}))
      return
     }
     visionCalls++;
     res.setHeader('Content-Type','application/json');
     res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({elements:[{label:'太阳',category:'lighting',description:'右上角圆日',box:{x1:610,y1:140,x2:820,y2:450}},{label:'远山',category:'background',description:'蓝色山脉',box:{x1:40,y1:340,x2:540,y2:820}}]})}}]}))
    });
    return
   }
   if(req.headers.authorization==='Bearer offline-test-key' && req.url==='/v1/videos' && req.method==='POST'){
    const chunks=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{
     const body=Buffer.concat(chunks).toString('latin1');
     if(!req.headers['content-type']?.startsWith('multipart/form-data;')||!body.includes('test/custom-alias')||!body.includes('name="input_reference"')||!body.includes('1280x720')){
      res.writeHead(400).end();return
     }
     videoCalls++;
     res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'fixture-video',status:'queued'}))
    });
    return
   }
   if(req.headers.authorization==='Bearer offline-test-key' && req.url==='/v1/videos/fixture-video'){
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'fixture-video',status:'completed'}));return
   }
   if(req.headers.authorization==='Bearer offline-test-key' && req.url==='/v1/videos/fixture-video/content'){
    res.setHeader('Content-Type','video/mp4');res.end(Buffer.from('00000014667479706d70343200000000','hex'));return
   }
   if(req.headers.authorization==='Bearer offline-test-key' && req.url==='/v1/audio/transcribe' && req.method==='POST'){
    req.resume();
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({text:'离线语音转写成功',model:'SenseVoiceSmall',duration:1.2,language:'zh'}));
    return
   }
   if(!['/v1/images/generations','/v1/images/edits'].includes(req.url) || req.headers.authorization!=='Bearer offline-test-key'){res.writeHead(400);res.end();return}
   calls++;req.resume();res.setHeader('Content-Type','application/json');res.end(JSON.stringify({data:[{b64_json:(variants[calls-6]||image).toString('base64')}]}))
  })
  const wss=new WebSocketServer({server,path:'/v1/audio/stream'})
  wss.on('connection',(ws)=>{
   ws.on('message',(data,isBinary)=>{
    if(!isBinary){
     const msg=JSON.parse(String(data))
     if(msg.type==='start') ws.send(JSON.stringify({type:'ready',max_duration_seconds:60}))
     else if(msg.type==='stop'){ws.send(JSON.stringify({type:'done',text:'离线实时语音测试',complete:true,duration_ms:400}));ws.close(1000,'done')}
    }
   })
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const window = new BrowserWindow({show:false,width:1000,height:760,webPreferences:{sandbox:true}})
  const service = new ImageCanvasService(window)
  // The bundled service resolves these paths relative to out/main in production.
  const providers=[{id:'offline',name:'Offline smoke',apiHost:'http://127.0.0.1:'+server.address().port,apiKey:'offline-test-key',visionModels:[{id:'qwen3-vl-plus',name:'Qwen3-VL Plus',protocol:'chat'}],videoModels:[{id:'test/custom-alias',name:'Custom video'}],models:[{id:'gpt-image-test',name:'Image',protocol:'openai'},{id:'gpt-image-alternate',name:'Image alternate',protocol:'openai'}]}]
  if(${JSON.stringify(benchmark)}) {
   const samples=[]
   for(let trial=0;trial<5;trial++) {
    const start=performance.now()
    const result=await service.open({providers,bounds:{x:0,y:80,width:1000,height:680}})
    if(!result.ok)throw Error('benchmark_open_failed')
    const contents=service.view.webContents
    contents.setBackgroundThrottling(false)
    const deadline=Date.now()+10000
    const condition='document.querySelector("select")?.value === "offline"'
    while(!(await contents.executeJavaScript(condition))&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20))
    if(!(await contents.executeJavaScript(condition)))throw Error('benchmark_not_ready')
    const readyMs=Math.round(performance.now()-start)
    await new Promise(resolve=>setTimeout(resolve,150))
    const workingSetKB=app.getAppMetrics().find(item=>item.pid===contents.getOSProcessId())?.memory.workingSetSize
    samples.push({surface:'workbench',trial,readyMs,workingSetKB})
    await service.close()
   }
   if(calls!==0)throw Error('benchmark_generated_image')
   require('node:fs').writeFileSync(${JSON.stringify(resolve(artifacts, 'image-page-performance.json'))},JSON.stringify({kind:'local-hidden-electron-ui-not-inference',platform:process.platform,arch:process.arch,hardwareAcceleration:false,generatedAt:new Date().toISOString(),samples},null,2))
   process.stdout.write('PASS: 5 workbench opens, readiness and renderer working set recorded; no generation requests\\n')
  }
  const opened=await service.open({providers,userFontFamily:'Consolas',bounds:{x:0,y:80,width:1000,height:680}})
  if(!opened.ok)throw Error('view_open_failed')
  service.setVisible(true)
  const view=service.view
  view.webContents.setBackgroundThrottling(false)
  const fontDeadline=Date.now()+5000
  while(!(await view.webContents.executeJavaScript('!!document.querySelector("button")'))&&Date.now()<fontDeadline)await new Promise(resolve=>setTimeout(resolve,30))
  const customFonts=await view.webContents.executeJavaScript('JSON.stringify([document.body,...document.querySelectorAll("h1,button,input,textarea,select")].filter(element=>element.getBoundingClientRect().width>0).map(element=>({tag:element.tagName,font:getComputedStyle(element).fontFamily})))')
  if(JSON.parse(customFonts).some(item=>!item.font.startsWith('Consolas')&&!item.font.startsWith('"Consolas"'))||JSON.parse(customFonts).length<2)throw Error('custom_font_not_inherited:'+customFonts)
  process.stdout.write('PASS: global custom font reaches visible headings, buttons and form controls\\n')
  const health=await view.webContents.executeJavaScript('JSON.stringify({bridge:typeof window.imageCanvas,api:typeof window.api,node:typeof window.require,body:document.body.innerText})')
  const state=JSON.parse(health)
  if(state.bridge!=='object'||state.api!=='undefined'||state.node!=='undefined'||!state.body.includes(${JSON.stringify(workbench ? '图片生成' : 'Zen-AI')}))throw Error('invalid_page_isolation:'+health)
  const catalog=await view.webContents.executeJavaScript('window.imageCanvas.catalog()')
  if(JSON.stringify(catalog).includes('offline-test-key')||JSON.stringify(catalog).includes('127.0.0.1'))throw Error('catalog_secret_leak')
  const switchToVideo=await view.webContents.executeJavaScript("(()=>{const tabs=[...document.querySelectorAll('.media-tabbar button')];if(tabs.map(tab=>tab.textContent).join('/')!=='图片生成/视频生成')return false;tabs[1].click();return true})()")
  if(!switchToVideo)throw Error('media_tabs_incorrect')
  const videoSettings=await view.webContents.executeJavaScript("(()=>{const form=document.querySelector('.video-form');const legends=[...form.querySelectorAll('legend')].map(item=>item.textContent);const seconds=[...form.querySelectorAll('button')].find(item=>item.textContent==='10 秒');seconds.click();return legends.join('/')==='清晰度/尺寸/秒数'})()")
  if(!videoSettings||!(await view.webContents.executeJavaScript("document.querySelector('.video-custom-seconds input').value === '10'")))throw Error('video_duration_did_not_apply')
  await view.webContents.executeJavaScript("document.querySelector('.media-tabbar button').click()")
  process.stdout.write('PASS: media tabs are ordered, duration follows size, and the selected seconds update the video form\\n')
  for(let i=0;i<10;i++) {service.setVisible(false);service.resize({x:0,y:80,width:1000,height:680});service.setVisible(true)}
  if(service.view!==view||calls!==0||view.getBounds().y!==80)throw Error('mode_switch_recreated_view_or_covered_titlebar')
  process.stdout.write('PASS: 10 visibility switches keep the workbench instance and reserved titlebar; no generation requests\\n')
  const videoCatalog=await view.webContents.executeJavaScript('window.videoWorkbench.catalog()')
  if(videoCatalog[0]?.models[0]?.id!=='test/custom-alias'||JSON.stringify(videoCatalog).includes('offline-test-key'))throw Error('video_catalog_invalid')
  const clipId=randomUUID()
  const videoRequest={id:clipId,providerId:'offline',modelId:'test/custom-alias',prompt:'Offline video',seconds:10,size:'1280x720',firstFrame:'data:image/png;base64,'+image.toString('base64')}
  await view.webContents.executeJavaScript('window.videoWorkbench.submit('+JSON.stringify(videoRequest)+')')
  const videoDeadline=Date.now()+5000
  const videoHistory=()=>view.webContents.executeJavaScript('window.videoWorkbench.history()')
  while((await videoHistory())[0]?.status!=='completed'&&Date.now()<videoDeadline)await new Promise(resolve=>setTimeout(resolve,30))
  if((await videoHistory())[0]?.status!=='completed'||videoCalls!==1)throw Error('compatible_video_flow_failed')
  const clipBytes=await view.webContents.executeJavaScript('window.videoWorkbench.preview('+JSON.stringify(clipId)+').then(bytes=>bytes.byteLength)')
  if(clipBytes!==16)throw Error('compatible_video_result_not_archived')
  process.stdout.write('PASS: arbitrary video alias, multipart first frame, task status and local content through the real Electron bridge\\n')
  const id=randomUUID()
  const request={id,providerId:'offline',modelId:'gpt-image-test',prompt:'Offline smoke',references:[],size:'1:1',quality:'auto',background:'',count:1}
  let firstId=id
  if(${JSON.stringify(workbench)}) {
   const hydrated=Date.now()+5000
   while(!(await view.webContents.executeJavaScript('document.querySelector("select")?.value === "offline"'))&&Date.now()<hydrated)await new Promise(resolve=>setTimeout(resolve,30))
   await view.webContents.executeJavaScript('(()=>{const area=document.querySelector("textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(area,"Offline UI generation");area.dispatchEvent(new Event("input",{bubbles:true}));})()')
   await new Promise(resolve=>setTimeout(resolve,100))
   await view.webContents.executeJavaScript("document.querySelectorAll('.media-tabbar button')[1].click()")
   await view.webContents.executeJavaScript("document.querySelectorAll('.media-tabbar button')[0].click()")
   if(!(await view.webContents.executeJavaScript("document.querySelector('textarea').value === 'Offline UI generation'")))throw Error('media_tab_lost_image_draft')
   const clicked=await view.webContents.executeJavaScript('(()=>{const button=document.querySelector("button.generate");if(button.disabled)return false;button.click();button.click();return true})()')
   if(!clicked)throw Error('workbench_form_not_ready')
   const accepted=Date.now()+5000
   while(!service.store().history().length&&Date.now()<accepted)await new Promise(resolve=>setTimeout(resolve,30))
   firstId=service.store().history()[0]?.id
   if(!firstId)throw Error('workbench_form_did_not_submit')
  } else service.store().submit(providers[0],request)
  await service.close()
  const deadline=Date.now()+10000
  while(service.store().task(firstId).status==='running'&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,30))
  if(service.store().task(firstId).status!=='completed'||calls!==1)throw Error('task_did_not_survive_close')
  if(!(await service.open({providers,bounds:{x:0,y:80,width:1000,height:680}})).ok)throw Error('reopen_failed')
  service.setVisible(true)
  const defaultFonts=await service.view.webContents.executeJavaScript('document.fonts.ready.then(()=>JSON.stringify({family:getComputedStyle(document.body).fontFamily,loaded:[...document.fonts].some(font=>font.family.includes("HarmonyOS Sans")&&font.status==="loaded")}))')
  if(!JSON.parse(defaultFonts).family.includes('HarmonyOS Sans')||JSON.parse(defaultFonts).family.includes('Consolas')||!JSON.parse(defaultFonts).loaded)throw Error('bundled_global_font_not_loaded:'+defaultFonts)
  process.stdout.write('PASS: default global font loads from bundled local assets after clearing custom font\\n')
  const restored=await service.view.webContents.executeJavaScript('window.imageCanvas.history()')
  if(!restored.some(task=>task.id===firstId&&task.assets.length===1))throw Error('recovery_failed')
  if(${JSON.stringify(workbench)}) {
   service.view.webContents.setBackgroundThrottling(false)
   for (const references of [[image,image],[image]]) {
    const payload={...request,id:randomUUID(),references:references.map(bytes=>'data:image/png;base64,'+bytes.toString('base64'))}
    service.store().submit(providers[0],payload)
    const deadline=Date.now()+5000
    while(service.store().task(payload.id).status==='running'&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,30))
    if(service.store().task(payload.id).status!=='completed')throw Error('reference_edit_failed')
    if(service.store().task(payload.id).referenceAssets.length!==references.length)throw Error('reference_snapshot_missing')
   }
   if(calls!==3)throw Error('unexpected_paid_request_count')
   await new Promise(resolve=>setTimeout(resolve,2200))
   const layout=await service.view.webContents.executeJavaScript('JSON.stringify({overflow:document.documentElement.scrollWidth>innerWidth,selectors:document.querySelectorAll("select").length,text:document.body.innerText})')
   if(JSON.parse(layout).overflow||JSON.parse(layout).selectors<4)throw Error('workbench_layout_failed:'+layout)
   service.resize({x:0,y:0,width:999,height:760})
   await new Promise(resolve=>setTimeout(resolve,100))
   service.resize({x:0,y:0,width:1000,height:760})
   let screen
   for(let attempt=0;attempt<5;attempt++) {
    await new Promise(resolve=>setTimeout(resolve,200))
    await service.view.webContents.executeJavaScript('Promise.race([new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))),new Promise(resolve=>setTimeout(resolve,400))])')
    screen=await service.view.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})
    if(!screen.isEmpty())break
   }
   if(screen.isEmpty())throw Error('empty_desktop_capture')
   const screenshot=${JSON.stringify(resolve(artifacts, 'image-workbench-desktop.png'))}
   require('node:fs').writeFileSync(screenshot,screen.toPNG())
   // Native dialog semantics: labeled, keyboard-contained and Escape returns focus.
   const contents=service.view.webContents
   await contents.executeJavaScript('(()=>{const button=document.querySelector(".image-button");button.focus();button.click()})()')
   await new Promise(resolve=>setTimeout(resolve,100))
   if(!(await contents.executeJavaScript('(()=>{const dialog=document.querySelector("dialog");return dialog?.open && !!document.getElementById(dialog.getAttribute("aria-labelledby"))?.textContent})()')))throw Error('dialog_missing_label')
   for(let index=0;index<3;index++) {
    contents.sendInputEvent({type:'keyDown',keyCode:'Tab'})
    contents.sendInputEvent({type:'keyUp',keyCode:'Tab'})
    await new Promise(resolve=>setTimeout(resolve,20))
    if(!(await contents.executeJavaScript('document.querySelector("dialog").contains(document.activeElement)')))throw Error('dialog_focus_escaped')
   }
   contents.sendInputEvent({type:'keyDown',keyCode:'Escape'})
   contents.sendInputEvent({type:'keyUp',keyCode:'Escape'})
   await new Promise(resolve=>setTimeout(resolve,100))
   if(!(await contents.executeJavaScript('!document.querySelector("dialog") && document.activeElement.classList.contains("image-button")')))throw Error('dialog_escape_focus_failed')
   // Hidden windows do not reliably advance compositor transitions. Capture
   // settled theme colors; reduced-motion behavior is already part of the CSS.
   await contents.insertCSS('*,*::before,*::after{transition:none!important;animation:none!important}')
   for(const [themePreset,theme] of [['codex','light'],['codex','dark'],['zen-paper','light'],['zen-paper','dark']]) {
    service.setAppearance({theme,themePreset})
    await new Promise(resolve=>setTimeout(resolve,200))
    const targets = await contents.executeJavaScript(
     '(() => { const measure = (selector) => { const element = document.querySelector(selector); const rect = element.getBoundingClientRect(); return { rect: rect.toJSON(), color: getComputedStyle(element).color }; }; return { width: innerWidth, height: innerHeight, button: measure("button.generate"), status: measure(".gallery-source .muted") }; })()'
    )
    // Sample the compositor's background beneath the text. CSS backgroundColor
    // alone is transparent for both the status label and the gradient button.
    const hiddenText = await contents.insertCSS('button.generate, .gallery-source .muted { color: transparent !important; text-shadow: none !important; }')
    let background
    try {
     await new Promise(resolve => setTimeout(resolve, 100))
     const capture = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true })
     background = await sharp(capture.toPNG()).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    } finally {
     await contents.removeInsertedCSS(hiddenText)
    }
    const luminance = (rgb) => rgb.map(channel => {
     const value = channel / 255
     return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    }).reduce((total, value, index) => total + value * [0.2126, 0.7152, 0.0722][index], 0)
    const measureContrast = ({ rect, color }) => {
     const [red, green, blue, alpha = 1] = color.match(/[0-9.]+/g).map(Number)
     const ratios = []
     for (const horizontal of [0.25, 0.5, 0.75]) {
      for (const vertical of [0.25, 0.5, 0.75]) {
       const x = Math.floor((rect.left + rect.width * horizontal) * background.info.width / targets.width)
       const y = Math.floor((rect.top + rect.height * vertical) * background.info.height / targets.height)
       if (x < 0 || x >= background.info.width || y < 0 || y >= background.info.height) throw Error('contrast_sample_outside_view')
       const offset = (y * background.info.width + x) * background.info.channels
       const pixel = [...background.data.subarray(offset, offset + 3)]
       const foreground = [red, green, blue].map((channel, index) => alpha * channel + (1 - alpha) * pixel[index])
       const front = luminance(foreground)
       const back = luminance(pixel)
       ratios.push((Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05))
      }
     }
     return Math.min(...ratios)
    }
    const contrast = { button: measureContrast(targets.button), status: measureContrast(targets.status) }
    if (contrast.button < 4.5 || contrast.status < 4.5) throw Error('theme_contrast_failed:' + themePreset + ':' + theme + ':' + JSON.stringify(contrast))
    await new Promise(resolve => setTimeout(resolve, 120))
    require('node:fs').writeFileSync(${JSON.stringify(resolve(artifacts, 'image-workbench-'))}+themePreset+'-'+theme+'.png',(await contents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG())
   }
   process.stdout.write('PASS: light/dark text contrast >= 4.5, named dialog, Tab containment and Escape focus restoration\\n')
   process.stdout.write('PASS: prompt generation, single/multi-image edits, exact count, reference persistence, desktop layout; screenshot '+screenshot+'\\n')
   service.view.webContents.setBackgroundThrottling(false)
   service.resize({x:0,y:0,width:520,height:760})
   await new Promise(resolve=>setTimeout(resolve,200))
   if(await service.view.webContents.executeJavaScript('document.documentElement.scrollWidth>innerWidth'))throw Error('narrow_layout_overflow')
   await service.view.webContents.executeJavaScript('document.querySelector(".composer").scrollIntoView()')
   await new Promise(resolve=>setTimeout(resolve,100))
   const narrow=await service.view.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})
   if(narrow.isEmpty())throw Error('empty_narrow_capture')
   require('node:fs').writeFileSync(${JSON.stringify(resolve(artifacts, 'image-workbench-narrow.png'))},narrow.toPNG())
  }
  if(${JSON.stringify(workbench)} && !${JSON.stringify(packagedApp)}) {
   const contents=service.view.webContents
   service.resize({x:0,y:0,width:1000,height:760})
   const waitFor=async(condition)=>{const until=Date.now()+8000;while(!(await contents.executeJavaScript(condition))&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,50));if(!(await contents.executeJavaScript(condition)))throw Error('advanced_ui_not_ready:'+condition)}
   const clickText=async(text)=>{if(!(await contents.executeJavaScript('(()=>{const e=[...document.querySelectorAll("button,summary,label")].find(e=>e.textContent.trim()==='+JSON.stringify(text)+');if(!e)return false;e.click();return true})()')))throw Error('missing_advanced_control:'+text)}
   await waitFor('document.querySelector("textarea").value === "" && document.querySelectorAll(".reference img").length === 0')
   await contents.executeJavaScript('(()=>{const el=document.querySelector("textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(el,"Offline comparison edit");el.dispatchEvent(new Event("input",{bubbles:true}))})()')
   await contents.executeJavaScript('(()=>{const data=Uint8Array.from(atob('+JSON.stringify(image.toString('base64'))+'),c=>c.charCodeAt(0));const transfer=new DataTransfer();transfer.items.add(new File([data],"offline.png",{type:"image/png"}));const input=document.querySelector("input[type=file]");input.files=transfer.files;input.dispatchEvent(new Event("change",{bubbles:true}))})()')
   await waitFor('document.querySelectorAll(".reference img").length===1')
   if(!(await contents.executeJavaScript('(()=>{const picker=document.querySelector(".compact-spec-picker");const toggle=document.querySelector(".comparison-toggle-btn");return !document.querySelector("#image-advanced") && !!picker && !!toggle && picker.querySelector(".res-row button[aria-pressed=true]")?.textContent==="自动" && picker.querySelector(".ratio-pill-row button[aria-pressed=true]")?.textContent==="自动"})()')))throw Error('compact_spec_picker_or_comparison_invalid')
   await contents.executeJavaScript('document.querySelector(".comparison-toggle-btn").click()')
   await clickText('Offline smoke · Image alternate')
   await waitFor('document.querySelector("button.generate").textContent.includes("2") && !document.querySelector("button.generate").disabled')
   await contents.executeJavaScript('document.querySelector("button.generate").click()')
   await waitFor('window.imageCanvas.history().then(items=>items.filter(task=>task.batchId&&task.status==="completed").length===2)')
   await waitFor('document.querySelectorAll(".reference img").length===0 && document.querySelector("textarea").value===""')
   await waitFor('document.querySelectorAll(".gallery-thumbnail").length===2')
   service.setAppearance({theme:'light',themePreset:'codex'})
   service.resize({x:0,y:0,width:999,height:760})
   await new Promise(resolve=>setTimeout(resolve,150))
   service.resize({x:0,y:0,width:1000,height:760})
   await new Promise(resolve=>setTimeout(resolve,800))
   require('node:fs').writeFileSync(${JSON.stringify(resolve(artifacts, 'image-workbench-comparison.png'))},(await contents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG())
   if(calls!==5)throw Error('creation_generation_count:'+calls)
   const run=code=>contents.executeJavaScript(code)
   const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))
   const capture=async name=>{
    service.resize({x:0,y:0,width:999,height:760})
    await pause(100)
    service.resize({x:0,y:0,width:1000,height:760})
    await pause(500)
    require('node:fs').writeFileSync(${JSON.stringify(resolve(artifacts))}+'/'+name+'.png',(await contents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG())
   }
   const enter=async()=>{
    await waitFor('!!document.querySelector(".result-gallery button.primary")')
    await run('document.querySelector(".result-gallery button.primary").click()')
    await waitFor('document.querySelector(".canvas-image img")?.naturalWidth===960 && !!document.querySelector(".tool-dock")')
    await pause(250)
   }
   await enter()
   const bounds=await run('(()=>{const a=document.querySelector(".markup-layer").getBoundingClientRect(),b=document.querySelector(".canvas-image img").getBoundingClientRect();return {x:a.x,y:a.y,w:a.width,h:a.height,aligned:Math.abs(a.width-b.width)<1&&Math.abs(a.height-b.height)<1}})()')
   if(!bounds.aligned)throw Error('mask_overlay_misaligned')
   const drag=async(x,y,dx,dy)=>{
    const move=(type,i)=>contents.sendInputEvent({type,button:'left',modifiers:type==='mouseMove'&&i>0?['leftButtonDown']:[],clickCount:1,x:Math.round(x+dx*i),y:Math.round(y+dy*i)})
    move('mouseMove',0);move('mouseDown',0)
    for(let i=1;i<=8;i++){move('mouseMove',i/8);await pause(20)}
    move('mouseUp',1);await pause(120)
   }
   const draw=(x,y,dx,dy)=>drag(bounds.x+bounds.w*x,bounds.y+bounds.h*y,bounds.w*dx,bounds.h*dy)
   await clickText('魔法消除')
   await clickText('画笔涂抹')
   await draw(.24,.38,.18,.2)
   await waitFor('!!document.querySelector(".markup-layer polyline")')
   await clickText('矩形框选')
   await draw(.60,.14,.24,.33)
   await waitFor('!!document.querySelector(".markup-layer rect") && document.querySelectorAll(".pin-row").length===2')
   await run('document.querySelector(".extra-models input").click();document.querySelector(".rail-scroll").scrollTop=10000')
   await waitFor('document.querySelector(".protect-settings input").checked && document.querySelector(".execution-rail button.generate").textContent.includes("2") && !document.querySelector(".execution-rail button.generate").disabled')
   await capture('image-workbench-protection')
   await run('document.querySelector(".execution-rail button.generate").click()')
   await waitFor('window.imageCanvas.history().then(items=>items.filter(v=>v.protectOutsideState==="applied"&&v.maskAsset&&v.status==="completed").length===2)')
   await waitFor('document.querySelectorAll(".batch-switch button:enabled").length===3')
   if(!(await run('document.querySelectorAll(".pin-row").length===2 && document.querySelector(".version-strip button").getAttribute("aria-current")==="true"')))throw Error('branch_stole_canvas')
   await run('document.querySelector(".batch-switch button").click()')
   await waitFor('!!document.querySelector(".tool-dock") && !!document.querySelector(".edit-workspace .actions button[aria-pressed]")')
   await run('document.querySelector(".edit-workspace .actions button[aria-pressed]").click()')
   await waitFor('!!document.querySelector(".split-line button")')
   await pause(300)
   const handle=await run('(()=>{const b=document.querySelector(".split-line button").getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()')
   await drag(handle[0],handle[1],-75,0)
   if(!(await run('parseFloat(document.querySelector(".split-line").style.left)<document.querySelector(".canvas-viewport").clientWidth/2-40')))throw Error('split_drag_failed:'+handle+':'+await run('document.querySelector(".split-line").style.left'))
   await capture('image-workbench-split')
   await run('document.querySelector(".batch-switch button:last-child").click()')
   await waitFor('document.querySelectorAll(".batch-grid img").length===2')
   if(!(await run('getComputedStyle(document.querySelector(".batch-grid article button")).backgroundImage!=="none" || getComputedStyle(document.querySelector(".batch-grid article button")).backgroundColor!=="rgba(0, 0, 0, 0)"')))throw Error('picker_action_invisible')
   await capture('image-workbench-pick')
   await run('document.querySelectorAll(".batch-grid article button")[1].click()')
   await waitFor('document.querySelectorAll(".version-strip button")[2]?.getAttribute("aria-current")==="true" && !!document.querySelector(".tool-dock")')
   await new Promise(resolve=>{contents.once('did-finish-load',resolve);contents.reload()})
   await enter()
   await waitFor('document.querySelectorAll(".version-strip button").length===3 && !document.querySelector(".edit-workspace .actions button").disabled')
   const hold=await run('(()=>{const b=document.querySelector(".edit-workspace .actions button").getBoundingClientRect();return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}})()')
   contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...hold})
   await waitFor('document.querySelector(".before-image")?.naturalWidth===960')
   contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...hold})
   await waitFor('!document.querySelector(".before-image")')
   // Phase 3/5 smoke: no vision engine dropdown -> manual vision detection -> spotlight hover -> click element -> PinPopover
   if(visionCalls!==0)throw Error('vision_auto_triggered:'+visionCalls)
   if(await run('!!document.querySelector(".vision-engine-select")'))throw Error('vision_engine_select_still_present')
   await clickText('识元素')
   await pause(120)
   if(visionCalls!==0)throw Error('vision_triggered_on_tool_switch:'+visionCalls)
   // Phase 4: verify .canvas-subbar button.primary rendered contrast >= 4.5 in all 4 themes (supports gradient --cta-bg)
   const lum=(rgb)=>rgb.map(c=>{const v=c/255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4}).reduce((t,v,i)=>t+v*[0.2126,0.7152,0.0722][i],0)
   for(const [tp,tm] of [['codex','light'],['codex','dark'],['zen-paper','light'],['zen-paper','dark']]){
    service.setAppearance({theme:tm,themePreset:tp})
    await pause(150)
    const target=await run('(()=>{const b=document.querySelector(".canvas-subbar button.primary");return {width:innerWidth,height:innerHeight,rect:b.getBoundingClientRect().toJSON(),color:getComputedStyle(b).color}})()')
    const hideKey=await contents.insertCSS('.canvas-subbar button.primary{color:transparent!important;text-shadow:none!important}')
    let bgBuf
    try{
     service.resize({x:0,y:0,width:999,height:760})
     await pause(80)
     service.resize({x:0,y:0,width:1000,height:760})
     await pause(250)
     const cap=await contents.capturePage(undefined,{stayHidden:true,stayAwake:true})
     bgBuf=await sharp(cap.toPNG()).removeAlpha().raw().toBuffer({resolveWithObject:true})
    }finally{await contents.removeInsertedCSS(hideKey)}
    const [r,g,b,a=1]=target.color.match(/[0-9.]+/g).map(Number)
    const ratios=[]
    for(const hx of [0.25,0.5,0.75]){
     for(const vy of [0.25,0.5,0.75]){
      const px=Math.floor((target.rect.left+target.rect.width*hx)*bgBuf.info.width/target.width)
      const py=Math.floor((target.rect.top+target.rect.height*vy)*bgBuf.info.height/target.height)
      const off=(py*bgBuf.info.width+px)*bgBuf.info.channels
      const pixel=[...bgBuf.data.subarray(off,off+3)]
      const fg=[r,g,b].map((ch,idx)=>a*ch+(1-a)*pixel[idx])
      const l1=lum(fg),l2=lum(pixel)
      ratios.push((Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05))
     }
    }
    const minRatio=Math.min(...ratios)
    if(minRatio<4.5)throw Error('subbar_primary_low_contrast:'+tp+':'+tm+':'+minRatio.toFixed(2))
   }
   service.setAppearance({theme:'light',themePreset:'codex'})
   await pause(120)
   await run('document.querySelector(".canvas-subbar button.primary").click()')
   await waitFor('document.querySelectorAll(".element-overlay-svg .element-box").length===2 && !!document.querySelector(".element-drawer") && !!document.querySelector(".gesture-area.drawer-stage-squeezed")')
   if(visionCalls!==1)throw Error('vision_call_count:'+visionCalls)
   const cardCenter=await run('(()=>{const b=document.querySelector(".element-card").getBoundingClientRect();return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}})()')
   contents.sendInputEvent({type:'mouseMove',x:cardCenter.x,y:cardCenter.y})
   await waitFor('!!document.querySelector(".element-tooltip")')
   await capture('image-workbench-vision-highlight')
   contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x:cardCenter.x,y:cardCenter.y})
   contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:cardCenter.x,y:cardCenter.y})
   await waitFor('!!document.querySelector(".element-detail") && document.querySelector(".element-detail").textContent.includes("太阳") && !!document.querySelector(".recolor-wheel-btn")')
   await capture('image-workbench-vision-popover')
   // Phase 4 smoke: 3-tier restyle flyout + My Styles persistence + submit
   await run('document.querySelector(".execution-rail header button").click()')
   await waitFor('document.querySelectorAll(".pin-row").length===0')
   await clickText('风格重塑')
   await waitFor('!!document.querySelector(".restyle-flyout")')
   await clickText('电影感胶片')
   await waitFor('!document.querySelector(".execution-rail button.generate").disabled')
   await clickText('我的风格')
   await run('(()=>{const i=document.querySelector(".restyle-flyout input[type=text]");const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;d.call(i,"我的电影感");i.dispatchEvent(new Event("input",{bubbles:true}))})()')
   await clickText('保存风格')
   await waitFor('document.querySelector(".restyle-flyout").textContent.includes("我的电影感")')
   const myStyleSmallContrast=await run('(()=>{const btn=document.querySelector(".my-style-apply[aria-pressed=true]");const sm=btn?.querySelector("small");if(!btn||!sm)return null;const bc=getComputedStyle(btn);const sc=getComputedStyle(sm);return {fg:sc.color,btnFg:bc.color,bg:bc.backgroundColor,opacity:Number(sc.opacity)}})()')
   if(!myStyleSmallContrast||myStyleSmallContrast.fg!==myStyleSmallContrast.btnFg||myStyleSmallContrast.opacity<0.75)throw Error('my_style_small_contrast_missing:'+JSON.stringify(myStyleSmallContrast))
   await capture('image-workbench-restyle')
   await run('document.querySelector(".execution-rail button.generate").click()')
   await waitFor('window.imageCanvas.history().then(items=>items.filter(v=>v.editMeta?.strategy==="restyle"&&v.status==="completed").length===1)')
   // Phase 4 smoke: visual resize flyout (16:9) + live preview frame + submit
   await clickText('改比例')
   await waitFor('!!document.querySelector(".resize-flyout")')
   await run('([...document.querySelectorAll(".resize-flyout button")].find(b=>b.textContent.includes("16:9"))).click()')
   await waitFor('!!document.querySelector(".resize-preview-frame") && !document.querySelector(".execution-rail button.generate").disabled')
   await capture('image-workbench-resize')
   await run('document.querySelector(".execution-rail button.generate").click()')
   await waitFor('window.imageCanvas.history().then(items=>items.filter(v=>(v.editMeta?.strategy==="outpaint-mask"||v.editMeta?.strategy==="reframe")&&v.status==="completed").length===1)')
   await run('document.querySelector(".edit-workspace .topbar-left button").click()')
   await waitFor('!!document.querySelector(".topbar button.primary")')
   if(calls!==9||visionCalls!==1)throw Error('advanced_generation_count:'+calls+':vision:'+visionCalls)
   process.stdout.write('PASS: phase 4 subbar contrast, restyle flyout + my styles, resize 16:9 preview + submit, vision detection, protected edits, split drag, branch picker, reload; nine mock generation + one vision request total\\n')
   const historyBefore=(await service.store().history()).length
   await contents.executeJavaScript('document.querySelector(".topbar button.primary").click()')
   const blank='!document.querySelector(".result-gallery, .reference img, .task-info") && document.querySelector("textarea").value === "" && document.querySelector("select").value === "offline"'
   await waitFor(blank)
   await new Promise(resolve=>setTimeout(resolve,2200))
   if(!(await contents.executeJavaScript(blank)))throw Error('new_image_restored_old_result')
   if((await service.store().history()).length!==historyBefore||calls!==9)throw Error('new_image_changed_tasks')
   await capture('image-workbench-new-image')
   process.stdout.write('PASS: new image clears canvas, references and comparisons, preserves provider and history, stays blank after polling, and creates no generation request\\n')
   // Phase 3 prompt enhancement smoke: enhance -> verify zero generation POSTs -> capture -> restore original
   const callsBeforeEnhance=calls
   await run('(()=>{const el=document.querySelector("#image-prompt");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(el,"橘猫在窗台");el.dispatchEvent(new Event("input",{bubbles:true}))})()')
   await waitFor('document.querySelector("#image-prompt").value === "橘猫在窗台"')
   await clickText('✨ 智能扩写')
   await waitFor('!![...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="确认继续")')
   await clickText('确认继续')
   await waitFor('document.querySelector("#image-prompt").value.includes("柔和逆光勾勒金色绒毛") && !!document.querySelector(".prompt-undo-btn")')
   if(enhanceCalls!==1||calls!==callsBeforeEnhance)throw Error('prompt_enhance_smoke_count:enhance='+enhanceCalls+':calls='+calls)
   await capture('image-workbench-prompt-enhance')
   await run('document.querySelector(".prompt-undo-btn").click()')
   await waitFor('document.querySelector("#image-prompt").value === "橘猫在窗台" && !document.querySelector(".prompt-undo-btn")')
   if(calls!==callsBeforeEnhance)throw Error('prompt_enhance_undo_triggered_generation:'+calls)
   process.stdout.write('PASS: prompt enhancement updates prompt, restores original via undo, and triggers 0 generation POSTs\\n')
    // Phase 4 voice security smoke: verify audio grant works only for audio, video/mixed permissions are denied, and 0 generation POSTs occur
    const callsBeforeVoice=calls
    const audioCaps=await contents.executeJavaScript('window.imageCanvas.audioCapabilities()')
    if(JSON.stringify(audioCaps).includes('offline-test-key')||JSON.stringify(audioCaps).includes('127.0.0.1'))throw Error('audio_caps_secret_leak')
    const micPerm=await contents.executeJavaScript('window.imageCanvas.requestMicrophonePermission()')
    if(micPerm!=='granted')throw Error('audio_mic_permission_failed:'+micPerm)
    const videoDenied=await contents.executeJavaScript('navigator.mediaDevices.getUserMedia({video:true}).then(()=>false,()=>true)')
    if(!videoDenied)throw Error('video_permission_not_denied')
    const mixedDenied=await contents.executeJavaScript('navigator.mediaDevices.getUserMedia({audio:true,video:true}).then(()=>false,()=>true)')
    if(!mixedDenied)throw Error('mixed_audio_video_not_denied')
    if(calls!==callsBeforeVoice)throw Error('voice_smoke_triggered_generation:'+calls)
    await capture('image-workbench-voice-ready')
    process.stdout.write('PASS: stage 4 voice bridge secret-free, video/mixed media permissions strictly denied, 0 generation POSTs\\n')
  }
  const blocked=await service.view.webContents.executeJavaScript('fetch("http://127.0.0.1:'+server.address().port+'/forbidden").then(()=>false,()=>true)')
  if(!blocked)throw Error('page_network_not_blocked')
  await service.close();window.destroy()
  process.stdout.write('PASS: sandboxed preload, local page, secret-free catalog, task survives close, history recovery, page network blocked\\n')
  app.exit(0)
 }catch(error){process.stderr.write(String(error)+'\\n');app.exit(1)}finally{server?.close()}
})
`
  )
  // Build alongside out/main so the production preload path is exercised exactly.
  await build({
    configFile: false,
    ...(packagedApp ? { define: { __dirname: JSON.stringify(resolve(packagedApp, 'out/main')) } } : {}),
    plugins: [
      {
        name: 'smoke-logger',
        resolveId(id) {
          if (id === '@logger') return '\0smoke-logger'
          if (id.startsWith('@shared/')) return resolve('packages/shared', `${id.slice(8)}.ts`)
          return null
        },
        load(id) {
          if (id === '\0smoke-logger')
            return 'export const loggerService = { withContext: () => ({ info: () => {}, warn: () => {}, error: (...args) => process.stderr.write(String(args[1]) + "\\n") }) }'
          return null
        }
      }
    ],
    resolve: { alias: { '@logger': resolve(directory, 'logger.ts'), '@shared': resolve('packages/shared') } },
    build: {
      outDir: resolve('out/main'),
      emptyOutDir: false,
      minify: false,
      lib: { entry: resolve(directory, 'entry.ts'), formats: ['cjs'], fileName: () => 'image-canvas-smoke.cjs' },
      rollupOptions: {
        external: (id) => id.startsWith('node:') || ['electron', 'sharp', 'ws'].includes(id),
        output: { inlineDynamicImports: true }
      }
    }
  })
  const electron = (await import('electron')).default as unknown as string
  const environment = { ...process.env }
  delete environment.ELECTRON_RUN_AS_NODE
  const result = await new Promise<number>((done, reject) => {
    const child = spawn(electron, [resolve('out/main/image-canvas-smoke.cjs')], {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
      env: environment
    })
    const timeout = setTimeout(
      () => {
        child.kill()
        reject(new Error('Electron smoke timed out'))
      },
      benchmark ? 90000 : 75000
    )
    child.on('error', reject)
    child.on('exit', (code) => {
      clearTimeout(timeout)
      done(code ?? 1)
    })
  })
  process.exitCode = result
}
void main().catch((error) => {
  process.stderr.write(String(error))
  process.exitCode = 1
})
