import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './ui/App'
import './ui/index.css'
import { initInstall } from './lib/install'
import { initLook } from './lib/look'

initLook()
initInstall()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
