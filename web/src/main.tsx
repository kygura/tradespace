import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './ui/App'
import './ui/index.css'
import { initTheme } from './ui/themes/registry'

initTheme()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
