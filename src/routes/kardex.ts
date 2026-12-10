import express from "express";
import connection from "../conection";
import { verifyTokenAndTenant } from "../middlewares/authMiddleware";

const router = express.Router();

// Middleware de seguridad obligatorio
router.use(verifyTokenAndTenant);

// Obtener Kardex filtrado por Tenant con Paginación y Búsqueda
router.get("/", (req: any, res: any) => {
  const { productoId, startDate, endDate, tipo, search = '', page = 1, limit = 50 } = req.query;
  const empresa_id = req.user.empresa_id;
  const offset = (parseInt(page as string) - 1) * parseInt(limit as string);

  let baseQuery = `
    SELECT 
      k.*, 
      IFNULL(p.nombre, '(PRODUCTO ELIMINADO)') as producto_nombre, 
      IFNULL(p.referencia, k.referencia) as codigo_barras
    FROM kardex k
    LEFT JOIN productos p ON k.producto_id = p.id
    WHERE k.empresa_id = ?
  `;

  let countQuery = `
    SELECT COUNT(*) as total 
    FROM kardex k
    LEFT JOIN productos p ON k.producto_id = p.id
    WHERE k.empresa_id = ?
  `;

  const params: any[] = [empresa_id];

  if (productoId) {
    baseQuery += " AND k.producto_id = ?";
    countQuery += " AND k.producto_id = ?";
    params.push(productoId);
  }
  if (startDate) {
    baseQuery += " AND k.fecha >= ?";
    countQuery += " AND k.fecha >= ?";
    params.push(startDate);
  }
  if (endDate) {
    baseQuery += " AND k.fecha <= ?";
    countQuery += " AND k.fecha <= ?";
    params.push(`${endDate} 23:59:59`);
  }
  if (tipo) {
    baseQuery += " AND k.tipo_movimiento = ?";
    countQuery += " AND k.tipo_movimiento = ?";
    params.push(tipo);
  }
  if (search) {
    const searchClause = " AND (p.nombre LIKE ? OR p.referencia LIKE ? OR k.referencia LIKE ?)";
    baseQuery += searchClause;
    countQuery += searchClause;
    const searchParam = `%${search}%`;
    params.push(searchParam, searchParam, searchParam);
  }

  baseQuery += " ORDER BY k.fecha DESC LIMIT ? OFFSET ?";
  const queryParams = [...params, parseInt(limit as string), offset];

  connection.query(countQuery, params, (countErr: any, countRes: any) => {
    if (countErr) return res.status(500).json({ error: countErr.message });
    const total = countRes[0].total;

    connection.query(baseQuery, queryParams, (err: any, results: any) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({
        data: results,
        total,
        page: parseInt(page as string),
        last_page: Math.ceil(total / parseInt(limit as string))
      });
    });
  });
});

// Auditoría detallada por producto (existencias, ventas, fechas, precios, saldo y vendedor)
router.get("/auditoria-producto/:productoId", async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const productoId = parseInt(req.params.productoId, 10);
  const { startDate, endDate } = req.query;

  if (!productoId || isNaN(productoId)) {
    return res.status(400).json({ error: "ID de producto inválido" });
  }

  try {
    const promisePool = connection.promise();

    // 1. Información actual del producto
    const [prodRows]: any = await promisePool.query(
      `SELECT id, referencia, nombre, categoria, cantidad, precio_compra, precio_venta, es_servicio
       FROM productos
       WHERE id = ? AND empresa_id = ?
       LIMIT 1`,
      [productoId, empresa_id]
    );

    if (!prodRows || prodRows.length === 0) {
      return res.status(404).json({ error: "Producto no encontrado en tu inventario" });
    }
    const producto = prodRows[0];

    // 2. Historial completo de ventas del producto (POS + Electrónica) con LEFT JOIN cajeros/clientes
    let fechaWherePos = "";
    let fechaWhereElec = "";
    const ventasParams: any[] = [empresa_id, productoId];

    if (startDate) {
      fechaWherePos += " AND f.fecha >= ?";
      ventasParams.push(`${startDate} 00:00:00`);
    }
    if (endDate) {
      fechaWherePos += " AND f.fecha <= ?";
      ventasParams.push(`${endDate} 23:59:59`);
    }

    ventasParams.push(empresa_id, productoId);
    if (startDate) {
      fechaWhereElec += " AND fe.fecha_emision >= ?";
      ventasParams.push(`${startDate} 00:00:00`);
    }
    if (endDate) {
      fechaWhereElec += " AND fe.fecha_emision <= ?";
      ventasParams.push(`${endDate} 23:59:59`);
    }

    const queryVentasProducto = `
      SELECT * FROM (
        SELECT
          v.id AS venta_id,
          f.id AS factura_id,
          'POS' AS tipo_factura,
          NULL AS prefijo,
          NULL AS consecutivo,
          f.fecha AS fecha,
          v.cantidad AS cantidad,
          v.precio_unitario AS precio_unitario,
          (v.cantidad * v.precio_unitario) AS subtotal,
          f.metodo_pago AS metodo_pago,
          COALESCE(c.nombre, 'Sin vendedor asignado') AS vendedor,
          IF(f.cliente_id = 1, 'Cliente Mostrador', COALESCE(cl.nombre, 'Cliente General')) AS cliente
        FROM ventas v
        JOIN facturas_venta f ON v.factura_id = f.id
        LEFT JOIN cajeros c ON f.cajero_id = c.id
        LEFT JOIN clientes cl ON f.cliente_id = cl.id
        WHERE f.empresa_id = ? AND v.producto_id = ? ${fechaWherePos}

        UNION ALL

        SELECT
          ve.id AS venta_id,
          fe.id AS factura_id,
          'ELECTRONICA' AS tipo_factura,
          fe.prefijo AS prefijo,
          fe.consecutivo AS consecutivo,
          fe.fecha_emision AS fecha,
          ve.cantidad AS cantidad,
          ve.precio_unitario AS precio_unitario,
          (ve.cantidad * ve.precio_unitario) AS subtotal,
          fe.metodo_pago AS metodo_pago,
          COALESCE(c.nombre, 'Sin vendedor asignado') AS vendedor,
          IF(fe.cliente_id = 1, 'Cliente Mostrador', COALESCE(cl.nombre, 'Cliente General')) AS cliente
        FROM ventas_electronicas ve
        JOIN facturas_electronicas fe ON ve.factura_electronica_id = fe.id
        LEFT JOIN cajeros c ON fe.cajero_id = c.id
        LEFT JOIN clientes cl ON fe.cliente_id = cl.id
        WHERE fe.empresa_id = ? AND ve.producto_id = ? ${fechaWhereElec}
      ) AS historial
      ORDER BY fecha DESC, factura_id DESC
    `;

    // 3. Total de entradas registradas en Kardex (histórico)
    const queryEntradasKardex = `
      SELECT COALESCE(SUM(ABS(cantidad_modificada)), 0) AS total_ingresado
      FROM kardex
      WHERE empresa_id = ? AND producto_id = ? AND tipo_movimiento IN ('ENTRADA', 'ENTRADA_LOTE', 'ENTRADA_BORRADOR')
    `;

    // 4. Unidades apartadas en separados pendientes
    const querySeparadosPendientes = `
      SELECT detalles_json
      FROM separados
      WHERE empresa_id = ? AND estado = 'Pendiente'
    `;

    const [[ventasRows], [entradasRows], [separadosRows]]: any = await Promise.all([
      promisePool.query(queryVentasProducto, ventasParams),
      promisePool.query(queryEntradasKardex, [empresa_id, productoId]),
      promisePool.query(querySeparadosPendientes, [empresa_id]),
    ]);

    let apartadosPendientes = 0;
    for (const sep of separadosRows || []) {
      let detalles: any[] = [];
      try {
        detalles = typeof sep.detalles_json === "string" ? JSON.parse(sep.detalles_json) : (sep.detalles_json || []);
      } catch {
        detalles = [];
      }
      if (Array.isArray(detalles)) {
        for (const it of detalles) {
          if (Number(it.id) === productoId) {
            apartadosPendientes += Number(it.qty ?? it.cantidad ?? 0) || 0;
          }
        }
      }
    }

    const ventasLista = Array.isArray(ventasRows) ? ventasRows : [];
    const preciosMap = new Map<number, { precio_unitario: number; cantidad: number; subtotal: number; operaciones: number }>();
    const vendedoresMap = new Map<string, { vendedor: string; cantidad: number; subtotal: number; operaciones: number }>();

    let totalVendido = 0;
    let totalRecaudado = 0;
    let precioMin: number | null = null;
    let precioMax: number | null = null;

    for (const row of ventasLista) {
      const cant = Number(row.cantidad) || 0;
      const precio = Math.round((Number(row.precio_unitario) || 0) * 100) / 100;
      const subtotal = Math.round((Number(row.subtotal) || cant * precio) * 100) / 100;
      const vend = String(row.vendedor || "Sin vendedor asignado");

      totalVendido += cant;
      totalRecaudado = Math.round((totalRecaudado + subtotal) * 100) / 100;

      if (precioMin === null || precio < precioMin) precioMin = precio;
      if (precioMax === null || precio > precioMax) precioMax = precio;

      const prevP = preciosMap.get(precio);
      if (prevP) {
        prevP.cantidad += cant;
        prevP.subtotal = Math.round((prevP.subtotal + subtotal) * 100) / 100;
        prevP.operaciones += 1;
      } else {
        preciosMap.set(precio, { precio_unitario: precio, cantidad: cant, subtotal, operaciones: 1 });
      }

      const prevV = vendedoresMap.get(vend);
      if (prevV) {
        prevV.cantidad += cant;
        prevV.subtotal = Math.round((prevV.subtotal + subtotal) * 100) / 100;
        prevV.operaciones += 1;
      } else {
        vendedoresMap.set(vend, { vendedor: vend, cantidad: cant, subtotal, operaciones: 1 });
      }
    }

    const stockActual = Number(producto.cantidad) || 0;
    const totalIngresadoKardex = Number(entradasRows?.[0]?.total_ingresado) || 0;
    const totalExistenciaHistorica = stockActual + totalVendido + apartadosPendientes;

    res.json({
      producto: {
        id: producto.id,
        referencia: producto.referencia || "",
        nombre: producto.nombre,
        categoria: producto.categoria || "General",
        es_servicio: Boolean(producto.es_servicio),
        precio_compra: Number(producto.precio_compra) || 0,
        precio_venta: Number(producto.precio_venta) || 0,
        stock_actual: stockActual,
      },
      resumen: {
        stock_actual: stockActual,
        apartados_pendientes: apartadosPendientes,
        total_vendido: totalVendido,
        total_operaciones_venta: ventasLista.length,
        total_recaudado: totalRecaudado,
        total_ingresado_kardex: totalIngresadoKardex,
        total_existencia_historica: totalExistenciaHistorica,
        precio_minimo: precioMin,
        precio_maximo: precioMax,
        precio_promedio: totalVendido > 0 ? Math.round((totalRecaudado / totalVendido) * 100) / 100 : 0,
      },
      resumen_precios: Array.from(preciosMap.values()).sort((a, b) => b.cantidad - a.cantidad),
      resumen_vendedores: Array.from(vendedoresMap.values()).sort((a, b) => b.cantidad - a.cantidad),
      ventas: ventasLista,
    });
  } catch (err: any) {
    console.error("Error en auditoría de producto Kardex:", err);
    res.status(500).json({ error: "Error consultando auditoría del producto: " + err.message });
  }
});

export default router;
