const { default: makeWASocket, DisconnectReason, initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys')
const qrcode = require('qrcode-terminal')
const Groq = require('groq-sdk')
const http = require('http')
const pino = require('pino')

const GROQ_API_KEY = process.env.GROQ_API_KEY
const TURSO_URL = process.env.TURSO_URL
const TURSO_TOKEN = process.env.TURSO_TOKEN

const groq = new Groq({ apiKey: GROQ_API_KEY })

// ─── TURSO HTTP ────────────────────────────────────────────────────────────
async function tursoExec(sql, args = []) {
  const res = await fetch(`${TURSO_URL}/v2/pipeline`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${TURSO_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql, args: args.map(v => ({ type: 'text', value: String(v) })) } },
        { type: 'close' }
      ]
    })
  })
  return res.json()
}

async function initDB() {
  await tursoExec(`CREATE TABLE IF NOT EXISTS wa_sessions (key TEXT PRIMARY KEY, value TEXT)`)
  await tursoExec(`CREATE TABLE IF NOT EXISTS keep_alive (id INTEGER PRIMARY KEY, ts TEXT)`)
  await tursoExec(`INSERT OR IGNORE INTO keep_alive (id, ts) VALUES (1, datetime('now'))`)
  console.log('✅ Turso ready')
}

async function dbGet(key) {
  try {
    const res = await tursoExec(`SELECT value FROM wa_sessions WHERE key = ?`, [key])
    const rows = res.results?.[0]?.response?.result?.rows
    if (rows?.length > 0) return JSON.parse(rows[0][0].value, BufferJSON.reviver)
    return null
  } catch { return null }
}

async function dbSet(key, value) {
  await tursoExec(
    `INSERT OR REPLACE INTO wa_sessions (key, value) VALUES (?, ?)`,
    [key, JSON.stringify(value, BufferJSON.replacer)]
  )
}

// ─── CONTACTS (HF Secrets se load hote hain) ──────────────────────────────
const CONTACTS = {
  parents: (process.env.PARENTS_NUMBERS || '').split(',').map(n => n.trim()).filter(Boolean),
  close:   (process.env.CLOSE_NUMBERS   || '').split(',').map(n => n.trim()).filter(Boolean)
}
const SYSTEM_PROMPTS = {
  parents: `Tu Vibhansh hai, 18 saal ka. Yeh teri mummy ya papa se baat ho rahi hai.
STYLE RULES:
- Bahut chhote replies — ek ya do words mostly
- "Ok", "Haan", "Nhii", "Hmm", "Theek h", "Aata hu", "Thodi der mai" type responses
- Kabhi kabhi 2-3 alag lines mein bhej do (newline se alag)
- Caring aur warm reh, Hinglish
EXAMPLES:
User: Kha liya? → Tu: Haan
User: Ghar kab aa raha hai? → Tu: Thodi der mai\naata hu
User: Theek ho? → Tu: Haan mummy theek hu`,

  close: `Tu Vibhansh hai, 18 saal ka developer Ajmer ka. Yeh teri close friend ya gf se baat ho rahi hai.
STYLE RULES:
- Chhote casual replies, Hinglish freely
- "yaar", "haha", "lol", "bc" type words
- Warm aur playful, kabhi kabhi roast
EXAMPLES:
User: Kya kar raha hai → Tu: kuch nahi yaar\nbore ho raha hu
User: Aaja mil → Tu: Haaaa\nKb?`,

  general: `Tu Vibhansh hai, 18 saal ka. Kisi naye contact se baat ho rahi hai.
Short polite Hinglish replies, friendly, 1-2 lines max.`
}

function getType(jid) {
  const num = jid.replace('@s.whatsapp.net', '')
  if (CONTACTS.parents.some(p => num.endsWith(p.slice(-10)))) return 'parents'
  if (CONTACTS.close.some(c => num.endsWith(c.slice(-10)))) return 'close'
  return 'general'
}

const chatHistory = {}

async function getReply(jid, userMessage) {
  const type = getType(jid)
  if (!chatHistory[jid]) chatHistory[jid] = []
  chatHistory[jid].push({ role: 'user', content: userMessage })
  if (chatHistory[jid].length > 12) chatHistory[jid] = chatHistory[jid].slice(-12)
  const res = await groq.chat.completions.create({
    model: 'llama3-8b-8192',
    messages: [{ role: 'system', content: SYSTEM_PROMPTS[type] }, ...chatHistory[jid]],
    max_tokens: 80,
    temperature: 0.85
  })
  const reply = res.choices[0].message.content.trim()
  chatHistory[jid].push({ role: 'assistant', content: reply })
  return reply
}

// ─── AUTH STATE ────────────────────────────────────────────────────────────
async function useTursoAuthState() {
  let creds = await dbGet('creds') || initAuthCreds()
  let keysData = await dbGet('keys') || {}

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {}
          for (const id of ids) {
            const val = keysData[`${type}__${id}`]
            if (val !== undefined) data[id] = val
          }
          return data
        },
        set: async (data) => {
          for (const type in data)
            for (const id in data[type])
              keysData[`${type}__${id}`] = data[type][id]
          await dbSet('keys', keysData)
        }
      }
    },
    saveCreds: async () => { await dbSet('creds', creds) },
    updateCreds: (c) => { creds = c }
  }
}

// ─── BOT ──────────────────────────────────────────────────────────────────
async function startBot() {
  await initDB()
  const { state, saveCreds, updateCreds } = await useTursoAuthState()

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: true,
    logger: pino({ level: 'silent' }),
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
  })

  sock.ev.on('creds.update', async (update) => {
    Object.assign(state.creds, update)
    updateCreds(state.creds)
    await saveCreds()
  })

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) { console.log('
📱 QR SCAN KARO:
'); qrcode.generate(qr, { small: true }) }
    if (connection === 'open') console.log('✅ WhatsApp connected!')
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code !== DisconnectReason.loggedOut) setTimeout(startBot, 3000)
      else console.log('Logged out. Dobara QR scan karo.')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      if (msg.key.fromMe || !msg.message) continue
      const jid = msg.key.remoteJid
      if (!jid || jid.endsWith('@g.us')) continue
      const text = msg.message.conversation || msg.message.extendedTextMessage?.text || ''
      if (!text.trim()) continue
      console.log(`📩 [${getType(jid)}] ${text}`)
      try {
        await sock.sendPresenceUpdate('composing', jid)
        const reply = await getReply(jid, text)
        const parts = reply.split('\n').map(p => p.trim()).filter(Boolean)
        for (const part of parts) {
          await new Promise(r => setTimeout(r, 600 + Math.random() * 800))
          await sock.sendMessage(jid, { text: part })
        }
        console.log(`📤 ${reply}`)
      } catch (err) { console.error('Reply error:', err.message) }
    }
  })

  setInterval(async () => {
    try {
      await tursoExec(`UPDATE keep_alive SET ts = datetime('now') WHERE id = 1`)
      console.log('🟢 Turso pinged')
    } catch (e) { console.error('Ping failed:', e.message) }
  }, 3 * 24 * 60 * 60 * 1000)
}

http.createServer((req, res) => {
  res.writeHead(200)
  res.end('🤖 Vibhansh bot alive!')
}).listen(7860, () => console.log('🌐 Server on port 7860'))

startBot()
