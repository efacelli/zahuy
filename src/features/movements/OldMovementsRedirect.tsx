import { Navigate, useLocation } from 'react-router'

/** La dirección vieja /movimientos (y sus filtros, ?tipo=…) lleva a la pestaña de Productos (2026-12-09). */
export function OldMovementsRedirect() {
  return <Navigate to={`/productos/movimientos${useLocation().search}`} replace />
}
