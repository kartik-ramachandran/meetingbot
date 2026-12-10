// Render the actual companion poses for visual review, without starting the app.
import { chromium } from 'playwright-core'
import { readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {})
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1110 } })
  await page.setContent('<body style="margin:0;background:#e8eeed;display:grid;grid-template-columns:repeat(5,280px);font:14px sans-serif;color:#26433e"></body>')
  await page.addScriptTag({ content: (await readFile(new URL('./renderer.js', import.meta.url), 'utf8')).replaceAll('export ', '') })
  const desktop = await readFile(new URL('../../../desktop/assets/companion.html', import.meta.url), 'utf8')
  const robot = desktop.match(/<svg[\s\S]*?<\/svg>/)[0]
  await page.evaluate(robot => {
    for (const pose of ['Resting', 'Waving', 'Walking']) for (const [style, label] of [['robot','Robot'],['eve','EVE'],['walle','WALL-E'],['spongebob','SpongeBob'],['alexa','Speaker']]) {
      const card = document.createElement('div'); card.style = 'text-align:center'; card.textContent = `${label} · ${pose}`; document.body.append(card)
      if(style==='robot') {
        const holder=document.createElement('div'); holder.style='width:280px;height:350px;display:grid;place-items:center';holder.innerHTML=robot;card.append(holder)
        const svg=holder.querySelector('svg');svg.style='width:220px;height:290px'
        svg.querySelector('.carrying-arm').style.display='none'
        if(pose==='Waving') {
          svg.querySelector('.arm-right').setAttribute('transform','rotate(-70 158 154)')
          svg.querySelector('.forearm-right').setAttribute('transform','rotate(-45 176 180)')
        }
        if(pose==='Walking') {
          svg.querySelector('.leg-left').setAttribute('transform','rotate(12 99 209)')
          svg.querySelector('.leg-right').setAttribute('transform','rotate(-12 145 209)')
        }
        continue
      }
      const canvas = document.createElement('canvas'); canvas.width = 280; canvas.height = 350; card.append(canvas)
      const source = document.createElement('canvas'); source.width = 960; source.height = 540
      drawAvatar(source, 1, '', false, pose === 'Waving' ? { greeting: true } : pose === 'Walking' ? { moving: true } : {}, { style, transparent: true })
      canvas.getContext('2d').drawImage(source, 270, 70, 420, 460, 0, 0, 280, 350)
    }
  },robot)
  const directory = new URL('../../../artifacts/', import.meta.url)
  await mkdir(directory, { recursive: true })
  await page.screenshot({ path: fileURLToPath(new URL('characters-2d.png', directory)) })
} finally { await browser.close() }
