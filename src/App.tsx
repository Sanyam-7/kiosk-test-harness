import { useState, useEffect, lazy, Suspense } from 'react'
import { ENV_CONFIGS, getActiveEnv, type EnvKey } from './config'
import { setLogCallback } from './api'
import type { RequestLog } from './types'
import KioskScreen from './components/Kiosk/KioskScreen'
import './App.css'

// The Admin tab is only for staff: load it when it's opened, not with the kiosk
const AdminPanel = lazy(() => import('./components/Admin/AdminPanel'))

export default function App() {
  const [tab, setTab] = useState<'kiosk' | 'admin'>('kiosk')
  const [logs, setLogs] = useState<RequestLog[]>([])
  const [activeEnv, setActiveEnv] = useState<EnvKey>(getActiveEnv())

  setLogCallback(log => setLogs(prev => [log, ...prev].slice(0, 200)))

  // Brand colour theme for the kiosk (staff can switch it here to compare)
  const [theme, setTheme] = useState(() => {
    const t = localStorage.getItem('kiosk_theme')
    return t && ['ocean', 'mint', 'lavender'].includes(t) ? t : 'ocean'
  })
  useEffect(() => {
    document.documentElement.dataset.kioskTheme = theme
    localStorage.setItem('kiosk_theme', theme)
  }, [theme])

  function handleEnvChange(env: EnvKey) {
    localStorage.setItem('harness_env', env)
    setActiveEnv(env)
    // Reset session so new env starts fresh
    localStorage.removeItem('api_harness_session')
    window.location.reload()
  }

  return (
    <div className="app">
      <header className="banner">
        <div className="banner-brand">
          <div className="banner-logo">C</div>
          <span className="banner-title">API Channel Harness</span>
          <select
            className="env-selector"
            value={activeEnv}
            onChange={e => handleEnvChange(e.target.value as EnvKey)}
          >
            {(Object.keys(ENV_CONFIGS) as EnvKey[]).map(key => (
              <option key={key} value={key}>{ENV_CONFIGS[key].label}</option>
            ))}
          </select>
          <select
            className="env-selector"
            value={theme}
            onChange={e => setTheme(e.target.value)}
            aria-label="Kiosk colour theme"
            title="Kiosk colour theme"
          >
            <option value="ocean">Theme: Ocean</option>
            <option value="mint">Theme: Mint</option>
            <option value="lavender">Theme: Lavender</option>
          </select>
        </div>
        <nav>
          <button className={tab === 'kiosk' ? 'active' : ''} onClick={() => setTab('kiosk')}>
            Kiosk
          </button>
          <button className={tab === 'admin' ? 'active' : ''} onClick={() => setTab('admin')}>
            Admin
          </button>
        </nav>
      </header>
      <main>
        {tab === 'kiosk' && <KioskScreen logs={logs} />}
        {tab === 'admin' && <Suspense fallback={null}><AdminPanel /></Suspense>}
      </main>
    </div>
  )
}
