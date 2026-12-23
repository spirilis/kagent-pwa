// Browser smoke test of /ui/ against the real server in front of the fake controller (make ui-test starts
// both). Phone first (Galaxy S26 Ultra: 412x891 CSS px at DPR 3.5, touch), then a laptop and a 2560 monitor.
// Screenshots land in $SHOTS for a human (or Claude) to look at after every change.
//
//   BASE_URL=http://127.0.0.1:18080 FAKE_URL=http://127.0.0.1:18083 SMOKE_USER=... SMOKE_PASS=... node e2e/smoke.mjs
import { chromium } from 'playwright-core'

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:18080'
const FAKE = process.env.FAKE_URL ?? 'http://127.0.0.1:18083'
const USER = process.env.SMOKE_USER ?? 'smoke'
const PASS = process.env.SMOKE_PASS
const SHOTS = process.env.SHOTS ?? 'e2e-shots'
const MORNING = 'Morning cluster health report'
let failures = 0
// `detail` says what was seen instead; it is printed only on a failure.
const check = (ok, what, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${!ok && detail ? ` (${detail()})` : ''}`)
  if (!ok) failures++
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const errors = []
const watch = (page) => {
  // The connection-banner checks cut the network off on purpose. The title routes answer 409 (underway), 429 and
  // 503 (ask again later) as part of their protocol, which Chromium logs as failed loads.
  const expected = /Failed to load resource: net::ERR_INTERNET_DISCONNECTED/
  // So does making an agent whose name is taken (409).
  const titleRoute = /\/api\/v1\/(chats\/[^/]+\/title|titles|agents)(\?|$)/
  page.on('console', (m) => m.type() === 'error' && !expected.test(m.text())
    && !(/Failed to load resource/.test(m.text()) && titleRoute.test(m.location().url ?? '')) && errors.push(m.text()))
  page.on('pageerror', (e) => errors.push(String(e)))
}

// Nothing may be wider than the screen: on a phone that scrolls the page sideways and drags the fixed bottom
// bar with it. Elements inside their own scroller (overflow-x not visible) are fine.
const overflow = (pg) => pg.evaluate(() => {
  const w = document.documentElement.clientWidth
  const inScroller = (el) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      if (getComputedStyle(a).overflowX !== 'visible') return true
    }
    return false
  }
  const bad = [...document.querySelectorAll('body *')].filter((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.right > w + 1 && !inScroller(el)
  }).slice(0, 5).map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
  return { bad, page: document.documentElement.scrollWidth, w }
})
const fits = async (pg, what) => {
  const o = await overflow(pg)
  check(o.bad.length === 0 && o.page <= o.w, `${what}: nothing is wider than the screen (${o.bad.join(', ') || 'ok'}; page ${o.page}/${o.w})`)
}
// Phones: Chats and Schedules are tabs; the rest sit in the ☰ More sheet.
const tab = async (pg, name) => {
  if (name === 'Chats' || name === 'Schedules') return pg.locator('.bottombar').getByRole('link', { name, exact: true }).click()
  await pg.locator('.bottombar').getByRole('button', { name: 'More' }).click()
  const sheet = pg.getByRole('dialog', { name: 'More' })
  await sheet.getByRole('link', { name, exact: true }).click()
  await sheet.waitFor({ state: 'hidden' })
}
// Every phone screen in both themes: as is (light), then with the system scheme dark.
const shoot = async (pg, name, opts = {}) => {
  await pg.screenshot({ path: `${SHOTS}/${name}.png`, ...opts })
  await pg.emulateMedia({ colorScheme: 'dark' })
  await pg.screenshot({ path: `${SHOTS}/${name}-dark.png`, ...opts })
  await pg.emulateMedia({ colorScheme: 'light' })
}
const bg = (pg) => pg.evaluate(() => getComputedStyle(document.body).backgroundColor)
// Real touches (CDP), so the swipes go through touch-action and the browser's own scroll decisions.
const cdps = new Map()
const touchDrag = async (pg, from, to, steps = 8) => {
  if (!cdps.has(pg)) cdps.set(pg, await pg.context().newCDPSession(pg))
  const cdp = cdps.get(pg)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] })
  for (let i = 1; i <= steps; i++) {
    const x = from.x + ((to.x - from.x) * i) / steps
    const y = from.y + ((to.y - from.y) * i) / steps
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] })
    await pg.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}
// Swipe a list row left from the middle of its text.
const swipeRowLeft = async (pg, row) => {
  const b = await row.locator('.row-body').first().boundingBox()
  const from = { x: Math.min(b.x + b.width * 0.6, 330), y: b.y + b.height / 2 }
  await touchDrag(pg, from, { x: from.x - 220, y: from.y })
}
// Swipe the chat sideways from a point of the transcript that is not a code frame or a button.
const swipeChat = async (pg, dx) => {
  await pg.locator('.transcript .bubble').first().waitFor()
  await pg.waitForTimeout(400) // the slide-in settles
  const at = await pg.evaluate((xs) => {
    for (const x of xs) {
      for (let y = 140; y < 760; y += 16) {
        const el = document.elementFromPoint(x, y)
        if (el?.closest('.transcript') && !el.closest('.md-pre, .md-scroll, .tool pre, pre.data, input, textarea, select, button, .composer, summary')) return { x, y }
      }
    }
    return null
  }, dx > 0 ? [80, 120, 160] : [330, 290, 250])
  if (!at) throw new Error('no free spot in the transcript to swipe from')
  await touchDrag(pg, at, { x: at.x + dx, y: at.y + 6 })
}
// Swipe a list page (an agent, a schedule, a tool server, a policy) sideways from its title, then back: the
// neighbour opens in place of it, and the opposite swipe returns.
const swipePageAndBack = async (pg, what) => {
  const pos = pg.locator('.topbar .page-pos')
  const start = { url: pg.url(), pos: await pos.innerText(), title: await pg.locator('.pager .hero .title').first().innerText() }
  const [i, n] = start.pos.match(/(\d+) of (\d+)/).slice(1).map(Number)
  const swipe = async (dx) => {
    await pg.waitForTimeout(400) // the slide-in settles (mid-animation the page is still off to the side)
    const b = await pg.locator('.pager .hero .title').first().boundingBox()
    const x = dx < 0 ? 330 : 80
    await touchDrag(pg, { x, y: b.y + b.height / 2 }, { x: x + dx, y: b.y + b.height / 2 + 6 })
  }
  const dx = i < n ? -230 : 230
  await swipe(dx)
  await pg.waitForURL((u) => u.toString() !== start.url, { timeout: 5000 })
  await pg.waitForFunction((t) => document.querySelector('.pager .hero .title')?.textContent !== t, start.title)
  const moved = { pos: await pos.innerText(), title: await pg.locator('.pager .hero .title').first().innerText() }
  check(moved.pos.includes(`${dx < 0 ? i + 1 : i - 1} of ${n}`),
    `a swipe ${dx < 0 ? 'left' : 'right'} on ${what} opens the ${dx < 0 ? 'next' : 'previous'} one (${start.title} ${start.pos} → ${moved.title} ${moved.pos})`)
  await swipe(-dx)
  await pg.waitForURL(start.url, { timeout: 5000 })
  await pg.getByRole('heading', { name: start.title, exact: true }).waitFor()
  check(true, `the opposite swipe comes back to ${start.title}`)
}
const toast = (pg, text) => pg.locator('.toast').getByText(text).waitFor()

try {
  await fetch(FAKE + '/fake/reset', { method: 'POST' })

  // ---------- install (PWA) ----------
  const mf = await fetch(BASE + '/ui/manifest.webmanifest')
  const manifest = await mf.json()
  check(mf.headers.get('content-type')?.startsWith('application/manifest+json'), 'the manifest is served as application/manifest+json')
  check(manifest.display === 'standalone' && manifest.start_url === '/ui/' &&
    manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'), 'the manifest is installable (standalone, start_url, maskable 512 icon)')
  const html = await fetch(BASE + '/', { headers: { Accept: 'text/html' }, redirect: 'manual' })
  check(html.status === 302 && html.headers.get('location') === '/ui/', 'a browser opening / is sent to /ui/')
  const anon = await fetch(BASE + '/api/kagent.api.v1.AgentService/ListAgents', { method: 'POST', headers: { 'Content-Type': 'application/grpc-web+proto' }, body: new Uint8Array(5) })
  check(anon.status === 401 && anon.headers.get('www-authenticate')?.startsWith('Bearer'), 'the gRPC-Web proxy refuses a call without a sign-in (401, RFC 6750)')

  // ---------- phone: Galaxy S26 Ultra ----------
  const phone = await browser.newContext({ viewport: { width: 412, height: 891 }, deviceScaleFactor: 3.5, isMobile: true, hasTouch: true })
  const p = await phone.newPage()
  watch(p)
  await p.goto(BASE + '/ui/')
  await p.getByLabel('Username').fill(USER)
  await p.getByLabel('Password').fill(PASS)
  await shoot(p, 'phone-login')
  await p.getByRole('button', { name: 'Sign in', exact: true }).click()
  await p.getByRole('heading', { name: 'Chats', exact: true }).waitFor()
  check(true, 'signing in with a username and password works')
  await p.getByRole('note').getByText('Demo data').waitFor()
  check(true, 'the fake controller is flagged as demo data')

  // The controller sees the server's asserted identity, never the browser's own token.
  const id = await (await fetch(FAKE + '/fake/last-identity')).json()
  check(id.authorization?.startsWith('Bearer ') && !id.authorization.includes('kpl1.') && id.xUserId === null,
    'the controller gets a server-minted JWT, not the browser token')
  check(id.claims?.iss === 'kagent-pwa' && id.claims?.sub === USER && id.claims?.['kagent.dev/user'] === `local:${USER}`,
    `the asserted claims name the user (${JSON.stringify(id.claims)})`)

  // Chats: an agent with an unbroken 90-character name must still fit.
  await p.getByRole('list', { name: 'Agents' }).getByText('k8s-agent', { exact: true }).waitFor()
  await p.getByRole('list', { name: 'Recent chats' }).waitFor()
  const recentNames = await p.getByRole('list', { name: 'Recent chats' }).locator('.row-name').allInnerTexts()
  check(recentNames[0] === 'Tuesday cluster review' && recentNames[1] === MORNING,
    `Recent lists chats by last use, not by when they began (${recentNames.join(' · ')})`)
  check(await p.getByText(/team-b|Team B/).count() === 0, 'Chats lists only the kagent namespace (no team-b agent or chat)')
  check(await p.getByRole('list', { name: 'Agents' }).getByText('chat-titler').count() === 0, 'the titler agent is hidden from Agents')
  // The seeded release-notes chat has no name: the list has the titler name it.
  await p.getByRole('list', { name: 'Recent chats' }).getByText('Draft release notes for what merged', { exact: true }).waitFor({ timeout: 10000 })
  check(true, 'an untitled chat in a list gets a title from the titler')
  check(await p.getByText('Chat titles').count() === 0, "the titler's own chat is not in Recent")
  // A chat opened from Recent swipes through Recent (across agents), not its agent's list, and Back returns there.
  const recentHrefs = await p.getByRole('list', { name: 'Recent chats' }).locator('a.row').evaluateAll((as) => as.map((a) => a.getAttribute('href')))
  check(recentHrefs.length >= 3 && recentHrefs.every((h) => h.endsWith('?from=recent')) && !recentHrefs[1].includes('/release-notes/') && recentHrefs[2].includes('/release-notes/'),
    `Recent links say where they were opened from, and its 2nd and 3rd chats are with different agents (${recentHrefs.join(' ')})`)
  await p.getByRole('list', { name: 'Recent chats' }).locator('a.row').nth(1).click()
  await p.waitForFunction((n) => document.querySelector('.chat-pos')?.textContent?.endsWith(`2 of ${n}`), recentHrefs.length, { timeout: 5000 })
  check(true, `a chat opened from Recent shows its place in Recent (2 of ${recentHrefs.length})`)
  await swipeChat(p, -230)
  await p.waitForURL((u) => u.toString().endsWith(recentHrefs[2]), { timeout: 5000 })
  await p.waitForFunction((n) => document.querySelector('.chat-pos')?.textContent?.endsWith(`3 of ${n}`), recentHrefs.length, { timeout: 5000 })
  check(true, `a swipe left opens Recent's next chat, with another agent, and keeps ?from=recent (${recentHrefs[2]})`)
  await swipeChat(p, 230)
  await p.waitForURL((u) => u.toString().endsWith(recentHrefs[1]), { timeout: 5000 })
  check(true, 'a swipe right comes back')
  // On a short screen, so the chat scrolls: the list must not open at the chat's scroll position.
  await p.setViewportSize({ width: 412, height: 420 })
  await p.locator('.transcript .bubble').first().waitFor()
  const chatY = await p.evaluate(() => { window.scrollTo(0, document.documentElement.scrollHeight); return Math.round(window.scrollY) })
  await p.getByRole('link', { name: 'Back to recent chats' }).click()
  await p.getByRole('list', { name: 'Recent chats' }).waitFor()
  check(p.url().endsWith('/ui/chats'), `Back from a Recent chat goes to Chats (${p.url()})`)
  await p.waitForTimeout(300)
  const listY = await p.evaluate(() => [Math.round(window.scrollY), document.documentElement.scrollHeight - window.innerHeight])
  check(chatY > 0 && listY[1] > chatY && listY[0] === 0, `and opens it at the top (chat at ${chatY}, list at ${listY[0]} of ${listY[1]})`)
  await p.setViewportSize({ width: 412, height: 891 })
  await fits(p, 'chats')
  await shoot(p, 'phone-chats', { fullPage: true })
  check(await p.locator('.bottombar a, .bottombar button').count() === 3, 'the bottom bar has three entries (Chats, Schedules, More)')
  await p.emulateMedia({ colorScheme: 'dark' })
  check(await bg(p) === 'rgb(8, 7, 12)', `System follows a dark system scheme (${await bg(p)})`)
  await p.emulateMedia({ colorScheme: 'light' })

  // The ☰ sheet: a modal dialog that opens from the bar (tap or swipe up) and closes with Escape, a tap on the
  // backdrop or a swipe down.
  const sheet = p.getByRole('dialog', { name: 'More' })
  const more = p.locator('.bottombar').getByRole('button', { name: 'More' })
  await more.click()
  await sheet.waitFor()
  check(await p.evaluate(() => !!document.activeElement?.closest('dialog')), 'opening the sheet moves focus into it')
  await fits(p, 'menu sheet')
  await p.waitForTimeout(250) // let it slide in
  await shoot(p, 'phone-menu')
  await p.keyboard.press('Escape')
  await sheet.waitFor({ state: 'hidden' })
  check(true, 'Escape closes the sheet')
  await more.click()
  await sheet.waitFor()
  await p.touchscreen.tap(206, 80)
  await sheet.waitFor({ state: 'hidden' })
  check(true, 'a tap on the backdrop closes the sheet')
  const barBox = await p.locator('.bottombar').boundingBox()
  await touchDrag(p, { x: 206, y: barBox.y + 24 }, { x: 206, y: barBox.y - 160 })
  await sheet.waitFor({ timeout: 3000 })
  check(true, 'a swipe up on the bottom bar opens the sheet')
  await p.waitForTimeout(250)
  const sheetBox = await sheet.boundingBox()
  await touchDrag(p, { x: 206, y: sheetBox.y + 30 }, { x: 206, y: sheetBox.y + 300 })
  await sheet.waitFor({ state: 'hidden', timeout: 3000 })
  check(true, 'a swipe down closes the sheet')

  // Theme: Dark from the sheet changes the page and survives a reload; System goes back to the system's.
  await more.click()
  await sheet.getByRole('radio', { name: 'Dark' }).check()
  check(await bg(p) === 'rgb(8, 7, 12)' && await p.evaluate(() => document.documentElement.dataset.theme) === 'dark',
    `the theme switch turns the page dark (${await bg(p)})`)
  await p.reload()
  await p.getByRole('heading', { name: 'Chats', exact: true }).waitFor()
  check(await bg(p) === 'rgb(8, 7, 12)' && await p.locator('meta[name="theme-color"]').first().getAttribute('content') === '#08070c',
    'Dark survives a reload (page and browser bar)')
  await more.click()
  await sheet.getByRole('radio', { name: 'System' }).check()
  await p.keyboard.press('Escape')
  check(await bg(p) === 'rgb(246, 245, 249)', `System goes back to the (light) system scheme (${await bg(p)})`)
  await p.getByRole('list', { name: 'Agents' }).getByText('k8s-agent', { exact: true }).click()
  await p.getByRole('heading', { name: 'k8s-agent' }).waitFor()
  check(await p.getByRole('list', { name: 'Chats' }).locator('li').first().innerText().then((t) => t.includes('New chat')), 'New chat is the first row')
  await swipePageAndBack(p, 'an agent')
  check(!(await p.getByRole('dialog').isVisible()), 'swiping from the title pages without opening the agent card')

  // ---------- agent details card: tap the agent's name (not styled as a link) ----------
  const agentUrl = p.url()
  const titleTap = p.locator('.pager .hero .title button')
  check(await p.locator('.pager .hero .title a').count() === 0 &&
    await titleTap.evaluate((b) => { const c = getComputedStyle(b); return c.textDecorationLine === 'none' && c.cursor !== 'pointer' && c.backgroundColor === 'rgba(0, 0, 0, 0)' }),
  "the agent's name is plain heading text, not a link")
  // A swipe that starts on the name itself still pages, and opens no card.
  {
    await p.waitForTimeout(400) // the slide-in settles (mid-animation the name is still off to the side)
    const b = await titleTap.boundingBox()
    const from = { x: b.x + b.width / 2, y: b.y + b.height / 2 }
    await touchDrag(p, from, { x: from.x + 230, y: from.y + 6 }) // k8s-agent is 2 of 4: the previous agent
    await p.waitForURL((u) => u.toString() !== agentUrl, { timeout: 5000 })
    check(!(await p.getByRole('dialog').isVisible()), 'a swipe starting on the name pages, with no card')
    await p.goto(agentUrl)
    await p.getByRole('heading', { name: 'k8s-agent' }).waitFor()
  }
  const card = p.getByRole('dialog', { name: 'k8s-agent' })
  await titleTap.click()
  await card.waitFor()
  const box = await card.boundingBox()
  const vp = p.viewportSize()
  check(p.url() === agentUrl && box.width >= vp.width * 0.85 && box.height >= vp.height * 0.85,
    `tapping the name opens the agent card over ~90% of the screen, same page (${Math.round(box.width)}x${Math.round(box.height)} of ${vp.width}x${vp.height})`)
  const tplBox = card.getByRole('region', { name: 'From template k8s-agent' })
  await tplBox.getByRole('textbox', { name: 'System prompt' }).waitFor()
  check(await tplBox.getByRole('textbox', { name: 'System prompt' }).inputValue() === 'You are a Kubernetes operations assistant.' &&
    await tplBox.getByRole('textbox', { name: 'System prompt' }).evaluate((t) => t.readOnly) &&
    (await tplBox.innerText()).includes('default-model-config'),
  "the card boxes the template's read-only system prompt and model config under its name")
  const tplText = await tplBox.innerText()
  check(tplText.split('kagent-tool-server').length === 2 && /Needs approval\s+k8s_delete_pod/.test(tplText) && tplText.includes('builtin: kagent-builtin-prompts'),
    'MCP servers are listed once each, naming the tools that need approval, and prompt sources')
  check((await card.innerText()).includes('Harness') && !(await tplBox.innerText()).includes('Harness'), "the agent's own settings sit outside the template box")
  await shoot(p, 'phone-agent-card')
  await card.getByRole('button', { name: 'Close agent details' }).click()
  await card.waitFor({ state: 'hidden' })
  check(p.url() === agentUrl, 'the X closes the card, back on the agent page')

  await p.goto(BASE + '/ui/chats/kagent/release-notes')
  await p.locator('.pager .hero .title button').click()
  const rn = p.getByRole('dialog', { name: 'release-notes' })
  await rn.waitFor()
  const rnText = await rn.innerText()
  check(await rn.locator('.tpl-box').count() === 0 && rnText.includes('github-api') && rnText.includes('github-mcp') && rnText.includes('All tools') &&
    await rn.getByRole('textbox', { name: 'System prompt' }).inputValue() === 'You write short, accurate release notes.',
  'an inline agent shows its prompt, MCP servers and egress policies without a template box')
  await p.keyboard.press('Escape')
  await rn.waitFor({ state: 'hidden' })
  check(true, 'Escape closes the card')

  await p.goto(BASE + '/ui/chats/kagent/support-triage')
  await p.locator('.pager .hero .title button').click()
  const st = p.getByRole('dialog', { name: 'support-triage' })
  await st.getByText('From ConfigMap').waitFor()
  check((await st.innerText()).includes('support-prompts') && await st.getByRole('textbox', { name: 'System prompt' }).count() === 0,
    'a prompt kept in a ConfigMap is named, not shown empty')
  await p.mouse.click(3, Math.round(vp.height / 2))
  await st.waitFor({ state: 'hidden' })
  check(true, 'a tap outside the card closes it')
  await p.goto(agentUrl)
  await p.getByRole('heading', { name: 'k8s-agent' }).waitFor()

  const blank = await p.evaluate(() => {
    const bar = document.querySelector('.bottombar').getBoundingClientRect().top
    const list = document.querySelector('.pager .list').getBoundingClientRect().bottom
    const y = Math.max(list + 8, bar - 40)
    return { y: Math.round(y), pager: !!document.elementFromPoint(206, y)?.closest('.pager') && y < bar }
  })
  check(blank.pager, `the blank space under an agent's chats swipes too (y=${blank.y} is in the pager)`)
  await p.getByText('New chat', { exact: true }).click()
  await p.getByLabel('Message').waitFor()
  check(!(await p.locator('.bottombar').isVisible()), 'an open chat hides the bottom bar (immersive)')

  // A turn's stream has no deadline (a grpc-timeout ended long turns after 30 s); single calls keep 30 s.
  const deadlines = { stream: [], unary: [] }
  const sniffDeadline = (req) => {
    if (!req.url().includes('/api/')) return
    const kind = /\/(SendStreamingMessage|SubscribeToTask)$/.test(req.url()) ? 'stream' : /\/api\/v1\//.test(req.url()) ? null : 'unary'
    if (kind) deadlines[kind].push(req.headers()['grpc-timeout'] ?? 'none')
  }
  p.on('request', sniffDeadline)
  const msg = p.getByLabel('Message', { exact: true })
  await msg.fill('How are the pods in kagent doing?')
  await p.getByRole('button', { name: 'Send' }).click()
  await p.locator('.bubble-user').getByText('How are the pods').waitFor()
  await p.locator('.toolrun').first().waitFor()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  check(await p.locator('.bubble-agent .md').count() > 0, 'a message streams back an answer with its tool calls')
  const chatTitle = p.locator('.chat-title .row-name')
  await chatTitle.getByText('How are the pods in kagent', { exact: true }).waitFor({ timeout: 10000 })
  check(true, "a finished turn titles the chat (the titler's reply without its label and quotes)")
  // After a reload the titler's sends still get new message ids. kagent answers a messageId the chat already
  // holds with that old turn, and a per-page counter (msg-1, msg-2...) once put another chat's title here.
  await p.reload() // reading the chat back is single calls
  await msg.fill('Which node runs the controller?')
  p.off('request', sniffDeadline)
  check(deadlines.stream.length > 0 && deadlines.stream.every((t) => t === 'none') && deadlines.unary.length > 0 && deadlines.unary.every((t) => t === '30000m'),
    "a turn's stream has no deadline; single calls keep 30 s", () => JSON.stringify(deadlines))
  await p.getByRole('button', { name: 'Send' }).click()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  const retitled = await chatTitle.getByText('Which node runs the controller', { exact: true })
    .waitFor({ timeout: 10000 }).then(() => true, () => false)
  const shown = await chatTitle.innerText()
  check(retitled, 'after a reload the titler runs a new turn (no reused message id)', () => shown)
  const run1 = p.locator('.toolrun').last()
  check(await run1.locator('.toolrun-line').first().innerText() === 'Used 1 tool' && await p.locator('.bubble .tool').count() === 0,
    `tool calls and results fold into one block that sums up (${await run1.locator('.toolrun-line').first().innerText()})`)
  await run1.locator(':scope > summary').click()
  check(await run1.getByRole('list', { name: 'Tool calls' }).getByText('k8s_get_pods').count() === 1
    && await run1.getByLabel('Finished', { exact: true }).count() === 1, 'tapping the block lists the call, finished')
  await run1.locator(':scope > summary').click()
  check(await p.locator('.bubble-agent .md strong').count() > 0 && !(await p.locator('.bubble-agent').last().innerText()).includes('**'),
    'agent replies render markdown')
  await fits(p, 'chat')
  await shoot(p, 'phone-chat')

  // Streaming follows the bottom, until the reader scrolls up; back at the bottom, it follows again.
  const gap = () => p.evaluate(() => Math.round(document.documentElement.scrollHeight - (window.scrollY + window.innerHeight)))
  await msg.fill('Please write at length about the pods')
  await p.getByRole('button', { name: 'Send' }).click()
  await p.locator('.bubble-agent').last().getByText('Paragraph 8:').waitFor({ timeout: 10000 })
  const g1 = await gap()
  check(g1 <= 32, 'a long answer keeps its newest words in view as it streams', () => `gap ${g1}`)
  // A slow drag, then wait for any fling to stop: momentum is the browser's, not the app's.
  const settle = () => p.waitForFunction(() => new Promise((ok) => {
    const y = window.scrollY
    setTimeout(() => ok(window.scrollY === y), 250)
  }), null, { timeout: 5000 })
  await touchDrag(p, { x: 200, y: 250 }, { x: 200, y: 650 }, 40)
  await settle()
  const readAt = await p.evaluate(() => window.scrollY)
  await p.waitForTimeout(1200)
  await p.waitForTimeout(1200)
  const stillAt = await p.evaluate(() => window.scrollY)
  const g2 = await gap()
  check(await p.getByRole('button', { name: 'Stop' }).isVisible() && Math.abs(stillAt - readAt) < 4 && g2 > 100,
    'scrolled up mid-stream, the page stays put while words keep coming', () => `${readAt} -> ${stillAt}, gap ${g2}`)
  const jumpBtn = p.getByRole('button', { name: 'More below: jump to the newest' })
  await jumpBtn.waitFor()
  const jb = await jumpBtn.boundingBox(), cb = await p.locator('.composer').boundingBox()
  check(jb && cb && jb.y + jb.height <= cb.y && Math.abs(jb.x + jb.width / 2 - (cb.x + cb.width / 2)) < 2,
    'more arriving below shows a ↓ button, centred just above the composer', () => JSON.stringify([jb, cb]))
  await shoot(p, 'phone-chat-jump')
  await jumpBtn.tap()
  await p.waitForTimeout(800)
  const gj = await gap()
  check(await p.getByRole('button', { name: 'Stop' }).isVisible() && gj <= 32 && !(await jumpBtn.isVisible()),
    'tapping ↓ goes to the bottom, hides it, and follows the stream again', () => `gap ${gj}`)
  await touchDrag(p, { x: 200, y: 250 }, { x: 200, y: 650 }, 40)
  await settle()
  await jumpBtn.waitFor({ timeout: 3000 })
  await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await p.waitForTimeout(800)
  const g3 = await gap()
  check(await p.getByRole('button', { name: 'Stop' }).isVisible() && g3 <= 32 && !(await jumpBtn.isVisible()),
    'scrolled back to the bottom by hand, ↓ goes and it follows the stream again', () => `gap ${g3}`)
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 20000 })
  const g4 = await gap()
  check(g4 <= 32, 'and ends at the bottom', () => `gap ${g4}`)

  // Double-tapping a table stops it wrapping (it scrolls sideways); one table at a time; again wraps it again.
  await msg.fill('Please show me tables of the pods')
  await p.getByRole('button', { name: 'Send' }).click()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  const frames = p.locator('.bubble-agent').last().locator('.md-scroll')
  check(await frames.count() === 2, 'the reply has two tables')
  const wideOf = () => frames.evaluateAll((fs) => fs.map((f) => f.classList.contains('md-nowrap') && getComputedStyle(f.querySelector('td')).whiteSpace === 'nowrap' && f.scrollWidth > f.clientWidth + 20))
  // Centred first: scrollIntoViewIfNeeded counts a table under the sticky composer as visible.
  const tapTwice = async (loc) => {
    await loc.evaluate((e) => e.scrollIntoView({ block: 'center' }))
    await p.waitForTimeout(100)
    const b = await loc.boundingBox()
    const at = { x: b.x + Math.min(60, b.width / 2), y: b.y + Math.min(30, b.height / 2) }
    const hit = await loc.evaluate((e, { x, y }) => e.contains(document.elementFromPoint(x, y)), at)
    check(hit, 'the double tap lands on its target')
    await p.touchscreen.tap(at.x, at.y)
    await p.waitForTimeout(80)
    await p.touchscreen.tap(at.x, at.y)
    await p.waitForTimeout(150)
  }
  check(JSON.stringify(await wideOf()) === '[false,false]', 'tables wrap to start with')
  await frames.first().evaluate((e) => e.scrollIntoView({ block: 'center' }))
  await p.waitForTimeout(100)
  await p.touchscreen.tap(...await frames.first().boundingBox().then((b) => [b.x + 40, b.y + 20]))
  await p.waitForTimeout(500)
  check(JSON.stringify(await wideOf()) === '[false,false]', 'a single tap changes nothing')
  await tapTwice(frames.first())
  check(JSON.stringify(await wideOf()) === '[true,false]', 'a double tap on a table stops it wrapping, and it scrolls sideways')
  await shoot(p, 'phone-chat-table-wide')
  await tapTwice(p.locator('.bubble-agent').last().getByText('Some text between the tables.'))
  check(JSON.stringify(await wideOf()) === '[true,false]', 'a double tap on text outside a table changes nothing')
  await tapTwice(frames.nth(1))
  check(JSON.stringify(await wideOf()) === '[false,true]', 'a double tap on another table wraps the first again and unwraps this one')
  await tapTwice(frames.nth(1))
  check(JSON.stringify(await wideOf()) === '[false,false]', 'a double tap on the wide table wraps it again')
  check(await p.evaluate(() => String(window.getSelection())) === '', 'double taps leave no word selected')
  await p.waitForTimeout(700) // a dblclick just after a touch double tap is the phone's own echo of it, ignored
  await frames.first().dblclick()
  const byMouse = JSON.stringify(await wideOf())
  await frames.first().dblclick()
  check(byMouse === '[true,false]' && JSON.stringify(await wideOf()) === '[false,false]', 'a mouse double-click does the same, and back', () => byMouse)

  // Gemini's thought signature (an untyped data part after the answer, in the same artifact) is not drawn,
  // streamed or reloaded.
  await msg.fill('Answer as Gemini about the web pod')
  await p.getByRole('button', { name: 'Send' }).click()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  const geminiShown = async () => {
    const last = p.locator('.bubble-agent').last()
    await last.getByText('said as Gemini would').waitFor({ timeout: 10000 })
    return { pre: await last.locator('pre.data').count(), sig: (await p.locator('.transcript').innerText()).includes('thoughtSignature') }
  }
  const sigLive = await geminiShown()
  check(sigLive.pre === 0 && !sigLive.sig, 'a Gemini thought signature after the answer is not shown', () => JSON.stringify(sigLive))
  await p.reload()
  const sigStored = await geminiShown()
  check(sigStored.pre === 0 && !sigStored.sig, 'nor after a reload, from the stored task', () => JSON.stringify(sigStored))

  // A turn with a failing call: the block updates in place, with finished/failed counts once one failed.
  const runsBefore = await p.locator('.toolrun').count()
  await msg.fill('Any warnings in kagent?')
  await p.getByRole('button', { name: 'Send' }).click()
  const live = p.locator('.toolrun.live')
  await live.getByText('Calling k8s_get_events…').waitFor({ timeout: 5000 })
  check(await live.locator('.toolrun-bad').count() === 0, 'while nothing has failed the line shows only the call (Calling k8s_get_events…)')
  await live.getByText('Calling k8s_get_pods…').waitFor({ timeout: 5000 })
  const liveText = await live.locator(':scope > summary').innerText()
  check(liveText === 'Calling k8s_get_pods… · 0 finished · 1 failed', `the same block moves to the next call and counts the failure (${liveText})`)
  check(await p.locator('.toolrun').count() === runsBefore + 1, 'the two calls share one block')
  await shoot(p, 'phone-tools-live')
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  await chatTitle.getByText('Any warnings in kagent', { exact: true }).waitFor({ timeout: 10000 })
  check(true, 'the next finished turn retitles the chat from its latest exchanges')
  p.once('dialog', (d) => void d.accept('  My own  name '))
  await p.getByRole('button', { name: /^Rename chat Any warnings/ }).click()
  await chatTitle.getByText('My own name', { exact: true }).waitFor({ timeout: 5000 })
  check(true, 'tapping the title renames the chat (spaces tidied for kagent)')
  // The server does the titling: asking twice at once answers 202 then 409 (underway), the status route reports
  // the result, a chat already titled for its latest turn answers 200, another user's (or no) chat 404.
  const titling = await p.evaluate(async (id) => {
    const h = { Authorization: `Bearer ${JSON.parse(localStorage.getItem('kagent-pwa.auth')).token}` }
    const post = (chat) => fetch(`/api/v1/chats/${chat}/title`, { method: 'POST', headers: h }).then((r) => r.status)
    const codes = (await Promise.all([post(id), post(id)])).sort()
    let st
    for (let i = 0; i < 50; i++) {
      st = (await (await fetch(`/api/v1/titles?chat=${id}`, { headers: h })).json())[id]
      if (st.state !== 'queued' && st.state !== 'running') break
      await new Promise((r) => setTimeout(r, 200))
    }
    const again = await post(id)
    const missing = await post('0190f000-0000-7000-8000-000000000000')
    const stats = await (await fetch('/api/v1/titler/stats', { headers: h })).json()
    return { codes, st, again, missing, stats }
  }, new URL(p.url()).pathname.split('/').pop())
  check(titling.codes.join() === '202,409', 'asking for a title twice at once: queued, then 409 underway', () => JSON.stringify(titling.codes))
  check(titling.st?.state === 'done' && titling.st.name === 'Any warnings in kagent' && titling.again === 200 && titling.missing === 404,
    'the status route reports the title; asking again answers 200 (current); an unknown chat 404', () => JSON.stringify(titling))
  check(titling.stats.leader === true && titling.stats.totals?.titled >= 3 && titling.stats.titlerChats?.current === 1,
    'the titler stats count the titles and the one titler chat in use', () => JSON.stringify(titling.stats))
  const leases = await (await fetch(FAKE + '/fake/leases')).json()
  check(leases.length === 1 && leases[0].spec.holderIdentity === 'kagent-pwa-dev' && leases[0].metadata.annotations?.['kagent-pwa/pod-ip'] === '10.0.0.1',
    'the titling replica holds the Lease (MicroTime renewals accepted), naming its pod IP', () => JSON.stringify(leases))
  await p.reload()
  await chatTitle.getByText('Any warnings in kagent', { exact: true }).waitFor({ timeout: 5000 })
  const run2 = p.locator('.toolrun').last()
  const done = await run2.locator('.toolrun-line').first().innerText()
  const colors = await run2.evaluate((el) => ({
    ok: getComputedStyle(el.querySelector('.toolrun-ok')).color, bad: getComputedStyle(el.querySelector('.toolrun-bad')).color,
  }))
  check(done === 'Used 2 tools · 1 finished · 1 failed' && colors.ok === 'rgb(22, 101, 52)' && colors.bad === 'rgb(153, 27, 27)',
    `when the turn ends the block sums up, finished in green and failed in red (${done}; ${colors.ok} / ${colors.bad})`)
  await run2.locator(':scope > summary').click()
  check(await run2.getByLabel('Failed', { exact: true }).count() === 1 && await run2.getByLabel('Finished', { exact: true }).count() === 1, 'the expanded block marks the failed call')
  await shoot(p, 'phone-tools-done')
  await run2.locator(':scope > summary').click()

  await msg.fill('Delete the crashing pod, I approve')
  await p.getByRole('button', { name: 'Send' }).click()
  const ask = p.getByRole('region', { name: 'Approval needed' })
  await ask.waitFor({ timeout: 15000 })
  check(await ask.getByText('k8s_delete_pod').count() > 0, 'a tool that needs approval asks first, naming the tool')
  check(await p.locator('.toolrun.live > summary').innerText() === 'Waiting for approval: k8s_delete_pod',
    `the tool line says it is waiting for approval (${await p.locator('.toolrun.live > summary').innerText().catch(() => 'none')})`)
  await p.waitForTimeout(300) // let the scroll settle
  const clear = await p.evaluate(() => {
    const btn = [...document.querySelectorAll('.question button')].pop().getBoundingClientRect()
    const composer = document.querySelector('.composer').getBoundingClientRect()
    return { btn: btn.bottom, composer: composer.top }
  })
  check(clear.btn <= clear.composer, `the approval buttons sit above the composer (${Math.round(clear.btn)} ≤ ${Math.round(clear.composer)})`)
  await fits(p, 'approval card')
  await shoot(p, 'phone-approval')
  await ask.getByRole('button', { name: 'Approve' }).click()
  await ask.waitFor({ state: 'detached', timeout: 15000 })
  await p.locator('.hitl-record').getByText('approved').waitFor({ timeout: 15000 })
  await p.getByRole('status', { name: 'The agent is working' }).waitFor({ state: 'detached', timeout: 15000 })
  check(true, 'Approve resumes the turn and the decision stays in the transcript')
  const approvedRun = await p.locator('.toolrun').last().locator('.toolrun-line').first().innerText()
  check(approvedRun === 'Used 1 tool', `the approved call finishes in the block that showed it (${approvedRun})`)

  // ---------- queued messages ----------
  // While a turn runs, a message sent waits as Queued and goes when the turn ends (the slow fake tool: ~4 s).
  const queued = p.getByRole('region', { name: 'Queued messages' })
  const slowCall = () => p.locator('.toolrun.live').getByText('Calling k8s_get_pods…').waitFor({ timeout: 5000 })
  await msg.fill('Check the pods, take your time')
  await p.getByRole('button', { name: 'Send' }).click()
  await slowCall()
  await msg.fill('Then list the services')
  const queueBtn = p.getByRole('button', { name: 'Queue message' })
  check(await queueBtn.isVisible() && await p.getByRole('button', { name: 'Stop' }).count() === 0,
    'while the agent works, typed text turns the Stop button into Queue')
  await queueBtn.click()
  await queued.getByText('Then list the services').waitFor()
  check((await queued.innerText()).includes('Sends when the agent finishes') && await p.getByRole('button', { name: 'Stop' }).isVisible(),
    'a message sent mid-turn shows as Queued, with a hint, and Stop is back')
  await fits(p, 'queued message')
  await shoot(p, 'phone-queued')
  await queued.waitFor({ state: 'detached', timeout: 15000 })
  await p.locator('.bubble-user:not(.bubble-queued)').getByText('Then list the services').waitFor()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  {
    const agentTexts = await p.locator('.bubble-agent').allInnerTexts()
    check(agentTexts.some((t) => t.includes('Done taking my time with "Check the pods')) && agentTexts.at(-1).includes('Then list the services'),
      'the queued message is sent when the turn ends, after its answer')
  }

  // A reload mid-turn: the page follows the running turn to its answer, and the queue (kept in the browser) still goes.
  await msg.fill('Look again, take your time')
  await p.getByRole('button', { name: 'Send' }).click()
  await slowCall()
  await msg.fill('And the nodes')
  await queueBtn.click()
  await queued.getByText('And the nodes').waitFor()
  await p.reload()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ timeout: 5000 })
  check(await queued.getByText('And the nodes').isVisible(), 'after a reload mid-turn the chat shows the turn still running, and the queue is kept')
  await p.locator('.bubble-agent').getByText('Done taking my time with "Look again').waitFor({ timeout: 15000 })
  await p.locator('.bubble-user:not(.bubble-queued)').getByText('And the nodes').waitFor({ timeout: 15000 })
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  check(await queued.count() === 0 && (await p.locator('.bubble-agent').last().innerText()).includes('And the nodes'),
    "the reloaded page gets the running turn's answer, then sends the queued message")

  // Send now: stops the running turn and sends the queued message at once.
  await msg.fill('One more pass, take your time')
  await p.getByRole('button', { name: 'Send' }).click()
  await slowCall()
  await msg.fill('Skip that, just say hi')
  await queueBtn.click()
  await queued.getByRole('button', { name: 'Send now' }).click()
  await p.locator('.bubble-user:not(.bubble-queued)').getByText('Skip that, just say hi').waitFor({ timeout: 5000 })
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  check(await p.locator('.bubble-agent').getByText('Done taking my time with "One more pass').count() === 0 &&
    (await p.locator('.bubble-agent').last().innerText()).includes('Skip that, just say hi'),
  'Send now stops the running turn and sends the queued message at once')

  // ---------- a turn this page is not following ----------
  // A second tab starts a turn. A message sent here is refused by kagent as busy: no error shows (not even for a
  // moment), it waits in the queue, this page follows the running turn, and the message goes once that turn ends.
  const userBubbles = (text) => p.locator('.bubble-user:not(.bubble-queued)').filter({ hasText: text }).count()
  const p2 = await p.context().newPage()
  watch(p2)
  await p2.goto(p.url())
  const msg2 = p2.getByLabel('Message', { exact: true })
  await msg2.fill('From the other tab, take your time')
  await p2.getByRole('button', { name: 'Send' }).click()
  await p2.locator('.toolrun.live').getByText('Calling k8s_get_pods…').waitFor({ timeout: 5000 })
  check(await p.getByRole('button', { name: 'Stop' }).count() === 0 && await p.getByText('From the other tab').count() === 0,
    "before it sends, this page knows nothing of the other tab's turn")
  await p.evaluate(() => {
    window.__turnErrorSeen = false
    window.__turnErrorWatch = new MutationObserver(() => { if (document.querySelector('.transcript .error')) window.__turnErrorSeen = true })
    window.__turnErrorWatch.observe(document.body, { subtree: true, childList: true })
  })
  await msg.fill('Hello from the first tab')
  await p.getByRole('button', { name: 'Send' }).click()
  await queued.getByText('Hello from the first tab').waitFor({ timeout: 5000 })
  await p.locator('.bubble-agent').getByText('Done taking my time with "From the other tab').waitFor({ timeout: 15000 })
  check(await p.evaluate(() => window.__turnErrorSeen) === false, "a send refused as busy shows no error, waits in the queue, and the page follows the other tab's turn to its answer")
  await p.locator('.bubble-user:not(.bubble-queued)').getByText('Hello from the first tab').waitFor({ timeout: 20000 })
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  check(await queued.count() === 0 && await userBubbles('Hello from the first tab') === 1 &&
    (await p.locator('.bubble-agent').last().innerText()).includes('Hello from the first tab') && await p.evaluate(() => window.__turnErrorSeen) === false,
  'then the queued message goes, once, with no error at any point')
  await p.evaluate(() => window.__turnErrorWatch.disconnect())

  // A page hidden while the other tab starts a turn (a phone asleep) follows that turn when it is shown again.
  const setVisibility = (state) => p.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
  await setVisibility('hidden')
  await msg2.fill('Second look from the other tab, take your time')
  await p2.getByRole('button', { name: 'Send' }).click()
  await p2.locator('.toolrun.live').getByText('Calling k8s_get_pods…').waitFor({ timeout: 5000 })
  check(await p.getByRole('button', { name: 'Stop' }).count() === 0 && await p.getByText('Second look from the other tab').count() === 0,
    "while hidden, the page has not seen the other tab's new turn")
  await setVisibility('visible')
  await p.getByRole('button', { name: 'Stop' }).waitFor({ timeout: 5000 })
  await p.locator('.bubble-agent').getByText('Done taking my time with "Second look').waitFor({ timeout: 15000 })
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  check(true, 'shown again, the page follows the running turn to its answer')

  // A question answered in the other tab while this page slept, and the next one asked: shown again, the page
  // has the new question with nothing picked (the card kept the old question's picks, and a longer question
  // broke it).
  {
    const asks = p.getByRole('region', { name: 'The agent asks' })
    const picked = (n) => p.waitForFunction((want) => document.querySelectorAll('.question .chip[aria-pressed="true"]').length === want, n, { timeout: 3000 }).then(() => true, () => false)
    await msg.fill('Please ask which namespace')
    await p.getByRole('button', { name: 'Send' }).click()
    await asks.waitFor({ timeout: 15000 })
    await asks.getByRole('button', { name: 'platform', exact: true }).click()
    check(await picked(1), 'a choice picked in a question shows as picked')
    await setVisibility('hidden')
    await p2.reload()
    const asks2 = p2.getByRole('region', { name: 'The agent asks' })
    await asks2.waitFor({ timeout: 15000 })
    await asks2.getByRole('button', { name: 'default', exact: true }).click()
    await asks2.getByRole('button', { name: 'Answer', exact: true }).click()
    await p2.locator('.bubble-agent').getByText('Looking at default').waitFor({ timeout: 15000 })
    await p2.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
    await msg2.fill('Now ask me again')
    await p2.getByRole('button', { name: 'Send' }).click()
    await p2.locator('.bubble-user').getByText('Now ask me again').waitFor({ timeout: 5000 })
    await asks2.waitFor({ timeout: 15000 })
    await setVisibility('visible')
    await p.locator('.bubble-user').getByText('Now ask me again').waitFor({ timeout: 10000 })
    const fresh = await picked(0)
    const cards = await asks.count()
    check(fresh && cards === 1, 'a question answered in another tab and followed by a new one: shown again, the page has the new one with nothing picked',
      () => `the old pick ${fresh ? 'is gone' : 'is still there'}, ${cards} question cards`)
    await asks.getByRole('button', { name: 'kagent', exact: true }).click()
    await asks.getByRole('button', { name: 'Answer', exact: true }).click()
    await p.locator('.bubble-agent').getByText('Looking at kagent').waitFor({ timeout: 15000 })
    await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  }
  await p2.close()

  // A message on its way when the page goes away (a reload, a closed app): the send is held up before it
  // reaches kagent, and the page reloads. The message is still in this browser and goes, once, when the chat
  // is open again. (It was taken out of storage as the send began, and lost.)
  {
    let held = true
    const holdSend = async (route) => { if (!held) await route.continue() }
    await p.route('**/SendStreamingMessage', holdSend)
    await msg.fill('Sent as the page went away')
    await p.getByRole('button', { name: 'Send' }).click()
    await p.locator('.bubble-user').getByText('Sent as the page went away').waitFor({ timeout: 5000 })
    await p.waitForTimeout(300)
    const kept = await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('kagent-pwa.queue.')).map((k) => localStorage.getItem(k)).join())
    held = false
    await p.reload()
    await p.locator('.bubble-agent').getByText('Sent as the page went away').waitFor({ timeout: 20000 })
    await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
    await p.unroute('**/SendStreamingMessage', holdSend)
    const left = await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('kagent-pwa.queue.')).length)
    check(kept.includes('Sent as the page went away') && await userBubbles('Sent as the page went away') === 1 && await queued.count() === 0 && left === 0,
      'a message on its way when the page reloads is kept in this browser, and sent once when the chat opens again', () => `kept [${kept}], left in storage ${left}`)
  }

  // A send that fails before kagent accepts it: the error shows, the message is back in the queue (held, not in
  // the transcript), and Retry sends it from there, once.
  await msg.fill('Say hello, refuse this once')
  await p.getByRole('button', { name: 'Send' }).click()
  const turnErr = p.locator('.transcript .error')
  await turnErr.waitFor({ timeout: 5000 })
  await p.waitForTimeout(1000) // a held queue does not send by itself
  const errShown = await turnErr.innerText()
  const queueShown = await queued.innerText().catch(() => 'no queue')
  check(errShown.includes('refused this message') && queueShown.includes('Say hello, refuse this once') &&
    await userBubbles('Say hello, refuse this once') === 0 && queueShown.includes('The last turn failed'),
  'a send that fails before kagent accepts it shows the error and waits at the front of the queue, held', () => `${errShown} | ${queueShown}`)
  await turnErr.getByRole('button', { name: 'Retry' }).click()
  await p.locator('.bubble-agent').getByText('for "Say hello, refuse this once"').waitFor({ timeout: 15000 })
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  check(await queued.count() === 0 && await turnErr.count() === 0 && await userBubbles('Say hello, refuse this once') === 1 &&
    await p.locator('.bubble-agent').filter({ hasText: 'for "Say hello, refuse this once"' }).count() === 1,
  'Retry sends it from the queue, and it is answered once')

  // ---------- sign-in links (an MCP server's URL elicitation) ----------
  const signin = p.getByRole('region', { name: 'Sign-in link' })
  await msg.fill('Sign in and list the repos')
  await p.getByRole('button', { name: 'Send' }).click()
  await signin.waitFor({ timeout: 15000 })
  const link = await signin.getByRole('link').evaluate((a) => ({ href: a.href, target: a.target, rel: a.rel, text: a.textContent }))
  const signinText = await signin.innerText()
  check(link.target === '_blank' && link.rel === 'noopener noreferrer' && link.href === 'https://auth.github-mcp.example.com/login/device?code=FAKE-1234' &&
    link.text.includes('auth.github-mcp.example.com') && signinText.includes('github-mcp asks you to open a link to continue') &&
    signinText.includes('Sign in to GitHub so the agent can read your repositories.'),
  "the sign-in card names the server, shows its message and the link's host, and opens it in a new tab (noopener noreferrer)", () => JSON.stringify({ link, signinText }))
  check(await p.locator('.toolrun.live > summary').innerText() === 'Waiting for sign-in: github_list_repos',
    `the tool line says it waits for the sign-in (${await p.locator('.toolrun.live > summary').innerText().catch(() => 'none')})`)
  await p.waitForTimeout(300) // let the scroll settle
  const signinClear = await p.evaluate(() => {
    const btn = [...document.querySelectorAll('.question button')].pop().getBoundingClientRect()
    return { btn: btn.bottom, composer: document.querySelector('.composer').getBoundingClientRect().top }
  })
  check(signinClear.btn <= signinClear.composer, `the sign-in buttons sit above the composer (${Math.round(signinClear.btn)} ≤ ${Math.round(signinClear.composer)})`)
  await fits(p, 'sign-in card')
  await shoot(p, 'phone-signin')
  await signin.getByRole('button', { name: "I've finished" }).click()
  await signin.waitFor({ state: 'detached', timeout: 15000 })
  await p.locator('.bubble-agent').getByText('Signed in. kagent-dev has three repositories').waitFor({ timeout: 15000 })
  await p.getByRole('status', { name: 'The agent is working' }).waitFor({ state: 'detached', timeout: 15000 })
  check(true, "I've finished resumes the turn")
  await msg.fill('Sign in once more and list the repos')
  await p.getByRole('button', { name: 'Send' }).click()
  await signin.getByRole('button', { name: 'Decline' }).click({ timeout: 15000 })
  await signin.waitFor({ state: 'detached', timeout: 15000 })
  await p.locator('.bubble-agent').getByText('Okay, without signing in I cannot list the repositories.').waitFor({ timeout: 15000 })
  await p.getByRole('status', { name: 'The agent is working' }).waitFor({ state: 'detached', timeout: 15000 })
  check(true, 'Decline resumes the turn too')
  // A tool approval that carries a sign-in link shows it above Approve / Reject.
  await msg.fill('Sign in to GitHub, I approve')
  await p.getByRole('button', { name: 'Send' }).click()
  const linkedAsk = p.getByRole('region', { name: 'Approval needed' })
  await linkedAsk.waitFor({ timeout: 15000 })
  const askLink = linkedAsk.getByRole('link')
  check(await askLink.count() === 1 && await askLink.getAttribute('target') === '_blank' && await askLink.getAttribute('rel') === 'noopener noreferrer' &&
    (await linkedAsk.innerText()).includes('github-mcp asks you to open a link for github_list_repos'),
  'a tool approval that carries a sign-in link shows the link above Approve')
  await fits(p, 'approval with a sign-in link')
  await linkedAsk.getByRole('button', { name: 'Approve' }).click()
  await linkedAsk.waitFor({ state: 'detached', timeout: 15000 })
  await p.locator('.bubble-agent').getByText('Signed in. kagent-dev has three repositories').nth(1).waitFor({ timeout: 15000 })
  await p.getByRole('status', { name: 'The agent is working' }).waitFor({ state: 'detached', timeout: 15000 })
  check(true, 'approving it resumes the turn')

  // ---------- tool approvals: a decision per call, a reason, the Me switch, the mark on waiting chats ----------
  const approvalChat = new URL(p.url()).pathname.split('/').pop()
  const approvalRows = p.getByRole('list', { name: 'Chats' })
  const waitingRow = approvalRows.locator(`a.row[href$="${approvalChat}"]`)
  await msg.fill('Delete the pod and scale the api, I approve both')
  await p.getByRole('button', { name: 'Send' }).click()
  const multi = p.getByRole('region', { name: 'Approval needed' })
  await multi.waitFor({ timeout: 15000 })
  const submit = multi.getByRole('button', { name: 'Submit decisions' })
  const delCall = multi.getByRole('group', { name: 'k8s_delete_pod' })
  const scaleCall = multi.getByRole('group', { name: 'k8s_scale' })
  check(await delCall.count() === 1 && await scaleCall.count() === 1 && await submit.isDisabled() && (await multi.innerText()).includes('2 of 2 left to decide'),
    'a pause that asks for two calls offers Approve / Reject for each, and Submit waits until both are decided')
  // The chat lists mark it while it waits.
  await p.getByRole('link', { name: 'Back to k8s-agent' }).click()
  await waitingRow.getByText('Waiting for you').waitFor({ timeout: 5000 })
  check(await approvalRows.getByText('Waiting for you').count() === 1, "the agent's chats mark the one that waits for you, and no other")
  await fits(p, 'chats with a waiting mark')
  await shoot(p, 'phone-waiting')
  await tab(p, 'Chats')
  await p.getByRole('list', { name: 'Recent chats' }).locator(`a.row[href*="${approvalChat}"]`).getByText('Waiting for you').waitFor({ timeout: 5000 })
  check(await p.getByRole('list', { name: 'Recent chats' }).getByText('Waiting for you').count() === 1, 'Recent marks it too')
  await p.goBack()
  await waitingRow.click()
  await multi.waitFor({ timeout: 15000 })
  await delCall.getByRole('button', { name: 'Approve' }).click()
  check(await submit.isDisabled() && (await multi.innerText()).includes('1 of 2 left to decide'), 'one decision of two is not enough to submit')
  await scaleCall.getByRole('button', { name: 'Reject' }).click()
  check(await submit.isEnabled() && await delCall.getByRole('button', { name: 'Add a reason' }).count() === 0, 'with both decided Submit opens; only the rejected call offers a reason')
  await scaleCall.getByRole('button', { name: 'Add a reason' }).click()
  const why = scaleCall.getByRole('textbox', { name: 'Reason for rejecting k8s_scale' })
  check(await why.evaluate((el) => el === document.activeElement), 'Add a reason opens a field, ready to type in')
  await why.fill('three is too many')
  await p.waitForTimeout(300) // let the scroll settle
  const multiClear = await p.evaluate(() => ({
    card: document.querySelector('.question').getBoundingClientRect().bottom, composer: document.querySelector('.composer').getBoundingClientRect().top,
  }))
  check(multiClear.card <= multiClear.composer, `the card with its reason field ends above the composer (${Math.round(multiClear.card)} ≤ ${Math.round(multiClear.composer)})`)
  await fits(p, 'approval card with two calls and a reason')
  // The phone keyboard opens for the reason field: the page gets shorter, and the card's end must stay in reach.
  await p.setViewportSize({ width: 412, height: 560 })
  await p.waitForTimeout(400)
  const kbd = await p.evaluate(() => ({
    card: document.querySelector('.question').getBoundingClientRect().bottom, composer: document.querySelector('.composer').getBoundingClientRect().top,
    field: document.querySelector('.ask-reason').getBoundingClientRect().top, bar: document.querySelector('.chat-top').getBoundingClientRect().bottom,
  }))
  check(kbd.card <= kbd.composer && kbd.field >= kbd.bar,
    `with the keyboard open the card still ends above the composer and the reason field shows (${Math.round(kbd.card)} ≤ ${Math.round(kbd.composer)}; field at ${Math.round(kbd.field)}, bar ends at ${Math.round(kbd.bar)})`)
  await p.setViewportSize({ width: 412, height: 891 })
  await p.waitForTimeout(300)
  await shoot(p, 'phone-approval-each')
  await submit.click()
  await multi.waitFor({ state: 'detached', timeout: 15000 })
  await p.locator('.bubble-agent').getByText('Done: k8s_delete_pod ran, k8s_scale was skipped.').waitFor({ timeout: 15000 })
  await p.getByRole('status', { name: 'The agent is working' }).waitFor({ state: 'detached', timeout: 15000 })
  const eachRecord = () => p.locator('.hitl-record').last().innerText()
  const eachText = await eachRecord()
  check(/k8s_delete_pod approved/.test(eachText) && /k8s_scale rejected/.test(eachText) && eachText.includes('Reason: three is too many'),
    `each call gets its own decision, and the transcript keeps the reason (${eachText.replace(/\s+/g, ' ')})`)
  const scaleResult = await p.locator('.toolrun').last().locator('.tool-result').allTextContents()
  check(scaleResult.some((t) => t.includes('k8s_delete_pod done')) && scaleResult.some((t) => t.includes('call is rejected Reason: three is too many')),
    'the approved call ran and the agent was told why the other was rejected')
  await p.reload()
  await p.locator('.hitl-record').last().getByText('Reason: three is too many').waitFor({ timeout: 10000 })
  check(true, 'the reason is still in the transcript after a reload')
  await p.getByRole('link', { name: 'Back to k8s-agent' }).click()
  await waitingRow.waitFor()
  check(await approvalRows.getByText('Waiting for you').count() === 0, 'once answered, the chat is no longer marked')
  // Me turns the per-call decisions off: one answer for every call, and a reason still goes with a rejection.
  await tab(p, 'Me')
  const eachSwitch = p.locator('main').getByRole('switch', { name: 'Decide each tool call separately' })
  check(await eachSwitch.isChecked(), 'Me has "Decide each tool call separately", on by default')
  await eachSwitch.uncheck()
  await p.goBack()
  await waitingRow.click()
  await msg.fill('Try again, I approve both')
  await p.getByRole('button', { name: 'Send' }).click()
  await multi.waitFor({ timeout: 15000 })
  check(await multi.locator('.ask-call').count() === 0 && await submit.count() === 0 && (await multi.innerText()).includes('k8s_scale') &&
    await multi.getByRole('button', { name: 'Approve', exact: true }).count() === 1 && await multi.getByRole('button', { name: 'Reject', exact: true }).count() === 1,
  'with the switch off, two calls get one Approve and one Reject')
  await multi.getByRole('button', { name: 'Add a reason' }).click()
  await multi.getByRole('textbox', { name: 'Reason for rejecting' }).fill('  not today  ')
  await fits(p, 'approval card with a reason')
  await multi.getByRole('button', { name: 'Reject', exact: true }).click()
  await multi.waitFor({ state: 'detached', timeout: 15000 })
  await p.locator('.bubble-agent').getByText('Done: k8s_delete_pod was skipped, k8s_scale was skipped.').waitFor({ timeout: 15000 })
  await p.getByRole('status', { name: 'The agent is working' }).waitFor({ state: 'detached', timeout: 15000 })
  const allText = await eachRecord()
  check(/k8s_delete_pod rejected/.test(allText) && /k8s_scale rejected/.test(allText) && allText.split('Reason: not today').length === 3,
    `Reject with a reason rejects every call with it, trimmed (${allText.replace(/\s+/g, ' ')})`)
  await p.getByRole('link', { name: 'Back to k8s-agent' }).click()
  await tab(p, 'Me')
  await eachSwitch.check()
  await p.goBack()
  await waitingRow.click()
  await p.getByLabel('Message').waitFor()

  // ---------- update a chat to the agent's latest revision ----------
  const notice = p.getByRole('region', { name: 'Agent changed' })
  const updateBtn = notice.getByRole('button', { name: 'Update chat' })
  check(await notice.count() === 0, "a chat on its agent's latest revision offers no update")
  await fetch(FAKE + '/fake/agents/kagent/k8s-agent', { method: 'POST' }) // edited elsewhere: a new revision
  await msg.fill('Quick check on the pods')
  await p.getByRole('button', { name: 'Send' }).click()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  await notice.waitFor({ timeout: 5000 })
  check((await notice.innerText()).includes('k8s-agent has changed since this chat started.') && await updateBtn.isEnabled(),
    'after the agent is edited, the notice appears when a turn ends (no reload), with Update chat')
  await fits(p, 'update notice')
  const noticeAt = await notice.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), bar: Math.round(document.querySelector('.chat-top').getBoundingClientRect().bottom), scrolled: Math.round(window.scrollY) }
  })
  check(noticeAt.scrolled > 0 && Math.abs(noticeAt.top - noticeAt.bar) <= 1 && noticeAt.bottom < 300,
    `scrolled to the newest message, the notice stays just under the top bar (${JSON.stringify(noticeAt)})`)
  await shoot(p, 'phone-update-notice')
  await msg.fill('Once more, take your time')
  await p.getByRole('button', { name: 'Send' }).click()
  await slowCall()
  check(await updateBtn.isDisabled() && (await notice.innerText()).includes('Wait for the agent to finish.'), 'mid-turn, Update chat is disabled and says why')
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
  await updateBtn.click()
  await notice.getByText('Updating…').waitFor({ timeout: 2000 })
  await toast(p, 'Chat updated')
  await notice.waitFor({ state: 'detached', timeout: 5000 })
  await p.reload()
  await p.locator('.bubble-agent').last().waitFor()
  await p.waitForTimeout(500) // the session read
  check(await notice.count() === 0, 'Update chat shows Updating…, then "Chat updated", and the notice is gone (also after a reload)')
  await fetch(FAKE + '/fake/agents/kagent/k8s-agent', { method: 'POST' })
  await p.reload()
  await notice.waitFor({ timeout: 5000 })
  check(true, 'a chat opened after its agent changed shows the notice at once')
  await updateBtn.click()
  await notice.waitFor({ state: 'detached', timeout: 5000 })

  // A call that runs 20 s or more shows how long it has run, and still does after a reload (from kagent's stored time).
  await msg.fill('Make a long call')
  await p.getByRole('button', { name: 'Send' }).click()
  await slowCall()
  const timer = p.locator('.toolrun.live > summary .toolrun-time')
  check(await timer.count() === 0, 'a call under 20 s shows no timer')
  await timer.waitFor({ timeout: 25000 })
  const t1 = await timer.innerText()
  await p.waitForTimeout(1100)
  const t2 = await timer.innerText()
  check(/^\s*2\ds$/.test(t1) && t2 !== t1, `from 20 s the running call shows its time, counting (${t1.trim()} → ${t2.trim()})`)
  await shoot(p, 'phone-tool-timer')
  await p.reload()
  await timer.waitFor({ timeout: 5000 })
  const t3 = await timer.innerText()
  check(/^\s*2\ds$/.test(t3), `after a reload the timer counts from when the call started (${t3.trim()})`)
  await p.getByRole('button', { name: 'Stop' }).click()
  await p.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 5000 })

  // Swipes between the agent's chats (same order as its list, so the chat just used is first), with the
  // position in the header.
  const pos = p.locator('.chat-pos')
  const startUrl = p.url()
  await p.waitForFunction(() => /\b1 of \d+$/.test(document.querySelector('.chat-pos')?.textContent ?? ''), null, { timeout: 5000 })
  const startPos = await pos.innerText()
  await swipeChat(p, -230)
  await p.waitForURL((u) => u.toString() !== startUrl, { timeout: 5000 })
  await p.waitForFunction((t) => document.querySelector('.chat-pos')?.textContent !== t, startPos)
  check(/\/chats\/kagent\/k8s-agent\/[0-9a-f-]{36}$/.test(p.url()), `a swipe left opens the next chat of the agent (${startPos} → ${await pos.innerText()})`)
  await swipeChat(p, 230)
  await p.waitForURL(startUrl, { timeout: 5000 })
  check(true, 'a swipe right comes back to the previous one')

  await p.getByRole('link', { name: /^Back to/ }).click()
  await p.locator('.bottombar').waitFor()
  const firstChat = await p.getByRole('list', { name: 'Chats' }).locator('li.menu-row a').first().getAttribute('href')
  check(startUrl.endsWith(firstChat), `the chat just used is first in the agent's list (${firstChat})`)

  // Chat rows: ⋮ opens a menu with Delete (asks first); a tap elsewhere puts it away.
  const chatRows = p.getByRole('list', { name: 'Chats' }).locator('li.menu-row')
  const nChats = await chatRows.count()
  const firstDots = chatRows.first().getByRole('button', { name: /^Actions for/ })
  const firstDelete = chatRows.first().getByRole('button', { name: /^Delete chat/ })
  check(!(await firstDelete.isVisible()), 'Delete is not on screen until the ⋮ is tapped')
  await firstDots.click()
  await firstDelete.waitFor()
  {
    const [m, d] = [await chatRows.first().locator('.row-menu').boundingBox(), await firstDots.boundingBox()]
    check(m.y >= d.y + d.height - 2 && m.y <= d.y + d.height + 24 && Math.abs(m.x + m.width - d.x - d.width) <= 24 && m.x >= 0,
      "the menu hangs under its ⋮, inside the screen", () => JSON.stringify({ m, d }))
  }
  await fits(p, 'chat row menu')
  await shoot(p, 'phone-chat-row')
  await p.getByRole('button', { name: 'New chat' }).tap()
  await firstDelete.waitFor({ state: 'hidden' })
  await p.waitForTimeout(700)
  check(p.url().endsWith('/chats/kagent/k8s-agent'), 'a tap elsewhere puts the menu away, and does nothing else (no new chat)')
  // Delete the chat made above (first now: it was used last), not a seeded one the schedule steps open.
  await firstDots.click()
  await firstDelete.waitFor()
  p.once('dialog', (d) => d.accept())
  await firstDelete.click()
  await toast(p, 'Chat deleted')
  await p.waitForFunction((n) => document.querySelectorAll('[aria-label="Chats"] li.menu-row').length === n - 1, nChats)
  check(true, 'Delete (confirmed) removes the chat')

  // Schedules: the pause switch saves on change, Run now, the prompt saves on blur.
  await tab(p, 'Schedules')
  await p.getByRole('heading', { name: 'Schedules', exact: true }).waitFor()
  const rows = p.getByRole('list', { name: 'Schedules' })
  check(await rows.locator('li').first().evaluate((el) => !!el.querySelector('.add-row')), 'New schedule is the first row')
  const sw = rows.getByRole('switch', { name: `${MORNING}: active` })
  await sw.click()
  await toast(p, 'Paused')
  await rows.getByRole('switch', { name: `${MORNING}: paused` }).waitFor()
  check(true, 'the pause switch saves the moment it changes')
  await rows.getByRole('switch', { name: `${MORNING}: paused` }).click()
  await toast(p, 'Resumed')
  const morningRow = rows.locator('li.swipe-row', { hasText: MORNING })
  const runFromList = rows.getByRole('button', { name: `Run ${MORNING} now` })
  check(!(await runFromList.isVisible()), 'Run now waits behind the row until it is swiped')
  await swipeRowLeft(p, morningRow)
  await runFromList.waitFor()
  check(await morningRow.getByRole('button', { name: `Pause ${MORNING}` }).isVisible(), 'a schedule-row swipe reveals Run now and Pause')
  await p.waitForTimeout(250)
  await fits(p, 'schedules (row open)')
  await shoot(p, 'phone-schedule-row')
  await runFromList.click()
  await toast(p, 'Started')
  check(true, 'Run now starts a run from the list')
  await morningRow.getByRole('button', { name: `Pause ${MORNING}` }).waitFor({ state: 'hidden' })
  check(await morningRow.locator('.swipe-front').evaluate((el) => getComputedStyle(el).transform === 'none'), 'the row slides shut after its action')
  check(await p.getByText('Team B nightly check').count() === 0, 'Schedules lists only schedules of kagent-namespace agents')
  await fits(p, 'schedules')
  await shoot(p, 'phone-schedules', { fullPage: true })

  await rows.getByText(MORNING).click()
  await p.getByRole('heading', { name: MORNING }).waitFor()
  const prompt = p.getByLabel('Prompt')
  await prompt.fill('Summarize cluster health, failing pods first.')
  await p.getByLabel(/^When/).click() // blur saves
  await toast(p, 'Prompt saved')
  await p.reload()
  await p.getByLabel('Prompt').waitFor()
  check(await p.getByLabel('Prompt').inputValue() === 'Summarize cluster health, failing pods first.', 'an edited prompt saves on blur and survives a reload')
  await p.getByRole('list', { name: 'Recent runs' }).locator('li').first().waitFor()
  check(await p.getByRole('list', { name: 'Recent runs' }).locator('li').count() >= 2, 'recent runs include the one just started')
  await fits(p, 'schedule')
  await shoot(p, 'phone-schedule', { fullPage: true })

  // A run's chat swipes through the schedule's runs (newest first) and keeps ?schedule= while it does.
  await p.getByRole('list', { name: 'Recent runs' }).getByRole('link').first().click()
  await p.locator('.chat-pos').waitFor()
  const runUrl = p.url()
  check(runUrl.includes('?schedule=') && /\b1 of 2$/.test(await p.locator('.chat-pos').innerText()), `a run opens as run 1 of 2 of its schedule (${await p.locator('.chat-pos').innerText()})`)
  await swipeChat(p, -230)
  await p.waitForURL((u) => u.toString() !== runUrl, { timeout: 5000 })
  check(p.url().includes('?schedule=') && /\b2 of 2$/.test(await p.locator('.chat-pos').innerText()), 'a swipe moves to the next run and keeps ?schedule=')
  await p.getByRole('link', { name: 'Back to the schedule' }).click()
  await p.getByRole('heading', { name: MORNING }).waitFor()
  await swipePageAndBack(p, 'a schedule')

  await p.getByRole('link', { name: /^Back to/ }).click()
  await p.getByRole('link', { name: 'New schedule' }).click()
  await p.getByRole('heading', { name: 'New schedule' }).waitFor()
  await p.getByLabel('Agent').selectOption('kagent/k8s-agent')
  check(await p.getByLabel('Agent').locator('option[value^="team-b/"]').count() === 0, 'a new schedule offers only kagent-namespace agents')
  await p.getByLabel('Name').fill('Smoke sweep')
  await p.getByLabel('Prompt').fill('Say hello.')
  await p.getByLabel(/^When/).fill('0 9 1 1,4,7,10 *')
  check(await p.getByText('When · Quarterly on the 1st at 09:00', { exact: true }).isVisible(), 'a typed cron expression is said in words')
  await p.getByLabel(/^When/).fill('0 9 1 * 1')
  check(await p.getByText('When · 0 9 1 * 1', { exact: true }).isVisible(), 'one with no exact words is shown as typed')
  await p.getByRole('button', { name: 'Weekdays 9:00' }).click()
  await fits(p, 'new schedule')
  await shoot(p, 'phone-schedule-new', { fullPage: true })
  await p.getByRole('button', { name: 'Create schedule' }).click()
  await toast(p, 'Schedule created')
  await p.getByRole('heading', { name: 'Smoke sweep' }).waitFor()
  check(await p.getByLabel(/^When/).inputValue() === '0 9 * * 1-5', 'a new schedule is created from a preset and opens')

  // The When field holds typed text and has the focus; a tap on a preset saves the preset, once. Had the tap
  // taken the focus first, the typed text would be saved as well, with the etag the preset's save needs.
  {
    const when = p.getByLabel(/^When/)
    await when.tap()
    await when.fill('15 7 * * *')
    const saves = []
    const onSave = (r) => { if (r.url().includes('ScheduledRunService/UpdateScheduledRun')) saves.push(r.url()) }
    p.on('request', onSave)
    await p.getByRole('button', { name: 'Every morning' }).tap()
    await toast(p, 'Schedule saved')
    await p.waitForTimeout(500) // a second save, if the blur made one, has gone out by now
    p.off('request', onSave)
    const value = await when.inputValue()
    check(saves.length === 1 && value === '0 8 * * *', `a tap on a preset while the When field is focused saves once (${saves.length} saves, field "${value}")`)
    check(await when.evaluate((el) => el === document.activeElement), 'and the field keeps the focus')

    // Long words wrap, in the label and in the list's row, and neither widens the page. The response is awaited,
    // not the toast: the one above says the same.
    await when.fill('*/15 9-17 * * 1-5')
    const saved = p.waitForResponse((r) => r.url().includes('ScheduledRunService/UpdateScheduledRun'))
    await when.press('Enter')
    await saved
    const words = 'Weekdays, every 15 minutes from 09:00 to 17:45'
    check(await p.getByText(`When · ${words}`, { exact: true }).isVisible(), 'the schedule says its custom timing in words')
    await fits(p, 'schedule with long timing words')
    await shoot(p, 'phone-schedule-words', { fullPage: true })
    await p.getByRole('link', { name: /^Back to/ }).click()
    const row = p.getByRole('list', { name: 'Schedules' }).locator('li').filter({ hasText: 'Smoke sweep' })
    const desc = row.getByText(`${words} · `)
    await desc.waitFor()
    // On one line with an ellipsis, the row would be a single line high and lose the time zone.
    const fitsIn = (loc) => loc.evaluate((el) => el.scrollWidth <= el.clientWidth)
    check(await fitsIn(desc), `and so does its row in the list, uncut (${await desc.innerText()})`)
    await fits(p, 'schedules with long timing words')
    await shoot(p, 'phone-schedules-words', { fullPage: true })

    // No words for this one, and no space in it to break at: it must not run under the row's switch.
    const long = `${Array.from({ length: 25 }, (_, i) => i * 2 + 1).join()} 9 * * *`
    await row.getByRole('link', { name: 'Open Smoke sweep' }).click()
    await when.fill(long)
    const savedLong = p.waitForResponse((r) => r.url().includes('ScheduledRunService/UpdateScheduledRun'))
    await when.press('Enter')
    await savedLong
    const label = p.getByText(`When · ${long}`, { exact: true })
    check(await fitsIn(label), 'a long expression wraps in the label')
    await fits(p, 'schedule with a long expression')
    await p.getByRole('link', { name: /^Back to/ }).click()
    const longDesc = row.getByText(`${long} · `)
    await longDesc.waitFor()
    check(await fitsIn(longDesc), 'and in its row in the list')
    await shoot(p, 'phone-schedules-long', { fullPage: true })
  }

  // Tools: mint an MCP server with a secret header, bind it to a template, pick tools, require approval.
  await tab(p, 'Tools')
  await p.getByText('grafana-mcp').first().waitFor()
  check(true, 'tools lists the MCP servers')
  check(await p.getByText('team-b-agent').count() === 0, 'Tools lists only kagent-namespace agents')
  await fits(p, 'tools')
  check(await p.locator('.bottombar button[aria-current="page"]').count() === 1, 'the More tab shows as current on a sheet section (Tools)')
  await shoot(p, 'phone-tools', { fullPage: true })
  await p.getByRole('list', { name: 'MCP servers' }).getByText('Add MCP server').click()
  await p.getByRole('heading', { name: 'New MCP server' }).waitFor()
  await p.getByLabel('Name', { exact: true }).fill('smoke-mcp')
  await p.getByLabel('Description').fill('Smoke-test tools.')
  await p.getByLabel('URL').fill('https://smoke.example.com/mcp')
  await p.getByRole('button', { name: 'Add header' }).click()
  await p.getByLabel('Header name').fill('Authorization')
  await p.getByLabel('Authorization value').fill('Bearer very-secret')
  await p.getByText('Secret (kept in a Kubernetes Secret)').click()
  await fits(p, 'new MCP server')
  await shoot(p, 'phone-server-new', { fullPage: true })
  await p.getByRole('button', { name: 'Add MCP server' }).click()
  await toast(p, 'MCP server added')
  await p.getByRole('heading', { name: 'smoke-mcp' }).waitFor()
  check(true, 'a new MCP server with a secret header is created and opens')
  await fits(p, 'MCP server')
  await p.screenshot({ path: `${SHOTS}/phone-server.png`, fullPage: true })
  await swipePageAndBack(p, 'an MCP server')

  await p.getByRole('link', { name: /^Back to/ }).click()
  await p.getByRole('list', { name: 'Agent templates' }).getByText('shared-brain', { exact: true }).click()
  await p.getByRole('heading', { name: 'shared-brain' }).waitFor()
  await swipePageAndBack(p, 'an agent template')
  await p.getByRole('switch', { name: 'smoke-mcp: not attached' }).click()
  await toast(p, 'smoke-mcp attached')
  await p.getByRole('group', { name: 'grafana-mcp tools' }).getByRole('button', { name: 'grafana_list_dashboards' }).click()
  await toast(p, '1 tool selected')
  const grafana = p.locator('.te-bind').filter({ has: p.getByRole('group', { name: 'grafana-mcp tools' }) })
  await grafana.getByText('Require approval').click()
  await toast(p, 'Approval required')
  await p.reload()
  await p.getByRole('switch', { name: 'smoke-mcp: attached' }).waitFor()
  check(await p.getByRole('group', { name: 'grafana-mcp tools' }).getByRole('button', { name: 'grafana_list_dashboards' }).getAttribute('aria-pressed') === 'true'
    && await grafana.getByRole('switch').last().isChecked(), 'attaching a server, picking tools and requiring approval save on change and survive a reload')
  await fits(p, 'template bindings')
  await shoot(p, 'phone-template', { fullPage: true })

  // Egress: a new policy with a credential rule, attached to an agent, then edited.
  await tab(p, 'Egress')
  await p.getByText('github-api').first().waitFor()
  check(true, 'egress lists the policies')
  await fits(p, 'egress')
  await shoot(p, 'phone-egress', { fullPage: true })
  await p.getByText('New egress policy').click()
  await p.getByRole('heading', { name: 'New egress policy' }).waitFor()
  await p.getByLabel('Name', { exact: true }).fill('smoke-egress')
  await p.getByLabel('Origin').fill('https://api.smoke.example.com')
  await p.getByRole('button', { name: 'Add credential rule' }).click()
  const hdr = p.getByLabel('Header'), pfx = p.getByLabel('Prefix')
  check(await hdr.inputValue() === '' && await pfx.inputValue() === ''
    && await hdr.getAttribute('placeholder') === 'Authorization' && await pfx.getAttribute('placeholder') === 'Bearer',
  'a new rule starts with Header and Prefix empty, Authorization and Bearer only as placeholders')
  await hdr.focus()
  const focusedHint = await hdr.evaluate((el) => getComputedStyle(el, '::placeholder').color)
  check(focusedHint === 'rgba(0, 0, 0, 0)', 'a focused Header hides its placeholder', () => `placeholder color ${focusedHint}`)
  await hdr.fill('Authorization')
  // A new rule may start on "Enter value" when the server can write Secrets; this one names an existing one.
  await p.getByRole('group', { name: 'Credential' }).getByRole('button', { name: 'Existing Secret' }).click()
  await p.getByLabel('Secret', { exact: true }).fill('smoke-token')
  await p.getByLabel('Key', { exact: true }).fill('token')
  await fits(p, 'new egress policy')
  await shoot(p, 'phone-policy-new', { fullPage: true })
  await p.getByRole('button', { name: 'Create policy' }).click()
  await toast(p, 'Egress policy created')
  await p.getByRole('heading', { name: 'smoke-egress' }).waitFor()
  await p.getByRole('switch', { name: 'k8s-agent: does not use smoke-egress' }).click()
  await toast(p, 'k8s-agent uses smoke-egress')
  await p.getByLabel('Prefix').fill('token ')
  await p.getByRole('button', { name: 'Save policy' }).click()
  await toast(p, 'Egress policy saved')
  await p.reload()
  await p.getByRole('switch', { name: 'k8s-agent: uses smoke-egress' }).waitFor()
  check(await p.getByLabel('Prefix').inputValue() === 'token ', 'a new policy is created, attached to an agent and edited, and it all survives a reload')
  await fits(p, 'egress policy')
  await shoot(p, 'phone-policy', { fullPage: true })

  // Credential provider rules: both seeded forms show, a new one is refused while its name is reserved, then it
  // saves, survives a reload, and switching it to a Secret drops the provider.
  await tab(p, 'Egress')
  await p.getByRole('link', { name: /github-app/ }).click()
  await p.getByRole('heading', { name: 'github-app' }).waitFor()
  {
    const seen = await p.locator('.te-rule').evaluateAll((els) => els.map((el) => [
      el.querySelector('.chip[aria-pressed="true"]')?.textContent, ...[...el.querySelectorAll('input')].map((i) => i.value)].join('|')))
    check(JSON.stringify(seen) === JSON.stringify(['Credential provider|Authorization|token |github-app.example.com|my-org/token', 'Credential provider|Authorization||vault.example.com|legacy']),
      'a policy with credential providers shows them, in the rules and the deprecated form', () => JSON.stringify(seen))
  }
  await fits(p, 'credential provider')
  await shoot(p, 'phone-policy-provider', { fullPage: true })
  const providerSpec = async () => JSON.stringify((await (await fetch(FAKE + '/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/smoke-provider')).json()).spec)
  await tab(p, 'Egress')
  await p.getByText('New egress policy').click()
  await p.getByRole('heading', { name: 'New egress policy' }).waitFor()
  await p.getByLabel('Name', { exact: true }).fill('smoke-provider')
  await p.getByLabel('Origin').fill('https://git.smoke.example.com')
  await p.getByRole('button', { name: 'Add credential rule' }).click()
  await p.getByLabel('Header').fill('Authorization')
  await p.getByRole('button', { name: 'Credential provider' }).click()
  await p.getByLabel('Provider name').fill('k8s.io')
  await p.getByLabel('Path', { exact: true }).fill('my-org/token')
  await p.getByText('kagent/my-org/token', { exact: true }).waitFor()
  await p.getByRole('button', { name: 'Create policy' }).click()
  await p.getByText('This provider name is reserved.').waitFor()
  await p.getByLabel('Provider name').fill('github-app.example.com')
  await fits(p, 'new credential provider')
  await p.getByRole('button', { name: 'Create policy' }).click()
  await p.getByRole('heading', { name: 'smoke-provider' }).waitFor()
  let prov = await providerSpec()
  check(prov === JSON.stringify({ destinations: [{ origin: 'https://git.smoke.example.com', rules: [{ header: 'Authorization', credentialProvider: { name: 'github-app.example.com', path: 'my-org/token' } }] }] }),
    'a rule with a credential provider is created', () => prov)
  await p.reload()
  await p.getByLabel('Provider name').waitFor()
  check(await p.getByLabel('Provider name').inputValue() === 'github-app.example.com' && await p.getByLabel('Path', { exact: true }).inputValue() === 'my-org/token'
    && await p.getByRole('button', { name: 'Credential provider' }).getAttribute('aria-pressed') === 'true', 'the credential provider survives a reload')
  await p.getByRole('button', { name: 'Existing Secret' }).click()
  await p.getByLabel('Secret', { exact: true }).fill('git-token')
  await p.getByLabel('Key', { exact: true }).fill('token')
  await p.getByRole('button', { name: 'Save policy' }).click()
  await p.getByRole('button', { name: 'Undo changes' }).waitFor({ state: 'hidden' })
  prov = await providerSpec()
  check(prov.includes('"secretKeyRef":{"name":"git-token","key":"token"}') && !prov.includes('credentialProvider'), 'switching the rule to a Secret drops the provider', () => prov)

  // With a list of provider names from the server, the name is a dropdown; a saved name off the list stays.
  await p.route('**/api/v1/credential-providers', (route) => route.fulfill({ json: { names: ['vault.example.com', 'corp.example.com'] } }))
  await p.reload()
  await p.getByRole('button', { name: 'Credential provider' }).click()
  const pick = p.getByRole('combobox', { name: 'Provider name' })
  await pick.waitFor()
  const options = (sel) => sel.locator('option').allTextContents()
  const offered = JSON.stringify(await options(pick))
  check(offered === JSON.stringify(['Choose a provider…', 'vault.example.com', 'corp.example.com']) && await pick.inputValue() === '',
    'with a provider list, the provider name is a dropdown with nothing chosen', () => offered)
  await p.getByLabel('Path', { exact: true }).fill('team/token')
  await p.getByRole('button', { name: 'Save policy' }).click()
  await p.getByText('Enter the provider name.').waitFor()
  await pick.selectOption('corp.example.com')
  await fits(p, 'credential provider dropdown')
  await shoot(p, 'phone-policy-provider-list', { fullPage: true })
  await p.getByRole('button', { name: 'Save policy' }).click()
  await p.getByRole('button', { name: 'Undo changes' }).waitFor({ state: 'hidden' })
  prov = await providerSpec()
  check(prov.includes('"credentialProvider":{"name":"corp.example.com","path":"team/token"}') && !prov.includes('secretKeyRef'), 'a provider picked from the list is saved', () => prov)
  await p.reload()
  await pick.waitFor()
  check(await pick.inputValue() === 'corp.example.com', 'the picked provider survives a reload')
  await tab(p, 'Egress')
  await p.getByRole('link', { name: /github-app/ }).click()
  await p.getByRole('heading', { name: 'github-app' }).waitFor()
  await pick.first().waitFor()
  const off = [await pick.first().inputValue(), await options(pick.first()), await pick.nth(1).inputValue(), await options(pick.nth(1))]
  check(off[0] === 'github-app.example.com' && off[1].includes('github-app.example.com (not listed)') && off[2] === 'vault.example.com' && off[3].length === 3,
    'a saved provider off the list is still shown and chosen', () => JSON.stringify(off))
  await p.getByLabel('Path', { exact: true }).nth(1).fill('changed')
  await p.getByRole('button', { name: 'Save policy' }).click()
  await p.getByRole('button', { name: 'Undo changes' }).waitFor({ state: 'hidden' })
  const kept = JSON.stringify((await (await fetch(FAKE + '/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/github-app')).json()).spec)
  check(kept.includes('{"name":"github-app.example.com","path":"my-org/token"}') && kept.includes('{"name":"vault.example.com","path":"changed"}'),
    'saving another change keeps the provider off the list', () => kept)
  await p.unroute('**/api/v1/credential-providers')
  await p.reload()
  await p.getByRole('textbox', { name: 'Provider name' }).first().waitFor()
  check(await pick.count() === 0, 'without a list, the provider name is a text box again')

  // TLS passthrough: shown, not edited, and kept by a save, also when the last destination goes.
  {
    const TLS = '"tlsPassthrough":[{"hostnames":["cache.example.com","*.pinned.example.com"],"ports":{"numbers":[443,8443]}}]'
    const tlsSpec = async () => JSON.stringify((await (await fetch(FAKE + '/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/pinned-tls')).json()).spec)
    await tab(p, 'Egress')
    const row = p.getByRole('link', { name: /pinned-tls/ })
    const rowText = await row.innerText()
    check(rowText.includes('4 TLS passthrough') && !rowText.includes('destination') && rowText.includes('cache.example.com:443'), 'the list names what a passthrough-only policy grants', () => rowText)
    await row.click()
    await p.getByRole('heading', { name: 'pinned-tls' }).waitFor()
    const card = p.getByRole('group', { name: 'TLS passthrough' })
    const cardText = await card.innerText()
    check(cardText.includes('*.pinned.example.com') && cardText.includes('443, 8443') && await card.locator('input, button').count() === 0, 'a policy shows its TLS passthrough, read-only', () => cardText)
    await fits(p, 'tls passthrough')
    await shoot(p, 'phone-policy-passthrough', { fullPage: true })
    await p.getByRole('button', { name: 'Add destination' }).click()
    await p.getByLabel('Origin').fill('https://added.example.com')
    await p.getByRole('button', { name: 'Save policy' }).click()
    await p.getByRole('button', { name: 'Undo changes' }).waitFor({ state: 'hidden' })
    let spec = await tlsSpec()
    check(spec.includes('https://added.example.com') && spec.includes(TLS), 'adding a destination keeps the TLS passthrough', () => spec)
    await p.getByRole('button', { name: 'Remove destination https://added.example.com' }).click()
    await p.getByRole('button', { name: 'Save policy' }).click()
    await p.getByRole('button', { name: 'Undo changes' }).waitFor({ state: 'hidden' })
    spec = await tlsSpec()
    check(spec === `{${TLS}}`, 'the last destination can be removed and the TLS passthrough stays', () => spec)
  }

  // Typed-in credential: the value goes to <policy>-userui-manual (owned by the policy), the rule points at it,
  // and the value never reaches the controller.
  const VALUE1 = 'typed-S3cret-one', VALUE2 = 'typed-S3cret-two', VALUE3 = 'typed-S3cret-three'
  const leaks = []
  const sniff = (req) => {
    const u = req.url()
    if (!u.includes('/api/') || u.includes('/api/v1/egress-secrets/')) return
    const body = req.postDataBuffer()?.toString('latin1') ?? ''
    if ([VALUE1, VALUE2, VALUE3].some((v) => body.includes(v))) leaks.push(u)
  }
  p.on('request', sniff)
  const typedSecret = async () => (await (await fetch(FAKE + '/fake/secrets')).json()).find((s) => s.metadata.name === 'smoke-typed-userui-manual')
  const TKEY = 'api.typed.example.com.authorization'
  const typedPolicy = async () => JSON.stringify((await (await fetch(FAKE + '/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/smoke-typed')).json()).spec)
  // A toast stays up 3.5 s, so one from the save before would satisfy toast() at once, and Save is disabled
  // while a save is pending. "Undo changes" shows for as long as the form differs from the saved copy, so it
  // going away means this save is done and the saved policy is back in the form.
  const savePolicy = async () => {
    await p.getByRole('button', { name: 'Undo changes' }).waitFor()
    await p.getByRole('button', { name: 'Save policy' }).click()
    await p.getByRole('button', { name: 'Undo changes' }).waitFor({ state: 'hidden' })
  }
  await tab(p, 'Egress')
  await p.getByText('New egress policy').click()
  await p.getByRole('heading', { name: 'New egress policy' }).waitFor()
  await p.getByLabel('Name', { exact: true }).fill('smoke-typed')
  await p.getByLabel('Origin').fill('https://api.typed.example.com')
  await p.getByRole('button', { name: 'Add credential rule' }).click()
  check(await p.getByRole('button', { name: 'Enter value' }).getAttribute('aria-pressed') === 'true', 'a new credential rule defaults to a typed-in value')
  await p.getByLabel('Header').fill('Authorization')
  await p.getByLabel('Value', { exact: true }).fill(VALUE1)
  await p.getByRole('button', { name: 'Create policy' }).click()
  await toast(p, 'Egress policy created')
  await p.getByRole('heading', { name: 'smoke-typed' }).waitFor()
  let sec = await typedSecret()
  check(sec?.data?.[TKEY] === VALUE1 && sec.metadata.ownerReferences?.[0]?.kind === 'EgressPolicy'
    && sec.metadata.ownerReferences[0].name === 'smoke-typed' && sec.metadata.labels?.['app.kubernetes.io/managed-by'] === 'kagent-pwa',
  'the typed value lands in smoke-typed-userui-manual, owned by the policy and labelled')
  const pol = JSON.stringify(await (await fetch(FAKE + '/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/smoke-typed')).json())
  check(pol.includes('smoke-typed-userui-manual') && pol.includes(TKEY) && !pol.includes(VALUE1), 'the policy references the Secret and key, never the value')
  await p.reload()
  await p.getByText('Value · stored').waitFor()
  check(true, 'after a reload the rule shows the value as stored (never the value itself)')
  check(await p.getByLabel('Value · stored').inputValue() === '', 'the stored value is not sent back to the browser')
  await fits(p, 'typed-in credential')
  await shoot(p, 'phone-policy-typed', { fullPage: true })
  await swipePageAndBack(p, 'a policy')
  await p.getByLabel('Value · stored').fill(VALUE2)
  {
    const url = p.url()
    await p.waitForTimeout(400)
    const b = await p.locator('.pager .hero .title').first().boundingBox()
    for (const [x, dx] of [[330, -230], [80, 230]]) await touchDrag(p, { x, y: b.y + b.height / 2 }, { x: x + dx, y: b.y + b.height / 2 + 6 })
    await p.waitForTimeout(500)
    check(p.url() === url, 'a policy with unsaved changes does not swipe away')
  }
  await savePolicy()
  sec = await typedSecret()
  check(sec?.data?.[TKEY] === VALUE2 && Object.keys(sec.data).length === 1, 'typing a new value replaces it')
  // Several rules on one destination: each has its own key; removing a rule removes its key.
  const KEY3 = 'api.typed.example.com.x-api-key'
  await p.getByRole('button', { name: 'Add credential rule' }).click()
  const second = p.locator('.te-rule').first() // a new rule goes on top
  await second.getByLabel('Header').fill('X-API-Key')
  await second.getByLabel('Value', { exact: true }).fill(VALUE3)
  await savePolicy()
  sec = await typedSecret()
  let pol2 = await typedPolicy()
  check(sec?.data?.[TKEY] === VALUE2 && sec.data[KEY3] === VALUE3 && Object.keys(sec.data).length === 2 && pol2.includes(KEY3) && pol2.includes(TKEY),
    'a second rule on the destination gets its own key, and the first keeps its value', () => `secret: ${Object.keys(sec?.data ?? {})}; policy: ${pol2}`)
  await p.reload()
  await p.getByRole('group', { name: 'Rule Authorization' }).getByRole('button', { name: 'Remove rule' }).click()
  await savePolicy()
  sec = await typedSecret()
  pol2 = await typedPolicy()
  check(sec?.data?.[KEY3] === VALUE3 && Object.keys(sec.data).length === 1 && pol2.includes(KEY3) && !pol2.includes(TKEY), 'removing a rule removes its key from the Secret and the policy', () => `secret: ${Object.keys(sec?.data ?? {})}; policy: ${pol2}`)
  p.off('request', sniff)
  check(leaks.length === 0, `the typed value never goes to the controller${leaks.length ? ': ' + leaks.join(', ') : ''}`)

  // ---------- another namespace's policy with the same name ----------
  // The fake seeds team-b/smoke-typed with a typed-in rule. The server keeps typed-in values for kagent only and
  // its endpoint is addressed by policy name, so this page must neither read nor write kagent's Secret: removing
  // the rule here and saving once emptied it.
  {
    const kept = JSON.stringify((await typedSecret())?.data)
    const theirs = async () => JSON.stringify((await (await fetch(FAKE + '/apis/api.kagent.dev/v1alpha3/namespaces/team-b/egresspolicies/smoke-typed')).json()).spec)
    const asks = []
    const sniffSecret = (req) => { if (req.url().includes('/api/v1/egress-secrets/')) asks.push(`${req.method()} ${req.url().replace(BASE, '')}`) }
    p.on('request', sniffSecret)
    await p.goto(BASE + '/ui/egress/team-b/smoke-typed')
    await p.getByRole('heading', { name: 'smoke-typed' }).waitFor()
    await p.locator('.hero .lede').getByText('team-b ·').waitFor()
    await p.getByText('Typed-in values are kept only for policies in kagent.').waitFor()
    check(true, "another namespace's policy says its typed-in rule can't be saved here")
    check(await p.getByText('when you save. The policy owns it').count() === 0, 'and does not say the value is saved to a Secret')
    await fits(p, 'policy of another namespace')
    await shoot(p, 'phone-policy-other-namespace', { fullPage: true })
    await p.getByRole('group', { name: 'Rule Authorization' }).getByRole('button', { name: 'Remove rule' }).click()
    await savePolicy()
    const after = await theirs()
    check(!after.includes('smoke-typed-userui-manual'), 'its own change is saved', () => after)
    const now = JSON.stringify((await typedSecret())?.data)
    check(now === kept && kept.includes(VALUE3), "saving it leaves kagent's Secret of the same policy name as it was", () => `before ${kept}, after ${now}`)
    await p.getByRole('button', { name: 'Add credential rule' }).click()
    await p.getByRole('button', { name: 'Existing Secret' }).waitFor()
    check(await p.getByRole('button', { name: 'Enter value' }).count() === 0, 'and offers no typed-in value for a new rule')
    p.off('request', sniffSecret)
    check(asks.length === 0, `it never asks the server about a typed-in Secret${asks.length ? ': ' + asks.join(', ') : ''}`)
  }

  // ---------- a policy name with a dot, and the prefix hint ----------
  // kagent takes a DNS subdomain for the name; the typed-in Secret (smoke.dotted-userui-manual) must too. The
  // prefix is joined to the value as typed: the hint shows until it ends in a space, which the box can't show.
  {
    await tab(p, 'Egress')
    await p.getByText('New egress policy').click()
    await p.getByRole('heading', { name: 'New egress policy' }).waitFor()
    await p.getByLabel('Name', { exact: true }).fill('smoke.dotted')
    await p.getByLabel('Origin').fill('https://api.dotted.example.com')
    await p.getByRole('button', { name: 'Add credential rule' }).click()
    await p.getByLabel('Header').fill('Authorization')
    const hint = p.getByText('The prefix is joined to the value as typed.')
    check(await hint.count() === 0, 'a rule without a prefix shows no prefix hint')
    await p.getByLabel('Prefix').fill('Bearer')
    await hint.waitFor()
    check(true, 'a prefix without a space at its end says it is joined as typed')
    await fits(p, 'prefix hint')
    await shoot(p, 'phone-policy-prefix-hint', { fullPage: true })
    await p.getByLabel('Prefix').fill('Bearer ')
    await hint.waitFor({ state: 'hidden' })
    check(true, 'the hint goes once the prefix ends in a space')
    await p.getByLabel('Value', { exact: true }).fill('typed-dotted')
    await p.getByRole('button', { name: 'Create policy' }).click()
    await p.getByRole('heading', { name: 'smoke.dotted' }).waitFor()
    await p.getByText('Value · stored').waitFor()
    const dotted = (await (await fetch(FAKE + '/fake/secrets')).json()).find((s) => s.metadata.name === 'smoke.dotted-userui-manual')
    check(dotted?.data?.['api.dotted.example.com.authorization'] === 'typed-dotted' && dotted.metadata.ownerReferences?.[0]?.name === 'smoke.dotted',
      'a policy named with a dot keeps its typed-in value', () => JSON.stringify(dotted ?? null))
    const dspec = (await (await fetch(FAKE + '/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/smoke.dotted')).json()).spec
    check(dspec?.destinations?.[0]?.rules?.[0]?.prefix === 'Bearer ', 'the prefix is saved with its space', () => JSON.stringify(dspec))
    // Gone again, so the policy lists the later checks count are as they were.
    p.once('dialog', (d) => d.accept())
    await p.getByRole('button', { name: 'Delete policy' }).click()
    await toast(p, 'Egress policy deleted')
    await p.getByRole('heading', { name: 'Egress', exact: true }).waitFor()
  }

  // ---------- + New: an agent template, an agent from it with a new egress policy, then an agent of its own ----------
  const kubeGet = async (path) => (await fetch(FAKE + path)).json()
  const policySpec = async (n) => JSON.stringify((await kubeGet(`/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/${n}`)).spec ?? null)
  // What the browser sends, to check the objects themselves.
  const created = []
  p.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/v1/agents')) created.push(r.postDataJSON())
  })
  await tab(p, 'Chats')
  await p.getByRole('heading', { name: 'Chats', exact: true }).waitFor() // the policy page has an Agents list too
  const agentList = p.getByRole('list', { name: 'Agents' })
  await agentList.getByText('k8s-agent', { exact: true }).waitFor()
  check((await agentList.locator('li').last().innerText()).trim() === 'New', '+ New is the last row under Agents', () => 'see phone-chats.png')
  const askNew = p.getByRole('dialog', { name: 'What would you like to make?' })
  await agentList.getByRole('button', { name: 'New' }).click()
  await askNew.waitFor()
  await fits(p, 'new: agent or template')
  await shoot(p, 'phone-new')
  await p.keyboard.press('Escape')
  await askNew.waitFor({ state: 'hidden' })
  await agentList.getByRole('button', { name: 'New' }).click()
  await askNew.getByRole('button', { name: /^Agent template/ }).click()
  await p.getByRole('heading', { name: 'New agent template' }).waitFor()
  await p.getByLabel('Model').locator('option[value="default-model-config"]').waitFor({ state: 'attached' })
  check(await p.getByLabel('Model').inputValue() === 'default-model-config' && await p.getByLabel('Model').locator('option').count() === 2,
    "a template starts on kagent's default model, and offers only this namespace's")
  await p.getByRole('button', { name: 'Create agent template' }).click()
  await p.getByText('Enter a name.').waitFor()
  check(true, 'a template without a name is not sent, and says why')
  await p.getByLabel('Name', { exact: true }).fill('smoke-template')
  await p.getByLabel('Description').fill('Made by the smoke test.')
  await p.getByLabel('System prompt').fill('You test things.')
  await p.getByRole('switch', { name: 'grafana-mcp: not attached' }).click()
  await p.getByRole('group', { name: 'grafana-mcp tools' }).getByRole('button', { name: 'grafana_query' }).click()
  check(await p.locator('form a').count() === 0 && await p.getByLabel('System prompt').inputValue() === 'You test things.',
    'attaching a server in the form saves nothing yet, and nothing in it links away')
  await p.getByRole('button', { name: 'Add skill' }).click()
  const skill = p.getByRole('group', { name: /^Skill / })
  await skill.getByLabel('Skill name').fill('release-notes')
  await skill.getByLabel('Repository').fill('https://github.com/example/skills')
  await skill.getByLabel('Commit (full ID)').fill('main')
  await p.getByRole('button', { name: 'Create agent template' }).click()
  await skill.getByText('Enter the full commit ID').waitFor()
  check(true, 'a skill at a branch is refused: kagent wants a full commit ID')
  await skill.getByLabel('Commit (full ID)').fill('0123456789abcdef0123456789abcdef01234567')
  await skill.getByLabel(/^Folder of the skill/).fill('skills/release-notes')
  await p.getByRole('button', { name: 'Add plugin' }).click()
  const plugin = p.getByRole('group', { name: 'Plugin', exact: true })
  await plugin.getByRole('button', { name: 'OCI image' }).click()
  await plugin.getByLabel('Image and digest').fill(`registry.example.com/plugins/office@sha256:${'ab'.repeat(32)}`)
  await p.getByRole('button', { name: 'Create agent template' }).click()
  await plugin.getByText('Name at least one of its skills').waitFor()
  await plugin.getByLabel('Skills to turn on').fill('pdf, release-notes')
  await plugin.getByText('release-notes is listed twice.').waitFor()
  check(true, "a plugin's skill may not share a skill's name")
  await plugin.getByLabel('Skills to turn on').fill('pdf, spreadsheets')
  await fits(p, 'new agent template')
  await shoot(p, 'phone-template-new', { fullPage: true })
  await p.getByRole('button', { name: 'Create agent template' }).click()
  const askAgent = p.getByRole('dialog', { name: 'smoke-template is ready' })
  await askAgent.waitFor()
  await shoot(p, 'phone-template-created')
  await askAgent.getByRole('button', { name: /^Create an agent/ }).click()
  await p.getByRole('heading', { name: 'New agent', exact: true }).waitFor()
  await p.waitForFunction(() => document.querySelector('#agent-template')?.value === 'smoke-template', null, { timeout: 5000 })
  check(await p.getByLabel('Harness').inputValue() === 'k8s-agent', 'after a template, Create an agent opens the form with it chosen, and the only harness')
  check(await p.getByLabel('System prompt').count() === 0, 'an agent from a template does not ask for a prompt')
  // The agent is named like an existing policy, and the new policy is left without a name: the server picks one.
  await p.getByLabel('Name', { exact: true }).fill('github-api')
  await p.getByRole('button', { name: 'internal-tools' }).click()
  await p.getByRole('button', { name: '+ New policy' }).click()
  const newPol = p.getByRole('group', { name: 'New egress policy' })
  await newPol.getByLabel('Origin').fill('https://api.smoke.example.com')
  await newPol.getByRole('button', { name: 'Add credential rule' }).click()
  await newPol.getByLabel('Header').fill('Authorization')
  await p.getByRole('button', { name: 'Create agent' }).click()
  await newPol.getByText('Enter the value.').waitFor()
  await newPol.getByLabel('Value', { exact: true }).fill('typed-with-agent')
  await fits(p, 'new agent')
  await shoot(p, 'phone-agent-new', { fullPage: true })
  await p.getByRole('button', { name: 'Create agent' }).click()
  await toast(p, 'Agent created, with egress policy github-api-1')
  await p.getByRole('heading', { name: 'github-api', exact: true }).waitFor()
  check(p.url().endsWith('/ui/chats/kagent/github-api'), 'a new agent opens its chats')
  await p.getByText('This agent is not ready yet.').waitFor()
  await p.getByText('This agent is not ready yet.').waitFor({ state: 'detached', timeout: 10000 })
  check(true, 'a new agent shows as not ready, then ready, without a reload')
  {
    const [spec, secrets] = [await policySpec('github-api-1'), await kubeGet('/fake/secrets')]
    const s = secrets.find((x) => x.metadata.name === 'github-api-1-userui-manual')
    const KEY = 'api.smoke.example.com.authorization'
    check(((ref) => ref?.name === 'github-api-1-userui-manual' && ref.key === KEY)(JSON.parse(spec).destinations[0].rules[0].secretKeyRef) && !spec.includes('typed-with-agent') && s?.data?.[KEY] === 'typed-with-agent',
      'a policy left unnamed, with the name taken, becomes <agent>-1; its typed-in value is in its own Secret', () => `${spec} ${JSON.stringify(secrets.map((x) => x.metadata.name))}`)
    check(JSON.stringify(created.at(-1).spec) === JSON.stringify({ template: { ref: { name: 'smoke-template' } }, harnessRef: { name: 'k8s-agent' }, egressPolicyRefs: [{ name: 'internal-tools' }] })
      && created.at(-1).egressPolicy.name === '', 'the browser sends no policy name of its own', () => JSON.stringify(created.at(-1)))
  }
  await p.getByRole('heading', { name: 'github-api', exact: true }).getByRole('button').click()
  const newCard = p.getByRole('dialog', { name: 'github-api' })
  await newCard.getByRole('region', { name: 'From template smoke-template' }).getByText('release-notes').first().waitFor()
  const newCardText = await newCard.innerText()
  check(['internal-tools', 'github-api-1', 'grafana_query', 'pdf, spreadsheets', 'default-model-config'].every((t) => newCardText.includes(t)),
    "the new agent's card shows its policies and its template's tools, skills and plugins", () => newCardText)
  await p.keyboard.press('Escape')

  // An agent of its own (no template): a taken name is an error, the draft stays.
  await p.goto(BASE + '/ui/chats/new-agent')
  await p.getByRole('heading', { name: 'New agent', exact: true }).waitFor()
  await p.getByLabel('Template').locator('option[value="smoke-template"]').waitFor({ state: 'attached' })
  await p.getByRole('button', { name: 'Create agent' }).click()
  await p.getByText('Choose a template, or None.').waitFor()
  await p.getByLabel('Template').selectOption({ label: 'None: set it up here' })
  await p.getByLabel('System prompt').fill('You stand alone.')
  await p.getByLabel('Model').selectOption('another-model-config')
  await p.getByLabel('Name', { exact: true }).fill('k8s-agent')
  await p.getByRole('button', { name: '+ New policy' }).click()
  await p.getByLabel("New policy's name (optional)").fill('smoke-own')
  await p.getByLabel('Origin').fill('https://own.example.com')
  await p.getByRole('button', { name: 'Create agent' }).click()
  await toast(p, 'an agent named k8s-agent already exists')
  check(await policySpec('smoke-own') === 'null' && await p.getByLabel('System prompt').inputValue() === 'You stand alone.', 'a taken agent name makes nothing, and keeps the form')
  await p.getByLabel('Name', { exact: true }).fill('smoke-own-agent')
  await fits(p, 'new agent, no template')
  await shoot(p, 'phone-agent-new-own', { fullPage: true })
  await p.getByRole('button', { name: 'Create agent' }).click()
  await p.getByRole('heading', { name: 'smoke-own-agent', exact: true }).waitFor()
  check(await policySpec('smoke-own') === '{"destinations":[{"origin":"https://own.example.com"}]}', 'an agent of its own is made with a policy of the name typed')
  check(JSON.stringify(created.at(-1).spec.template) === '{"inline":{"modelConfig":{"name":"another-model-config"},"systemPrompt":"You stand alone."}}',
    'what was set up in the form is its inline template', () => JSON.stringify(created.at(-1).spec))

  // AI agent generator: + New -> Generate with AI, review, refine without leaking secrets, and create all resources.
  {
    const genBodies = []
    const onGenReq = (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/api/v1/agents/generate')) genBodies.push(r.postData() ?? '')
    }
    p.on('request', onGenReq)
    await tab(p, 'Chats')
    await p.getByRole('list', { name: 'Agents' }).getByRole('button', { name: 'New' }).click()
    await askNew.getByRole('button', { name: /^Generate with AI/ }).click()
    await p.getByRole('heading', { name: 'Generate agent', exact: true }).waitFor()
    await fits(p, 'generate agent prompt')
    await p.getByLabel('What should this agent do?').fill(
      'An assistant using grafana-mcp and a custom MCP at https://mcp.docs.example.com/mcp, allowed to call https://api.docs.example.com with a Bearer API token.'
    )
    await p.getByRole('button', { name: 'Generate draft' }).click()
    const feedDlg = p.getByRole('dialog', { name: 'Generating agent…' })
    await feedDlg.waitFor({ timeout: 5000 })
    await feedDlg.getByText('WebSearch', { exact: true }).waitFor({ timeout: 5000 })
    await fits(p, 'generator feed')
    await shoot(p, 'phone-agent-gen-feed')
    check(await p.locator('.net-slow').count() === 0, 'generator feed replaces the slow server banner')
    await p.getByRole('heading', { name: 'Review draft', exact: true }).waitFor({ timeout: 10000 })
    check(await feedDlg.count() === 0, 'generator feed closes when the draft is ready')
    await fits(p, 'generate agent review')
    await shoot(p, 'phone-agent-generate', { fullPage: true })
    // Fill both secret values before refining: neither may leave the browser to /api/v1/agents/generate.
    const genSrv = p.getByRole('group', { name: /New MCP server/ })
    await genSrv.getByLabel('Authorization value').fill('gen-mcp-secret-value')
    const genPol = p.getByRole('group', { name: 'New egress policy' })
    await genPol.getByLabel('Value', { exact: true }).fill('gen-egress-secret-value')
    await p.getByRole('textbox', { name: 'Refine with AI' }).fill('also allow https://status.example.com and require approval')
    await p.getByRole('button', { name: 'Refine', exact: true }).click()
    const refineDlg = p.getByRole('dialog', { name: 'Refining draft…' })
    await refineDlg.waitFor({ timeout: 5000 })
    await toast(p, 'Draft updated')
    check(await refineDlg.count() === 0, 'refine feed dialog closes when the draft updates')
    check(genBodies.length === 2 && !genBodies[1].includes('gen-mcp-secret-value') && !genBodies[1].includes('gen-egress-secret-value'),
      'refinement request never sends typed-in secret values to the LLM')
    check(await genSrv.getByLabel('Authorization value').inputValue() === 'gen-mcp-secret-value'
      && await genPol.getByLabel('Value', { exact: true }).inputValue() === 'gen-egress-secret-value',
      'typed-in secret values are preserved across AI refinement')
    check((await genPol.getByLabel('Origin').evaluateAll((els) => els.map((e) => e.value))).includes('https://status.example.com'),
      'refinement adds the requested origin to the egress policy')
    p.off('request', onGenReq)
    await p.getByRole('button', { name: 'Create agent' }).click()
    await p.getByRole('heading', { name: 'generated-ops', exact: true }).waitFor({ timeout: 10000 })
    const genSecrets = await kubeGet('/fake/secrets')
    const genEgressSec = genSecrets.find((x) => x.metadata.name === 'generated-ops-userui-manual')
    check(genEgressSec?.data?.['api.docs.example.com.authorization'] === 'gen-egress-secret-value',
      'AI-generated agent saves its egress policy secret')
    await tab(p, 'Tools')
    await p.getByText('docs-mcp', { exact: true }).waitFor({ timeout: 5000 })
    check(true, 'AI-generated agent creates its proposed RemoteMCPServer')
    const genStats = await p.evaluate(async () => {
      const token = JSON.parse(localStorage.getItem('kagent-pwa.auth') || '{}').token
      return (await fetch('/api/v1/titler/stats', { headers: { Authorization: `Bearer ${token}` } })).json()
    })
    check(genStats.generator?.totals?.ok >= 2 && genStats.generator?.chats?.current === 1,
      'titler stats track AI agent generator turns and chat separately', () => JSON.stringify(genStats))
    await tab(p, 'Chats')
    check(await p.getByText('Agent generator').count() === 0, "the generator's own chat is not in Recent")
  }

  // Editing. An agent from its ⋮: no name to change, the harness shown but fixed, the rest kept.
  const stored = async (kind, n) => (await kubeGet(`/fake/${kind}/kagent/${n}`))
  await tab(p, 'Chats')
  // On a short screen, with the list scrolled: the form opens at its top, with the tab bar (its address has the
  // shape of a chat's, and it was treated as one).
  await p.setViewportSize({ width: 412, height: 420 })
  await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await agentList.getByRole('button', { name: 'Actions for github-api', exact: true }).click()
  const agentsY = await p.evaluate(() => Math.round(window.scrollY))
  await agentList.getByRole('link', { name: 'Edit github-api', exact: true }).click()
  await p.getByRole('heading', { name: 'Edit github-api' }).waitFor()
  await p.waitForTimeout(300)
  {
    const formY = await p.evaluate(() => Math.round(window.scrollY))
    check(agentsY > 0 && formY === 0, `an agent's edit page opens at its top (the list was at ${agentsY}, the form is at ${formY})`)
    check(await p.locator('.bottombar').isVisible(), "an agent's edit page keeps the tab bar")
  }
  await p.setViewportSize({ width: 412, height: 891 })
  await p.waitForFunction(() => document.querySelector('#agent-template')?.value === 'smoke-template', null, { timeout: 5000 })
  check(await p.getByLabel('Name', { exact: true }).count() === 0 && await p.getByLabel('Harness').inputValue() === 'k8s-agent'
    && await p.getByLabel('Harness').getAttribute('readonly') !== null && await p.getByRole('button', { name: '+ New policy' }).count() === 0,
    'the edit form has no name field, shows the harness read-only, and offers no new policy')
  check(await p.getByRole('button', { name: 'internal-tools' }).getAttribute('aria-pressed') === 'true', 'the edit form starts with the agent’s egress policies chosen')
  await p.getByRole('button', { name: 'internal-tools' }).click()
  await fits(p, 'edit agent')
  await shoot(p, 'phone-agent-edit', { fullPage: true })
  await p.getByRole('button', { name: 'Save changes' }).click()
  await toast(p, 'Agent saved')
  await p.getByRole('heading', { name: 'Chats', exact: true }).waitFor()
  {
    const a = await stored('agents', 'github-api')
    const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort()))
    check(sorted(a.spec) === sorted({ template: { ref: { name: 'smoke-template' } }, harnessRef: { name: 'k8s-agent' }, egressPolicyRefs: [{ name: 'github-api-1' }] }),
      'saving the agent drops the policy and keeps its template and harness, and goes back', () => JSON.stringify(a.spec))
  }
  // From its template to fields of its own: they start as a copy of the template, which is left alone.
  await p.goto(BASE + '/ui/chats/kagent/github-api/edit')
  await p.getByRole('heading', { name: 'Edit github-api' }).waitFor()
  await p.getByLabel('Template').locator('option[value="smoke-template"]').waitFor({ state: 'attached' })
  await p.getByLabel('Template').selectOption({ label: 'None: set it up here' })
  await p.getByText('Starts as a copy of the template it used').waitFor()
  check(await p.getByLabel('System prompt').inputValue() === 'You test things.' && await p.getByRole('group', { name: 'Skill release-notes' }).count() === 1,
    'None starts from a copy of the template: prompt and skills')
  await p.getByLabel('System prompt').fill('You test things, alone.')
  await p.getByRole('button', { name: 'Save changes' }).click()
  await toast(p, 'Agent saved')
  await p.getByRole('heading', { name: 'github-api', exact: true }).waitFor()
  {
    const [a, t] = [await stored('agents', 'github-api'), await stored('agenttemplates', 'smoke-template')]
    const own = a.spec.template.inline ?? {}
    check(!a.spec.template.ref && own.systemPrompt === 'You test things, alone.' && own.skills?.[0]?.name === 'release-notes' && own.plugins?.[0]?.skills?.join() === 'pdf,spreadsheets'
      && own.tools?.length === 1 && t.spec.systemPrompt === 'You test things.',
      'the agent now has its own copy, edited; the template is unchanged', () => JSON.stringify([a.spec, t.spec]))
  }
  // And back to the template: its own fields go.
  await p.goto(BASE + '/ui/chats/kagent/github-api/edit')
  await p.getByRole('heading', { name: 'Edit github-api' }).waitFor()
  await p.getByLabel('Template').locator('option[value="smoke-template"]').waitFor({ state: 'attached' })
  check(await p.getByLabel('Template').inputValue() === ':inline' && await p.getByLabel('System prompt').inputValue() === 'You test things, alone.', 'the agent reopens with its own fields')
  await p.getByLabel('Template').selectOption('smoke-template')
  await p.getByRole('button', { name: 'Save changes' }).click()
  await toast(p, 'Agent saved')
  await p.getByRole('heading', { name: 'github-api', exact: true }).waitFor()
  check(JSON.stringify((await stored('agents', 'github-api')).spec.template) === '{"ref":{"name":"smoke-template"}}', 'choosing a template again replaces the agent’s own fields')
  // A template from Tools: its ConfigMap prompt and output schema (not in the form) survive a save.
  await tab(p, 'Tools')
  const tplRows = p.getByRole('list', { name: 'Agent templates' })
  await tplRows.getByRole('button', { name: 'Actions for support-triage' }).click()
  await tplRows.getByRole('link', { name: 'Edit support-triage' }).click()
  await p.getByRole('heading', { name: 'Edit support-triage' }).waitFor()
  await p.getByText('From the ConfigMap').waitFor()
  check(await p.getByLabel('System prompt').count() === 0 && await p.getByLabel('Description').inputValue() === 'Triages inbound support conversations.',
    'a ConfigMap prompt is shown as such, not as an empty box')
  await p.getByLabel('Description').fill('Triages support, edited.')
  await fits(p, 'edit template')
  await shoot(p, 'phone-template-edit', { fullPage: true })
  await p.getByRole('button', { name: 'Save changes' }).click()
  await toast(p, 'Template saved')
  await p.getByRole('heading', { name: 'Tools', exact: true }).waitFor()
  {
    const t = await stored('agenttemplates', 'support-triage')
    check(t.spec.description === 'Triages support, edited.' && t.spec.systemPromptFrom?.name === 'support-prompts' && t.spec.outputSchema?.required?.[0] === 'queue',
      'the template saves its description and keeps its ConfigMap prompt and output schema', () => JSON.stringify(t.spec))
  }
  // Changed elsewhere while the form was open: the save is refused and the form stays filled.
  await p.goto(BASE + '/ui/tools/templates/kagent/support-triage/edit')
  await p.getByRole('heading', { name: 'Edit support-triage' }).waitFor()
  await p.getByLabel('Description').fill('A stale edit')
  await fetch(FAKE + '/fake/agenttemplates/kagent/support-triage', { method: 'POST' })
  await p.getByRole('button', { name: 'Save changes' }).click()
  await toast(p, 'This template changed since you opened it')
  check((await stored('agenttemplates', 'support-triage')).spec.description === 'Triages support, edited.' && await p.getByLabel('Description').inputValue() === 'A stale edit',
    'a save over a change made meanwhile is refused, and the form keeps what was typed')

  // Deleting: an agent from Chats, a template from Tools, each asking first.
  const confirmed = async (act) => {
    let asked = ''
    p.once('dialog', (d) => { asked = d.message(); void d.accept() })
    await act()
    return asked
  }
  await tab(p, 'Chats')
  await agentList.getByText('smoke-own-agent', { exact: true }).waitFor()
  await agentList.getByRole('button', { name: 'Actions for k8s-agent', exact: true }).click()
  p.once('dialog', (d) => { created.asked = d.message(); void d.dismiss() })
  await agentList.getByRole('button', { name: 'Delete agent k8s-agent', exact: true }).click()
  check(created.asked.includes(MORNING) && await agentList.getByText('k8s-agent', { exact: true }).isVisible(), 'deleting an agent names the schedules that use it, and Cancel keeps it', () => created.asked)
  await agentList.getByRole('button', { name: 'Actions for smoke-own-agent' }).click()
  await shoot(p, 'phone-agent-menu')
  const askedAgent = await confirmed(() => agentList.getByRole('button', { name: 'Delete agent smoke-own-agent' }).click())
  await toast(p, 'Agent deleted')
  await agentList.getByText('smoke-own-agent', { exact: true }).waitFor({ state: 'detached' })
  check(askedAgent.includes('chats and egress policies stay'), 'Delete removes the agent, after saying what stays', () => askedAgent)
  // Agent templates have their own page, under the Agents list. One in use cannot be deleted, there or in Tools.
  const tplList = p.getByRole('list', { name: 'Agent templates' })
  const delTpl = p.getByRole('button', { name: 'Delete agent template smoke-template' })
  await tab(p, 'Tools')
  await tplList.getByRole('button', { name: 'Actions for smoke-template' }).click()
  await p.getByText('Used by github-api', { exact: true }).waitFor()
  check(await delTpl.isDisabled(), 'Tools: Delete is off for a template an agent uses, and says which')
  await p.keyboard.press('Escape')
  await tab(p, 'Chats')
  await p.getByRole('heading', { name: 'Chats', exact: true }).waitFor() // Tools has an "Agents with their own tools" list
  const lastAgentRow = (await agentList.locator('li').last().innerText()).trim()
  check(lastAgentRow === 'New', 'the way to the templates is not a row of the Agents list', () => lastAgentRow)
  await p.getByRole('link', { name: /^Agent templates/ }).click()
  await p.getByRole('heading', { name: 'Agent templates', exact: true }).waitFor()
  await tplList.getByText('smoke-template', { exact: true }).waitFor()
  check((await tplList.locator('li').first().innerText()).trim() === 'New agent template', 'Agent templates: New comes first, then each template')
  await tplList.getByRole('link', { name: 'New agent template' }).click()
  await p.getByRole('heading', { name: 'New agent template' }).waitFor()
  await p.getByRole('link', { name: 'Back to Agent templates' }).click()
  await p.getByRole('heading', { name: 'Agent templates', exact: true }).waitFor()
  check(true, 'New agent template opens the form, and Back returns to Agent templates')
  await fits(p, 'agent templates')
  await shoot(p, 'phone-templates', { fullPage: true })
  await tplList.getByRole('button', { name: 'Actions for smoke-template' }).click()
  await p.getByText('Used by github-api', { exact: true }).waitFor()
  check(await delTpl.isDisabled(), 'Delete is off for a template an agent uses, and says which')
  await shoot(p, 'phone-template-menu')
  await p.keyboard.press('Escape')
  await tplList.getByText('smoke-template', { exact: true }).click()
  await p.getByRole('heading', { name: 'smoke-template', exact: true }).waitFor()
  await p.getByRole('list', { name: 'Agents made from it' }).getByText('github-api', { exact: true }).waitFor()
  await p.getByText('Used by github-api: it can be deleted once nothing uses it.').waitFor()
  check(await p.getByRole('button', { name: 'Delete agent template', exact: true }).isDisabled() && await p.getByLabel('System prompt').inputValue() !== '', "a template's page shows what it sets and its agents, and will not delete it while one uses it")
  check(await p.locator('.bottombar').isVisible(), "a template's page keeps the tab bar")
  await fits(p, 'agent template page')
  await shoot(p, 'phone-template-view', { fullPage: true })
  await p.getByRole('link', { name: 'Edit', exact: true }).click()
  await p.getByRole('heading', { name: 'Edit smoke-template' }).waitFor()
  await p.getByRole('link', { name: 'Back to smoke-template' }).click()
  await p.getByRole('heading', { name: 'smoke-template', exact: true }).waitFor()
  check(new URL(p.url()).pathname === '/ui/chats/templates/kagent/smoke-template', 'Edit opens the form, and Back returns to the template page')
  // Once its agent is gone, the template can go.
  await tab(p, 'Chats')
  await agentList.getByRole('button', { name: 'Actions for github-api', exact: true }).click()
  await confirmed(() => agentList.getByRole('button', { name: 'Delete agent github-api', exact: true }).click())
  await toast(p, 'Agent deleted')
  await p.getByRole('link', { name: /^Agent templates/ }).click()
  await tplList.getByText('smoke-template', { exact: true }).click()
  const delPage = p.getByRole('button', { name: 'Delete agent template', exact: true })
  await delPage.waitFor()
  await p.waitForFunction(() => [...document.querySelectorAll('button.btn-danger')].some((b) => !b.disabled), null, { timeout: 5000 })
  const askedTpl = await confirmed(() => delPage.click())
  await toast(p, 'Agent template deleted')
  await p.getByRole('heading', { name: 'Agent templates', exact: true }).waitFor()
  await tplList.getByText('smoke-template', { exact: true }).waitFor({ state: 'detached' })
  check(askedTpl.includes('Delete the agent template “smoke-template”?'), 'Delete asks, then removes a template nothing uses', () => askedTpl)

  await tab(p, 'Me')
  await p.getByText('auth.kagent.dev').first().waitFor()
  check(await p.getByText(`local:${USER}`).count() > 0, 'Me shows the auth.kagent.dev User')
  await fits(p, 'me')
  await shoot(p, 'phone-me', { fullPage: true })
  const meTheme = p.locator('main').getByRole('radiogroup', { name: 'Theme' })
  await meTheme.getByRole('radio', { name: 'Dark' }).check()
  check(await bg(p) === 'rgb(8, 7, 12)', 'the theme switch on Me works too')
  await meTheme.getByRole('radio', { name: 'System' }).check()
  const showTitler = p.locator('main').getByRole('switch', { name: 'Show the titler agent' })
  await showTitler.check()
  await tab(p, 'Chats')
  await p.getByRole('list', { name: 'Agents' }).getByText('chat-titler', { exact: true }).waitFor({ timeout: 5000 })
  check(true, 'Show the titler agent on Me lists it under Agents')
  await tab(p, 'Me')
  await showTitler.uncheck()
  // Recent's length is a setting on Me, kept in this browser.
  const recentLimit = p.locator('main').getByRole('spinbutton', { name: 'Recent chats' })
  check(await recentLimit.inputValue() === '20', `Recent lists 20 chats by default (${await recentLimit.inputValue()})`)
  await recentLimit.fill('0')
  await recentLimit.blur()
  check(await recentLimit.inputValue() === '20', `an out-of-range count is not kept (${await recentLimit.inputValue()})`)
  await recentLimit.fill('2')
  await tab(p, 'Chats')
  await p.waitForFunction(() => document.querySelectorAll('[aria-label="Recent chats"] li').length === 2, null, { timeout: 5000 })
  await p.reload()
  await p.getByRole('list', { name: 'Recent chats' }).waitFor()
  await p.waitForFunction(() => document.querySelectorAll('[aria-label="Recent chats"] li').length === 2, null, { timeout: 5000 })
  check(true, 'Recent chats 2 typed on Me lists 2 under Recent, and still after a reload')
  await tab(p, 'Me')
  check(await recentLimit.inputValue() === '2', `Me shows the saved count (${await recentLimit.inputValue()})`)
  await recentLimit.fill('20')

  // Connection banner: slow call, unreachable server (+ Retry), offline.
  const banner = p.locator('.net')
  const slow = async (route) => { await new Promise((r) => setTimeout(r, 7000)); await route.continue().catch(() => {}) }
  await p.route('**/api/kagent.api.v1.ScheduledRunService/**', slow)
  await tab(p, 'Schedules')
  await p.getByRole('heading', { name: 'Schedules', exact: true }).waitFor()
  const listRun = async () => {
    const list = p.getByRole('list', { name: 'Schedules' })
    await list.getByText(MORNING).waitFor()
    await swipeRowLeft(p, list.locator('li.swipe-row', { hasText: MORNING }))
    await list.getByRole('button', { name: `Run ${MORNING} now` }).click()
  }
  await listRun()
  await p.getByText(/Waiting for the server… \d+s/).waitFor({ timeout: 9000 })
  check(true, 'a gRPC call waiting over 5 s shows "Waiting for the server…"')
  await p.screenshot({ path: `${SHOTS}/phone-net-slow.png` })
  await p.unroute('**/api/kagent.api.v1.ScheduledRunService/**', slow)
  await toast(p, 'Started')
  const dead = (route) => route.abort('internetdisconnected')
  await p.route('**/api/kagent.api.v1.**', dead)
  await listRun()
  await p.getByText("Can't reach the server").waitFor({ timeout: 15000 })
  check(true, 'a call with no answer says the server cannot be reached')
  // A failed query is retried once after about a second (App.tsx); let that retry fail too, or it lands after the
  // unroute, answers, and the banner recovers before Retry can be pressed.
  await p.waitForTimeout(2000)
  await p.unroute('**/api/kagent.api.v1.**', dead)
  await banner.getByRole('button', { name: 'Retry' }).click()
  await p.getByText('Connected again').waitFor()
  check(true, 'Retry recovers and says connected again')
  await phone.setOffline(true)
  await p.getByText(/^Offline: no network/).waitFor()
  await shoot(p, 'phone-net-offline')
  check(await banner.evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth), 'the offline banner fits the phone')
  await phone.setOffline(false)
  await p.getByText('Connected again').waitFor()
  check(true, 'coming back online says connected again')

  // A session the server no longer accepts lands on the sign-in page (not an error row or a stuck banner).
  const stale = await browser.newContext({ viewport: { width: 412, height: 891 }, isMobile: true, hasTouch: true })
  await stale.addInitScript(() => localStorage.setItem('kagent-pwa.auth',
    JSON.stringify({ kind: 'local', token: 'kpl1.e30.bm90LWEtcmVhbC1tYWM', expiresAt: Date.now() + 3600_000 })))
  const sp = await stale.newPage()
  await sp.goto(BASE + '/ui/chats')
  await sp.getByRole('button', { name: 'Sign in', exact: true }).waitFor({ timeout: 10000 })
  check(await sp.locator('.net').count() === 0 || !(await sp.locator('.net').isVisible()), 'a rejected session goes back to sign-in')
  await stale.close()

  // ---------- sign-out ends the title poller ----------
  // Its own browser, with the title routes stood in for: every title asked stays "queued", so the poller would
  // go on for three minutes. After Sign out it must stop at once (it once kept asking without a token), the
  // messages queued in this browser go, and signing in again is not undone by a late answer.
  {
    const ctx = await browser.newContext({ viewport: { width: 412, height: 891 }, isMobile: true, hasTouch: true })
    const polls = []
    await ctx.route(/\/api\/v1\/chats\/[^/]+\/title$/, (r) => r.fulfill({ status: 202, contentType: 'application/json', body: '{}' }))
    await ctx.route(/\/api\/v1\/titles\?/, (r) => {
      const ids = new URL(r.request().url()).searchParams.getAll('chat')
      polls.push(r.request().headers()['authorization'] ? 'token' : 'none')
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Object.fromEntries(ids.map((id) => [id, { state: 'queued' }]))) })
    })
    const s = await ctx.newPage()
    watch(s)
    const signIn = async () => {
      await s.getByLabel('Username').fill(USER)
      await s.getByLabel('Password').fill(PASS)
      await s.getByRole('button', { name: 'Sign in', exact: true }).click()
    }
    await s.goto(BASE + '/ui/')
    await signIn()
    await s.getByRole('heading', { name: 'Chats', exact: true }).waitFor()
    await s.getByRole('list', { name: 'Agents' }).getByText('k8s-agent', { exact: true }).click()
    await s.getByText('New chat', { exact: true }).click()
    await s.getByLabel('Message', { exact: true }).fill('Which node runs the controller?')
    await s.getByRole('button', { name: 'Send' }).click()
    await s.getByRole('button', { name: 'Stop' }).waitFor({ state: 'detached', timeout: 15000 })
    for (let i = 0; i < 60 && polls.length < 2; i++) await s.waitForTimeout(250)
    check(polls.length >= 2 && polls.every((x) => x === 'token'), `a title asked for is polled, with the token (${polls.length} polls)`)
    await s.evaluate(() => localStorage.setItem('kagent-pwa.queue.smoke-left-behind', JSON.stringify([{ id: 'q1', text: 'unsent' }])))
    // To Me without loading the page again (that would drop the poller by itself): back out of the chat, then
    // the More sheet.
    await s.goBack()
    await s.locator('.bottombar').waitFor()
    await tab(s, 'Me')
    await s.getByRole('button', { name: 'Sign out' }).waitFor()
    const before = polls.length
    for (let i = 0; i < 40 && polls.length === before; i++) await s.waitForTimeout(250)
    check(polls.length > before, `the poller is still going on the Me page (${before} → ${polls.length})`)
    await s.getByRole('button', { name: 'Sign out' }).click()
    await s.getByLabel('Username').waitFor()
    const atSignOut = polls.length
    await s.waitForTimeout(5000)
    check(polls.length === atSignOut, `after Sign out no title is polled (${before} before, ${atSignOut} at sign-out, ${polls.length} five seconds later)`)
    check(await s.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('kagent-pwa.queue.')).length) === 0, 'Sign out removes the messages queued in this browser')
    await signIn()
    await s.getByRole('button', { name: 'Sign out' }).waitFor() // signed in again, on the page it was signed out from
    await s.waitForTimeout(3000)
    check(await s.getByLabel('Username').count() === 0 && await s.getByRole('button', { name: 'Sign out' }).isVisible(), 'signing in again stays signed in')
    await ctx.close()
  }

  // ---------- laptop and monitor (signed in with the same stored credentials) ----------
  const creds = await p.evaluate(() => localStorage.getItem('kagent-pwa.auth'))

  // ---------- the About card (the kagent tape) ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 412, height: 891 }, isMobile: true, hasTouch: true })
    await ctx.addInitScript((c) => localStorage.getItem('kagent-pwa.auth') || localStorage.setItem('kagent-pwa.auth', c), creds)
    const a = await ctx.newPage()
    watch(a)
    const card = a.getByRole('dialog', { name: 'kagent-pwa' })
    const openCard = async () => {
      await a.locator('.topbar').getByRole('button', { name: 'About kagent-pwa' }).click()
      await card.getByText('principal', { exact: true }).waitFor()
      await card.locator('dd', { hasText: /:/ }).first().waitFor() // the principal, <provider>:<id>
    }
    await a.goto(BASE + '/ui/chats')
    await a.getByRole('heading', { name: 'Chats', exact: true }).waitFor()
    await openCard()
    const box = await card.boundingBox()
    check(box && Math.abs(box.width - 412 * 0.7) < 3 && Math.abs(box.height - 891 * 0.7) < 3, `the About card is 70% of the phone screen (${box?.width}x${box?.height})`)
    const text = await card.innerText()
    check(/version\s+\S/.test(text) && /kagent\s+\S/.test(text) && /user\s+\S/.test(text) && !text.includes('…'), 'the About card shows the version, kagent and who is signed in', () => text)
    check(await card.getByRole('group', { name: 'OAuth sign-in' }).count() === 0 && !text.includes('OAuth'), 'a local sign-in shows no OAuth clock', () => text)
    await fits(a, 'about card')
    await shoot(a, 'phone-about')
    await a.keyboard.press('Escape')
    await card.waitFor({ state: 'hidden' })

    // The same bearer, stored as an OAuth sign-in two hours old whose token was issued 20 minutes ago.
    await a.evaluate(() => {
      const c = JSON.parse(localStorage.getItem('kagent-pwa.auth'))
      const now = Date.now()
      localStorage.setItem('kagent-pwa.auth', JSON.stringify({ kind: 'oauth', clientId: 'ui', access: c.token, refresh: 'unused', expiresAt: now + 40 * 60_000, session: 'about', signedInAt: now - 2 * 3_600_000, issuedAt: now - 20 * 60_000 }))
    })
    await a.reload()
    await a.getByRole('heading', { name: 'Chats', exact: true }).waitFor()
    await openCard()
    const clock = card.getByRole('group', { name: 'OAuth sign-in' })
    await clock.waitFor()
    const first = await clock.innerText()
    check(/signed in\s+2h 0\dm ago/.test(first) && /token issued\s+20m \d\ds ago/.test(first) && /refresh\s+in 38m \d\ds/.test(first), 'an OAuth sign-in shows its age, its token\'s and the next refresh', () => first)
    await a.waitForTimeout(2100)
    const later = await clock.innerText()
    check(later !== first, 'the OAuth clock ticks while the card is open', () => later)
    await shoot(a, 'phone-about-oauth')
    await a.getByRole('button', { name: 'Close about' }).click()
    await card.waitFor({ state: 'hidden' })
    await ctx.close()
  }
  for (const [w, h] of [[1440, 900], [2560, 1440]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } })
    await ctx.addInitScript((c) => localStorage.setItem('kagent-pwa.auth', c), creds)
    const l = await ctx.newPage()
    watch(l)
    await l.goto(BASE + '/ui/schedules')
    await l.getByRole('heading', { name: 'Schedules', exact: true }).waitFor()
    check(!(await l.locator('.bottombar').isVisible()) && await l.locator('.sidebar').isVisible(), `${w}px uses the sidebar, not the bottom bar`)
    const main = await l.locator('.main').boundingBox()
    check(main && main.x < 400, `${w}px content stays left-aligned (main at x=${main?.x})`)
    await fits(l, `${w}px schedules`)
    check(await l.locator('.sidebar').getByRole('radiogroup', { name: 'Theme' }).isVisible(), `${w}px sidebar has the theme switch`)
    if (w === 1440) {
      check(await l.getByRole('button', { name: `Run ${MORNING} now` }).isVisible(), '1440px shows a row\'s actions without a swipe')
      await shoot(l, `laptop-${w}`)
      await l.locator('.sidebar').getByRole('button', { name: 'About kagent-pwa' }).click()
      const about = l.getByRole('dialog', { name: 'kagent-pwa' })
      await about.getByText('principal', { exact: true }).waitFor()
      const ab = await about.boundingBox()
      check(ab && Math.abs(ab.width - w * 0.7) < 3, `${w}px: the sidebar's kagent tape opens the About card at 70% (${ab?.width}px)`)
      await l.keyboard.press('Escape')
      await about.waitFor({ state: 'hidden' })
      await l.goto(BASE + '/ui/chats')
      const dots = l.getByRole('list', { name: 'Recent chats' }).getByRole('button', { name: /^Actions for/ })
      await dots.first().click()
      await l.getByRole('button', { name: /^Delete chat/ }).first().waitFor()
      check(await l.locator('.row-menu:popover-open').count() === 1, '1440px chats keep Delete behind the ⋮ too')
      await fits(l, `${w}px chats`)
      await shoot(l, `laptop-${w}-chats`)
      await l.goto(BASE + '/ui/chats/new-agent')
      await l.getByLabel('Template').selectOption({ label: 'None: set it up here' })
      await fits(l, `${w}px new agent`)
      await l.screenshot({ path: `${SHOTS}/laptop-${w}-agent-new.png`, fullPage: true })
      await l.goto(BASE + '/ui/tools/templates/kagent/k8s-agent/edit')
      await l.getByRole('heading', { name: 'Edit k8s-agent' }).waitFor()
      await fits(l, `${w}px edit template`)
      await l.screenshot({ path: `${SHOTS}/laptop-${w}-template-edit.png`, fullPage: true })
    } else await l.screenshot({ path: `${SHOTS}/laptop-${w}.png` })
    await ctx.close()
  }

  check(errors.length === 0, `no console errors${errors.length ? ': ' + errors.join(' | ') : ''}`)
} catch (e) {
  console.log('FAIL', e)
  failures++
} finally {
  await browser.close()
}
console.log(failures ? `${failures} failed` : 'all passed')
process.exit(failures ? 1 : 0)
