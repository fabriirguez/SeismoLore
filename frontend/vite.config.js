import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Puerto fijo de SeismoLore. Fuera del rango de WorldLore (3001 / 5173 / 5174).
    // strictPort: true para que falle ruidosamente si está ocupado en lugar de
    // saltar a otro puerto y arriesgar pisar otro proyecto del usuario.
    port: 5180,
    strictPort: true,
    host: '127.0.0.1',
  },
})
