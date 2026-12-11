import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        // Las librerías cambian poco: en archivos aparte, el navegador las conserva entre versiones.
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler|react-router)[\\/]/ },
            { name: 'vendor-supabase', test: /node_modules[\\/]@supabase[\\/]/ },
            // Las librerías del PDF de la factura A4 quedan fuera: se bajan recién al tocar «Descargar PDF».
            { name: 'vendor', test: /node_modules[\\/](?!(jspdf|html2canvas|html2canvas-pro|fflate|fast-png|iobuffer|pako|canvg|dompurify|rgbcolor|stackblur-canvas|svg-pathdata|raf|performance-now|text-segmentation|css-line-break|utrie|base64-arraybuffer|@babel[\\/]runtime|core-js)[\\/])/ },
          ],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    css: { modules: { classNameStrategy: 'non-scoped' } },
    restoreMocks: true,
    // Las pruebas de pantalla encadenan varias esperas de hasta 5 s (src/test/setup.ts):
    // el límite por prueba tiene que dejarles lugar.
    testTimeout: 20000,
  },
})
