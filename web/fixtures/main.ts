// The fixtures entry (vite.fixtures.config.ts): puts the made-up server in place, then starts the real app.
import { install } from './install'

install()
void (new URLSearchParams(location.search).has('parts') ? import('./parts') : import('../src/main'))
