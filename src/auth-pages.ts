/** Browser-facing pairing and reauthentication pages with language negotiation. */
export type AuthPageLocale = 'zh' | 'en' | 'it'

interface AuthPageCopy {
  readonly lang: string
  readonly pairTitle: string
  readonly pairHeading: string
  readonly pairingCode: string
  readonly pairingCodeHint: string
  readonly invalidPairingCode: string
  readonly appKeyNotCode: string
  readonly deviceName: string
  readonly pair: string
  readonly pairing: string
  readonly pairFailed: string
  readonly pairingExpired: string
  readonly pairingLimited: string
  readonly deviceLimit: string
  readonly unavailable: string
  readonly reconnectTitle: string
  readonly reconnectHeading: string
  readonly restoring: string
  readonly noLongerPaired: string
  readonly openPairing: string
  readonly pairClosedTitle: string
  readonly pairClosedText: string
}

const COPY: Record<AuthPageLocale, AuthPageCopy> = {
  en: {
    lang: 'en', pairTitle: 'Pair Apple edition access', pairHeading: 'Pair this device',
    pairingCode: 'Pairing code', deviceName: 'Device name', pair: 'Pair', pairing: 'Pairing…',
    pairingCodeHint: 'Use the 43-character pairing code shown on the computer.',
    invalidPairingCode: 'Enter the 43-character pairing code from the current pairing window on the computer.',
    appKeyNotCode: 'This is an app key. Paste it into the Apple app, or use the browser pairing code here on this page.',
    pairFailed: 'Pairing failed. Check the code or generate a new one on the computer.',
    pairingExpired: 'The pairing code is invalid or has expired. Generate a new code on the computer and try again.',
    pairingLimited: 'Too many pairing attempts. Wait a moment and try again.',
    deviceLimit: 'The paired-device limit has been reached. Remove an unused device and generate a new pairing code on the computer.',
    unavailable: 'The computer is unavailable. Check the connection and try again.',
    reconnectTitle: 'Reconnect Apple edition access', reconnectHeading: 'Reconnect this device',
    restoring: 'Restoring the secure Session…', noLongerPaired: 'This device is no longer paired. Open pairing on the computer, then pair it again.',
    openPairing: 'Open pairing',
    pairClosedTitle: 'Pairing not open', pairClosedText: 'On the computer, open Apple access and tap "Generate and copy key", then reload this page.',
  },
  zh: {
    lang: 'zh-CN', pairTitle: '配对 Apple 版访问', pairHeading: '配对此设备',
    pairingCode: '配对码', deviceName: '设备名称', pair: '配对', pairing: '正在配对…',
    pairingCodeHint: '请输入电脑端显示的 43 位配对码。',
    invalidPairingCode: '请输入电脑端当前配对窗口中的 43 位配对码。',
    appKeyNotCode: '这是 App 密钥。请粘贴到 Apple 端 App，或直接在本页输入浏览器配对码。',
    pairFailed: '配对失败，请检查输入或在电脑端重新生成配对码。',
    pairingExpired: '配对码无效或已过期，请在电脑端重新生成后重试。',
    pairingLimited: '配对尝试过于频繁，请稍后再试。',
    deviceLimit: '已达到配对设备上限，请在电脑端移除不需要的设备后重新生成配对码。',
    unavailable: '电脑当前不可用，请检查连接后重试。',
    reconnectTitle: '重新连接 Apple 版访问', reconnectHeading: '重新连接此设备',
    restoring: '正在恢复安全会话…', noLongerPaired: '此设备已不在配对列表中。请在电脑端打开配对，然后重新配对。',
    openPairing: '打开配对页面',
    pairClosedTitle: '配对窗口未开启', pairClosedText: '请在电脑端打开 Apple 端访问，点"生成并复制密钥"，再回到本页刷新。',
  },
  it: {
    lang: 'it-IT', pairTitle: 'Abbina accesso Apple edition', pairHeading: 'Abbina questo dispositivo',
    pairingCode: 'Codice di abbinamento', deviceName: 'Nome dispositivo', pair: 'Abbina', pairing: 'Abbinamento…',
    pairingCodeHint: 'Usa il codice di abbinamento di 43 caratteri mostrato sul computer.',
    invalidPairingCode: 'Inserisci il codice di 43 caratteri dalla finestra di abbinamento attuale sul computer.',
    appKeyNotCode: 'Questa è una chiave app. Incollala nell’app Apple oppure usa qui il codice di abbinamento del browser.',
    pairFailed: 'Abbinamento non riuscito. Controlla il codice o generane uno nuovo sul computer.',
    pairingExpired: 'Il codice non è valido o è scaduto. Genera un nuovo codice sul computer e riprova.',
    pairingLimited: 'Troppi tentativi di abbinamento. Attendi un momento e riprova.',
    deviceLimit: 'È stato raggiunto il limite di dispositivi abbinati. Rimuovi un dispositivo inutilizzato e genera un nuovo codice sul computer.',
    unavailable: 'Il computer non è disponibile. Controlla la connessione e riprova.',
    reconnectTitle: 'Riconnetti accesso Apple edition', reconnectHeading: 'Riconnetti questo dispositivo',
    restoring: 'Ripristino della sessione sicura…', noLongerPaired: 'Questo dispositivo non è più abbinato. Apri l’abbinamento sul computer e ripeti la procedura.',
    openPairing: 'Apri abbinamento',
    pairClosedTitle: 'Abbinamento non aperto', pairClosedText: 'Sul computer apri Accesso Apple e premi "Genera e copia chiave", poi ricarica questa pagina.',
  },
}

/** Choose Chinese, Italian, or English from an HTTP Accept-Language header. */
export function resolveAuthPageLocale(header: string | undefined): AuthPageLocale {
  const values = header?.split(',').map((value, index) => {
    const [language, ...parameters] = value.split(';')
    const quality = parameters.find(parameter => parameter.trim().toLowerCase().startsWith('q='))
    const parsedQuality = quality === undefined ? 1 : Number(quality.trim().slice(2))
    return {
      language: language?.trim().toLowerCase() ?? '',
      quality: Number.isFinite(parsedQuality) ? Math.max(0, Math.min(1, parsedQuality)) : 0,
      index,
    }
  }).filter(value => value.quality > 0).sort((left, right) => right.quality - left.quality || left.index - right.index).map(value => value.language) ?? []
  for (const value of values) {
    if (value.startsWith('zh')) return 'zh'
    if (value.startsWith('it')) return 'it'
    if (value.startsWith('en')) return 'en'
  }
  return 'en'
}

/** Shared Apple-style sheet styles for pairing and reauth pages. */
const SHEET_CSS = `
input,textarea{font-size:16px}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0}
body{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;
padding:calc(20px + env(safe-area-inset-top)) 20px calc(20px + env(safe-area-inset-bottom));
font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;
background:linear-gradient(160deg,#eef2f7 0%,#dde6f0 100%);color:#1c2430}
.sheet{width:100%;max-width:380px;background:#fff;border-radius:22px;padding:28px 24px 24px;
box-shadow:0 12px 40px rgba(30,50,90,.12)}
.badge{width:52px;height:52px;border-radius:16px;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;
background:linear-gradient(135deg,#5b8def,#7c6cf0);color:#fff;font-size:26px}
h1{margin:0 0 6px;font-size:20px;font-weight:700;text-align:center;letter-spacing:.2px}
.sub{margin:0 0 20px;text-align:center;color:#6b7686;font-size:13px}
label{display:block;margin:14px 0 4px;font-size:12px;font-weight:600;color:#5a6573}
input{width:100%;min-height:48px;padding:10px 12px;font-size:16px;border:1.5px solid #d8dee7;border-radius:12px;
background:#f7f9fc;color:#1c2430;outline:none;transition:border-color .15s,background .15s}
input:focus{border-color:#5b8def;background:#fff}
input[aria-invalid="true"]{border-color:#e5484d;background:#fff5f5}
.hint{margin:6px 0 0;font-size:11.5px;color:#8a94a3;line-height:1.45}
button{width:100%;min-height:50px;margin-top:20px;border:0;border-radius:13px;font-size:16px;font-weight:600;
background:linear-gradient(135deg,#4f7cf0,#6c5ce7);color:#fff;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
.status{margin:12px 0 0;min-height:20px;font-size:13px;text-align:center;color:#4f7cf0}
.status.err{color:#e5484d}
a.link{display:block;margin-top:14px;text-align:center;color:#4f7cf0;text-decoration:none;font-size:14px}
.spinner{width:22px;height:22px;border:2.5px solid #d8dee7;border-top-color:#5b8def;border-radius:50%;
margin:18px auto 8px;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
`

/** Render the browser pairing form without reflecting request data into HTML. */
export function renderPairPage(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${copy.pairTitle}</title>
<style>input,textarea{font-size:16px}</style>
<style>${SHEET_CSS}</style>
<main class="sheet">
  <div class="badge"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z"/></svg></div>
  <h1>${copy.pairHeading}</h1>
  <p class="sub">DSH Mobile · Apple edition</p>
  <form id="pair-form">
    <label>${copy.pairingCode}
      <input id="pair-token" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" aria-describedby="pair-token-hint pair-status" required>
    </label>
    <p class="hint" id="pair-token-hint">${copy.pairingCodeHint}</p>
    <label>${copy.deviceName}
      <input id="device-label" maxlength="64" autocomplete="off" placeholder="iPhone">
    </label>
    <button type="submit">${copy.pair}</button>
    <output class="status" id="pair-status" aria-live="polite"></output>
  </form>
</main>
<script src="/mobile-access/pair.js" defer></script>
`
}

/** Render the pairing form script with locale-owned status messages. */
export function renderPairScript(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `(() => {
  const form = document.getElementById('pair-form')
  const token = document.getElementById('pair-token')
  const label = document.getElementById('device-label')
  const status = document.getElementById('pair-status')
  const submit = form.querySelector('button[type="submit"]')
  let submitting = false
  const fragment = new URLSearchParams(location.hash.slice(1))
  const supplied = fragment.get('token')
  history.replaceState(null, '', location.pathname)
  if (supplied) token.value = supplied
  token.addEventListener('input', () => {
    token.removeAttribute('aria-invalid')
    if (!submitting) status.value = ''
  })
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (submitting) return
    const code = token.value.trim()
    token.removeAttribute('aria-invalid')
    if (/^dsh[12]\\./u.test(code) || !/^[A-Za-z0-9_-]{43}$/u.test(code)) {
      status.value = /^dsh[12]\\./u.test(code)
        ? ${JSON.stringify(copy.appKeyNotCode)} : ${JSON.stringify(copy.invalidPairingCode)}
      token.setAttribute('aria-invalid', 'true')
      token.focus()
      return
    }
    submitting = true
    submit.disabled = true
    status.value = ${JSON.stringify(copy.pairing)}
    try {
      const response = await fetch('/mobile-access/auth/pair', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: code, label: label.value || undefined }),
      })
      if (!response.ok) {
        if (token.value.trim() !== code) { status.value = ''; return }
        status.value = response.status === 401 ? ${JSON.stringify(copy.pairingExpired)}
          : response.status === 429 ? ${JSON.stringify(copy.pairingLimited)}
          : response.status === 409 ? ${JSON.stringify(copy.deviceLimit)}
          : response.status >= 500 ? ${JSON.stringify(copy.unavailable)}
          : ${JSON.stringify(copy.pairFailed)}
        if (response.status === 401) token.setAttribute('aria-invalid', 'true')
        return
      }
      location.replace('/')
    } catch {
      status.value = token.value.trim() === code ? ${JSON.stringify(copy.unavailable)} : ''
    } finally {
      submitting = false
      submit.disabled = false
    }
  })
})()
`
}

/** Render the browser reauthentication page. */
export function renderLoginPage(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${copy.reconnectTitle}</title>
<style>${SHEET_CSS}</style>
<main class="sheet">
  <div class="badge"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-4z"/><path d="M9 12l2 2 4-4"/></svg></div>
  <h1>${copy.reconnectHeading}</h1>
  <p class="sub">DSH Mobile · Apple edition</p>
  <div class="spinner" id="login-spinner"></div>
  <p class="status" id="login-progress" aria-live="polite">${copy.restoring}</p>
  <section id="login-failed" hidden>
    <p class="sub">${copy.noLongerPaired}</p>
    <a class="link" href="/mobile-access/pair">${copy.openPairing}</a>
  </section>
</main>
<script src="/mobile-access/login.js" defer></script>
`
}

/** Render the closed-pairing page (computer has not opened a pairing window). */
export function renderPairClosedPage(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${copy.pairClosedTitle}</title>
<style>${SHEET_CSS}</style>
<main class="sheet">
  <div class="badge"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16" r="0.5" fill="#fff"/></svg></div>
  <h1>${copy.pairClosedTitle}</h1>
  <p class="sub">${copy.pairClosedText}</p>
  <button onclick="location.reload()">${copy.pair}</button>
</main>
`
}

/** Render the reauthentication script with locale-owned failure text. */
export function renderLoginScript(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `(() => {
  const candidate = new URL(location.href).searchParams.get('return')
  let returnPath = '/'
  if (candidate && candidate.startsWith('/')) {
    try {
      const resolved = new URL(candidate, location.origin)
      const pathname = decodeURIComponent(resolved.pathname)
      if (resolved.origin === location.origin && pathname !== '/mobile-access'
        && !pathname.startsWith('/mobile-access/') && !pathname.includes('\\\\')) {
        returnPath = resolved.pathname + resolved.search + resolved.hash
      }
    } catch {
      // Malformed untrusted return targets keep the safe root default.
    }
  }
  fetch('/mobile-access/auth/renew', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }).then((response) => {
    if (response.ok) {
      location.replace(returnPath)
      return
    }
    document.getElementById('login-spinner').hidden = true
    document.getElementById('login-progress').hidden = true
    document.getElementById('login-failed').hidden = false
  }).catch(() => {
    document.getElementById('login-spinner').hidden = true
    document.getElementById('login-progress').textContent = ${JSON.stringify(copy.unavailable)}
  })
})()
`
}
