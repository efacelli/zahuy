import { NavLink } from 'react-router'
import styles from './ProductsTabs.module.css'

/**
 * Productos y la carga de inventario son una sola sección (pedido de `efacelli`, 2026-12-07): el catálogo y, al lado,
 * la carga recorriendo las góndolas con el lector. Los movimientos de stock también se pasaron acá (2026-12-09).
 * Las pantallas siguen haciendo lo mismo que antes.
 */
export function ProductsTabs() {
  const tab = ({ isActive }: { isActive: boolean }) => (isActive ? `${styles.tab} ${styles.active}` : styles.tab)
  return (
    <nav className={styles.tabs} aria-label="Secciones de Productos">
      <NavLink to="/productos" end className={tab}>
        Catálogo
      </NavLink>
      <NavLink to="/productos/inventario" className={tab}>
        Cargar inventario
      </NavLink>
      <NavLink to="/productos/movimientos" className={tab}>
        Movimientos de stock
      </NavLink>
    </nav>
  )
}
