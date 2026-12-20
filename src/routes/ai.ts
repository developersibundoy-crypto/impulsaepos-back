import express from "express";
import connection from "../conection";
import { verifyTokenAndTenant } from "../middlewares/authMiddleware";

const router = express.Router();

// Ruta para generar predicciones y análisis estadísticos inteligentes (Auditada para Multi-Tenant)
router.get("/predicciones", verifyTokenAndTenant, async (req: any, res: any) => {
  try {
    const empresa_id = req.user.empresa_id;
    const promiseDb = connection.promise();

    // 1. Obtener ventas históricas FILTRADAS por Tenant ID
    const query = `
      SELECT 
        v.producto_id,
        p.referencia,
        p.nombre,
        p.categoria,
        p.cantidad AS stock_actual,
        p.precio_venta,
        DATE_FORMAT(f.fecha, '%Y-%m') AS mes,
        SUM(v.cantidad) AS total_vendido,
        SUM(v.cantidad * v.precio_unitario) AS ingresos_mes
      FROM ventas v
      JOIN facturas_venta f ON v.factura_id = f.id
      JOIN productos p ON v.producto_id = p.id
      WHERE f.empresa_id = ?
      GROUP BY v.producto_id, p.referencia, p.nombre, p.categoria, p.cantidad, p.precio_venta, mes
      ORDER BY mes ASC
    `;
    const [rows]: any = await promiseDb.query(query, [empresa_id]);

    // 2. Procesar y normalizar los datos por producto
    const authData: Record<string, {
      id: number;
      referencia: string;
      nombre: string;
      categoria: string;
      stock_actual: number;
      precio_unitario: number;
      historia: { mes: string; cantidad: number; ingresos: number }[];
      total_vendido: number;
      total_ingresos: number;
    }> = {};

    rows.forEach((row: any) => {
      const { producto_id, referencia, nombre, categoria, stock_actual, precio_venta, mes, total_vendido, ingresos_mes } = row;
      if (!authData[producto_id]) {
        authData[producto_id] = { 
          id: producto_id,
          referencia: referencia || "",
          nombre, 
          categoria, 
          stock_actual, 
          precio_unitario: Number(precio_venta),
          historia: [], 
          total_vendido: 0,
          total_ingresos: 0
        };
      }
      authData[producto_id].historia.push({ mes, cantidad: Number(total_vendido), ingresos: Number(ingresos_mes) });
      authData[producto_id].total_vendido += Number(total_vendido);
      authData[producto_id].total_ingresos += Number(ingresos_mes);
    });

    // 3. Resolver el último proveedor real por producto:
    //    Prioridad 1: facturas_compra (fuente oficial editable de compras con proveedor)
    //    Prioridad 2: respaldo en kardex filtrado estrictamente a 'Compra Factura:%' con proveedor válido
    //    (evita 'S/P', 'Anulación Separado: ...' y 'Registro rápido desde POS (Venta Rápida)')
    const normalizarProveedorValido = (valor: unknown): string | null => {
      const limpio = String(valor ?? "").trim();
      if (!limpio) return null;
      const upper = limpio.toUpperCase();
      if (["S/P", "S/N", "N/A", "SIN PROVEEDOR", "NINGUNO", "DESCONOCIDO", "-"].includes(upper)) {
        return null;
      }
      return limpio;
    };

    const providerMap: Record<number, string> = {};
    const productosPorRef = new Map<string, number>();
    const productosPorNombre = new Map<string, number>();

    Object.values(authData).forEach((p) => {
      const refKey = String(p.referencia || "").trim().toLowerCase();
      const nomKey = String(p.nombre || "").trim().toLowerCase();
      if (refKey) productosPorRef.set(refKey, p.id);
      if (nomKey) productosPorNombre.set(nomKey, p.id);
    });

    // 3a. Fuente principal: facturas_compra ordenadas de más reciente a más antigua
    const [facturasCompraRows]: any = await promiseDb.query(
      `SELECT proveedor, datos_json
       FROM facturas_compra
       WHERE empresa_id = ?
         AND proveedor IS NOT NULL
         AND TRIM(proveedor) != ''
       ORDER BY fecha DESC, id DESC`,
      [empresa_id]
    );

    for (const fac of facturasCompraRows || []) {
      const proveedorValido = normalizarProveedorValido(fac.proveedor);
      if (!proveedorValido) continue;

      let items: any[] = [];
      try {
        items = typeof fac.datos_json === "string" ? JSON.parse(fac.datos_json) : fac.datos_json;
      } catch {
        items = [];
      }
      if (!Array.isArray(items)) continue;

      for (const item of items) {
        const itemId = item?.id !== undefined && item?.id !== null ? Number(item.id) : 0;
        const itemRef = item?.referencia ? String(item.referencia).trim().toLowerCase() : "";
        const itemNom = item?.nombre ? String(item.nombre).trim().toLowerCase() : "";

        let matchedProdId: number | undefined;
        if (itemId > 0 && authData[itemId]) {
          matchedProdId = itemId;
        } else if (itemRef && productosPorRef.has(itemRef)) {
          matchedProdId = productosPorRef.get(itemRef);
        } else if (itemNom && productosPorNombre.has(itemNom)) {
          matchedProdId = productosPorNombre.get(itemNom);
        }

        if (matchedProdId && !providerMap[matchedProdId]) {
          providerMap[matchedProdId] = proveedorValido;
        }
      }
    }

    // 3b. Respaldo en kardex solo para productos que no quedaron resueltos desde facturas_compra
    const [auditProviders]: any = await promiseDb.query(
      `SELECT producto_id, motivo
       FROM kardex
       WHERE empresa_id = ?
         AND tipo_movimiento IN ('ENTRADA', 'COMPRA_SERVICIO')
         AND motivo LIKE 'Compra Factura:%'
       ORDER BY id DESC`,
      [empresa_id]
    );

    for (const ap of auditProviders || []) {
      if (providerMap[ap.producto_id]) continue;
      const extraido = String(ap.motivo || "").replace(/^Compra Factura:\s*/i, "");
      const proveedorValido = normalizarProveedorValido(extraido);
      if (proveedorValido) {
        providerMap[ap.producto_id] = proveedorValido;
      }
    }

    // 4. Motor de Inteligencia Empresarial - Análisis Estratégico
    const recomendaciones = [];
    const graficaMensual: Record<string, { mes: string; real: number; proyectado?: number }> = {};
    const totalVentasGlobal = Object.values(authData).reduce((acc, p) => acc + p.total_vendido, 0);

    // Clasificación ABC (Pareto) - Ordenar por volumen de ventas
    const sortedProducts = Object.values(authData).sort((a, b) => b.total_vendido - a.total_vendido);

    sortedProducts.forEach((prod, index) => {
      // Sumar al gráfico macro
      prod.historia.forEach(h => {
        if (!graficaMensual[h.mes]) graficaMensual[h.mes] = { mes: h.mes, real: 0 };
        graficaMensual[h.mes].real += h.cantidad;
      });

      // Algoritmo de Tendencia Predictiva (Weighted Moving Average + Linear Drift)
      let prediccion_unidades = 0;
      if (prod.historia.length >= 2) {
        const ult = prod.historia[prod.historia.length - 1].cantidad;
        const penult = prod.historia[prod.historia.length - 2].cantidad;
        const tendencia = ult - penult;
        const avg = prod.total_vendido / prod.historia.length;
        
        // Ponderación dinámica: 50% último mes, 30% promedio, 20% inercia de crecimiento
        prediccion_unidades = Math.round((ult * 0.5) + (avg * 0.3) + (tendencia * 0.2) + (ult * 0.05));
      } else if (prod.historia.length === 1) {
        prediccion_unidades = Math.round(prod.historia[0].cantidad * 1.10); // Crecimiento debut 10%
      }
      if (prediccion_unidades < 0) prediccion_unidades = 0;

      // Análisis de Categoría ABC
      const percentile = (index + 1) / sortedProducts.length;
      let clase = "C (Baja Rotación)";
      if (percentile <= 0.2) clase = "A (Producto Estrella)";
      else if (percentile <= 0.5) clase = "B (Moderado)";

      // Cálculo de Brecha y Estado
      let sugerencia = prediccion_unidades - prod.stock_actual;
      let status = "✅ BALANCEADO";
      let impacto_economico = prediccion_unidades * prod.precio_unitario;

      if (sugerencia > 0) {
        status = "⚠️ REABASTECER";
      } else {
        sugerencia = 0;
        if (prod.stock_actual > prediccion_unidades * 3 && prod.total_vendido > 0) {
          status = "🧊 EXCESO DE STOCK";
        } else if (prod.total_vendido === 0) {
          status = "💀 PRODUCTO MUERTO";
        }
      }

      recomendaciones.push({
        id: prod.id,
        nombre: prod.nombre,
        categoria: prod.categoria,
        clase_abc: clase,
        stock_disponible: prod.stock_actual,
        vendido_total: prod.total_vendido,
        proyeccion_demanda: prediccion_unidades,
        faltante: sugerencia,
        oportunidad_venta_usd: impacto_economico,
        proveedor_sugerido: providerMap[prod.id] || "No registra compras previas",
        status: status
      });
    });

    // 5. Proyección Visual para el Frontend
    let dataGrafica = Object.values(graficaMensual).sort((a, b) => a.mes.localeCompare(b.mes));
    const totalProyectado = recomendaciones.reduce((acc, curr) => acc + curr.proyeccion_demanda, 0);

    if (dataGrafica.length > 0) {
      dataGrafica[dataGrafica.length - 1].proyectado = dataGrafica[dataGrafica.length - 1].real;
      const lastMonth = dataGrafica[dataGrafica.length - 1].mes;
      const [year, month] = lastMonth.split('-').map(Number);
      const d = new Date(year, month, 1); // El mes en JS es 0-indexed, así que month (que es el siguiente número real) ya es el siguiente mes.
      
      const nextMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')} (Predicción)`;

      dataGrafica.push({
        mes: nextMonth,
        real: 0,
        proyectado: totalProyectado
      });
    }

    res.json({
      resumenEjecutivo: {
        totalEmpresa: empresa_id,
        productosAnalizados: recomendaciones.length,
        potencialIngresosProximoMes: recomendaciones.reduce((acc, c) => acc + c.oportunidad_venta_usd, 0)
      },
      tendenciaGeneral: dataGrafica,
      analisisInteligente: recomendaciones.sort((a, b) => {
          if (a.clase_abc[0] !== b.clase_abc[0]) return a.clase_abc.localeCompare(b.clase_abc);
          return b.proyeccion_demanda - a.proyeccion_demanda;
      })
    });

  } catch (err) {
    console.error("Critical Failure in AI Engine:", err);
    res.status(500).json({ error: "Error procesando modelos de inteligencia multi-tenant." });
  }
});

// Endpoint en AI para alertas de vencimiento con umbral de días dinámico y configurable
router.get("/proximos-vencer", verifyTokenAndTenant, async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const promiseDb = connection.promise();

  try {
    let diasLimite = 30;

    if (req.query.dias) {
      const parsed = parseInt(req.query.dias as string, 10);
      if (!isNaN(parsed) && parsed > 0) {
        diasLimite = parsed;
      }
    } else {
      try {
        const [configRows]: any = await promiseDb.query(
          "SELECT dias_alerta_vencimiento FROM empresa_config WHERE empresa_id = ?",
          [empresa_id]
        );
        if (configRows && configRows.length > 0 && configRows[0].dias_alerta_vencimiento) {
          diasLimite = Number(configRows[0].dias_alerta_vencimiento);
        }
      } catch (cfgErr) {
        // En caso de que la columna aún no exista o tabla vacía
      }
    }

    const query = `
      SELECT id, nombre, referencia, categoria, cantidad, fecha_vencimiento,
             DATEDIFF(fecha_vencimiento, CURDATE()) as dias_faltantes
      FROM productos
      WHERE empresa_id = ? 
        AND fecha_vencimiento IS NOT NULL 
        AND fecha_vencimiento >= CURDATE()
        AND fecha_vencimiento <= DATE_ADD(CURDATE(), INTERVAL ? DAY)
      ORDER BY fecha_vencimiento ASC
    `;

    const [results]: any = await promiseDb.query(query, [empresa_id, diasLimite]);
    res.json(results);
  } catch (err) {
    console.error("Error fetching near expiry products in AI:", err);
    res.status(500).json({ error: "Error al obtener productos por vencer" });
  }
});

// Obtener la configuración de días de alerta de la empresa
router.get("/config-vencimiento", verifyTokenAndTenant, async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const promiseDb = connection.promise();
  try {
    const [rows]: any = await promiseDb.query(
      "SELECT dias_alerta_vencimiento FROM empresa_config WHERE empresa_id = ?",
      [empresa_id]
    );
    const dias = (rows && rows.length > 0 && rows[0].dias_alerta_vencimiento) ? Number(rows[0].dias_alerta_vencimiento) : 30;
    res.json({ dias_alerta_vencimiento: dias });
  } catch (err) {
    res.json({ dias_alerta_vencimiento: 30 });
  }
});

// Guardar los días de alerta fijados manualmente por el administrador
router.post("/config-vencimiento", verifyTokenAndTenant, async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const promiseDb = connection.promise();
  const dias = parseInt(req.body.dias, 10);
  if (isNaN(dias) || dias <= 0) {
    return res.status(400).json({ error: "El número de días debe ser mayor a 0" });
  }

  try {
    try {
      await promiseDb.query("ALTER TABLE empresa_config ADD COLUMN dias_alerta_vencimiento INT DEFAULT 30");
    } catch (colErr: any) {
      // Ignorar si ya existe
    }

    await promiseDb.query(
      "UPDATE empresa_config SET dias_alerta_vencimiento = ? WHERE empresa_id = ?",
      [dias, empresa_id]
    );
    res.json({ success: true, dias_alerta_vencimiento: dias, message: "Días de alerta guardados correctamente" });
  } catch (err: any) {
    console.error("Error guardando dias_alerta_vencimiento:", err);
    res.status(500).json({ error: "Error al guardar configuración de vencimiento" });
  }
});

export default router;
