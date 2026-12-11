/**
 * Arma el PDF de la factura A4 a partir de sus hojas ya dibujadas (una por copia) y lo descarga. Las librerías se
 * cargan recién al usarlas, para no agrandar la carga inicial de la app.
 */
export async function downloadInvoicePdf(pages: HTMLElement[], fileName: string): Promise<void> {
  const [{ jsPDF }, { default: html2canvas }] = await Promise.all([import('jspdf'), import('html2canvas-pro')])
  const pdf = new jsPDF({ unit: 'mm', format: 'a4', compress: true })
  pdf.setProperties({ title: fileName })
  // Hoja A4 (210 × 297 mm) con 8 mm de margen, igual que al imprimir.
  const margin = 8
  const width = 210 - margin * 2
  const maxHeight = 297 - margin * 2
  for (const [index, page] of pages.entries()) {
    const canvas = await html2canvas(page, { scale: 3, backgroundColor: '#ffffff', logging: false })
    if (index > 0) pdf.addPage()
    const height = Math.min((canvas.height * width) / canvas.width, maxHeight)
    pdf.addImage(canvas.toDataURL('image/png'), 'PNG', margin, margin, width, height, undefined, 'FAST')
  }
  pdf.save(`${fileName}.pdf`)
}
