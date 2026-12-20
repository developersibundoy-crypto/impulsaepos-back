import express from "express";
import connection from "../conection";
import { verifyTokenAndTenant, verifyPermission } from "../middlewares/authMiddleware";

const router = express.Router();

// Todas las rutas de productos requieren autenticación y Tenant
router.use(verifyTokenAndTenant);

// Actualizar un producto existente - Requiere permiso de inventario
router.put("/:id", verifyPermission("inventario"), async (req: any, res: any) => {
  const { empresa_id, role, username } = req.user;
  const productoId = req.params.id;
  const { referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje, fecha_vencimiento } = req.body;

  const isSuper = role === 'superadmin';
  const promiseDb = connection.promise();
  const conn = await promiseDb.getConnection();

  try {
    await conn.beginTransaction();

    // 1. Obtener estado actual para comparar stock
    const [oldData]: any = await conn.query("SELECT cantidad FROM productos WHERE id = ? FOR UPDATE", [productoId]);
    if (oldData.length === 0) throw new Error("Producto no encontrado");
    const stock_antes = oldData[0].cantidad;

    const finalCantidad = es_servicio ? 0 : cantidad;

    const iva_porcentaje = parseFloat(req.body.iva_porcentaje) || 0;
    
    // 2. Ejecutar Update
    const query = isSuper
      ? `UPDATE productos SET referencia = ?, nombre = ?, categoria = ?, cantidad = ?, precio_compra = ?, porcentaje_ganancia = ?, precio_venta = ?, es_servicio = ?, permitir_venta_negativa = ?, iva_porcentaje = ?, fecha_vencimiento = ? WHERE id = ?`
      : `UPDATE productos SET referencia = ?, nombre = ?, categoria = ?, cantidad = ?, precio_compra = ?, porcentaje_ganancia = ?, precio_venta = ?, es_servicio = ?, permitir_venta_negativa = ?, iva_porcentaje = ?, fecha_vencimiento = ? WHERE id = ? AND empresa_id = ?`;

    const params = [
      referencia || '', 
      nombre, 
      categoria, 
      finalCantidad, 
      precio_compra, 
      porcentaje_ganancia, 
      precio_venta, 
      es_servicio ? 1 : 0, 
      permitir_venta_negativa !== undefined ? (permitir_venta_negativa ? 1 : 0) : 1,
      iva_porcentaje > 1000 ? 0 : iva_porcentaje, // Clamp safety
      fecha_vencimiento || null,
      productoId
    ];
    if (!isSuper) params.push(empresa_id);

    await conn.query(query, params);

    // 3. Si la cantidad cambió manualmente y NO es un servicio, registrar en Kardex
    if (!es_servicio && parseInt(cantidad) !== stock_antes) {
      const diferencia = parseInt(cantidad) - stock_antes;
      await conn.query(
        "INSERT INTO kardex (producto_id, empresa_id, tipo_movimiento, cantidad_antes, cantidad_modificada, cantidad_despues, motivo, usuario_nombre) VALUES (?, ?, 'AJUSTE', ?, ?, ?, ?, ?)",
        [productoId, empresa_id, stock_antes, Math.abs(diferencia), cantidad, 'Edición manual de producto', username || 'Usuario']
      );
    }

    await conn.commit();
    
    // Notificar por Socket.io en tiempo real
    if (req.io) {
       req.io.to(`empresa_${empresa_id}`).emit('product_updated', {
          id: productoId,
          referencia,
          nombre,
          precio_venta,
          precio_compra,
          iva_porcentaje: req.body.iva_porcentaje || 0,
          cantidad: finalCantidad
       });
    }

    res.json({ success: true, message: "Producto actualizado correctamente" });
  } catch (err: any) {
    await conn.rollback();
    console.error("Error al actualizar producto:", err);
    res.status(500).json({ error: err.message || "No se pudo actualizar el producto" });
  } finally {
    conn.release();
  }
});

// Eliminar un producto - Requiere permiso de inventario
router.delete("/:id", verifyPermission("inventario"), async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const productoId = req.params.id;
  const { motivo, usuario_nombre } = req.body;

  if (!motivo || !usuario_nombre) {
    return res.status(400).json({ error: "El motivo y el nombre de quien elimina son obligatorios para el Kardex." });
  }

  const promiseDb = connection.promise();
  const conn = await promiseDb.getConnection();

  try {
    await conn.beginTransaction();

    // 1. Obtener datos antes de borrar para el historial
    const [results]: any = await conn.query(
      "SELECT nombre, cantidad, referencia FROM productos WHERE id = ? AND empresa_id = ? FOR UPDATE", 
      [productoId, empresa_id]
    );

    if (results.length === 0) throw new Error("Producto no encontrado o no pertenece a tu empresa");

    const { nombre, cantidad, referencia: refOriginal } = results[0];

    // 2. Registrar en Kardex la eliminación
    await conn.query(
      "INSERT INTO kardex (producto_id, empresa_id, tipo_movimiento, cantidad_antes, cantidad_modificada, cantidad_despues, motivo, usuario_nombre, referencia) VALUES (?, ?, 'ELIMINACIÓN', ?, ?, 0, ?, ?, ?)",
      [productoId, empresa_id, cantidad, cantidad, `ELIMINACIÓN: [${nombre}] - ${motivo}`, usuario_nombre, refOriginal || 'S/REF']
    );

    // 3. Proceder con el borrado físico
    await conn.query("DELETE FROM productos WHERE id = ? AND empresa_id = ?", [productoId, empresa_id]);

    await conn.commit();
    res.json({ success: true, message: `Producto ${nombre} eliminado y registrado en Kardex.` });
  } catch (err: any) {
    await conn.rollback();
    console.error("Error al eliminar producto:", err);
    res.status(500).json({ error: err.message || "No se pudo eliminar el producto físicamente" });
  } finally {
    conn.release();
  }
});

router.get("/", (req: any, res: any) => {
  let queryEmpresaId = req.user.empresa_id;
  const { tipo, page = 1, limit = 50, search = '', categoria = '' } = req.query;
  const offset = (parseInt(page as string) - 1) * parseInt(limit as string);

  let baseQuery = "SELECT * FROM productos WHERE empresa_id = ?";
  let countQuery = "SELECT COUNT(*) as total FROM productos WHERE empresa_id = ?";
  const params: any[] = [queryEmpresaId];

  if (req.user.role === 'superadmin' && !req.query.empresa_id) {
    baseQuery = "SELECT * FROM productos WHERE 1=1";
    countQuery = "SELECT COUNT(*) as total FROM productos WHERE 1=1";
    params.pop();
  }

  if (tipo === 'servicio') {
    const clause = (baseQuery.includes('WHERE') ? " AND " : " WHERE ") + "es_servicio = 1";
    baseQuery += clause;
    countQuery += clause;
  } else if (tipo === 'producto') {
    const clause = (baseQuery.includes('WHERE') ? " AND " : " WHERE ") + "es_servicio = 0";
    baseQuery += clause;
    countQuery += clause;
  }

  if (categoria) {
    const categoryClause = " AND categoria = ?";
    baseQuery += categoryClause;
    countQuery += categoryClause;
    params.push(categoria);
  }

  if (search) {
    const searchClause = " AND (nombre LIKE ? OR referencia LIKE ?)";
    baseQuery += searchClause;
    countQuery += searchClause;
    const searchParam = `%${search}%`;
    params.push(searchParam, searchParam);
  }

  baseQuery += " ORDER BY id DESC LIMIT ? OFFSET ?";
  const queryParams = [...params, parseInt(limit as string), offset];

  connection.query(countQuery, params, (countErr: any, countRes: any) => {
    if (countErr) {
      console.error("Error counting products:", countErr);
      return res.status(500).json({ error: "Error counting products" });
    }
    const total = countRes[0].total;

    connection.query(baseQuery, queryParams, (err: any, results: any) => {
      if (err) {
        console.error("Error obtaining products:", err);
        return res.status(500).json({ error: "Error obtaining products" });
      }
      res.json({
        data: results,
        total,
        page: parseInt(page as string),
        last_page: Math.ceil(total / parseInt(limit as string))
      });
    });
  });
});

// Buscar producto por su código de barras (referencia)
router.get("/buscar/:referencia", (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const { referencia } = req.params;
  connection.query(
    "SELECT * FROM productos WHERE empresa_id = ? AND referencia = ? LIMIT 1", 
    [empresa_id, referencia], 
    (err: any, results: any[]) => {
      if (err) {
        console.error("Error al buscar el producto:", err);
        return res.status(500).json({ error: "Error en el servidor" });
      }
      if (results.length > 0) {
        res.json(results[0]);
      } else {
        res.status(404).json({ message: "Producto no encontrado en tu inventario" });
      }
    }
  );
});

// Guardado de un producto individual - Requiere permiso de ingreso
router.post("/", verifyPermission("ingreso"), (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const { referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje, fecha_vencimiento } = req.body;
  
  const query = `
    INSERT INTO productos (empresa_id, referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje, fecha_vencimiento) 
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  
    const finalCantidad = es_servicio ? 0 : (cantidad || 0);

    connection.query(
    query, 
    [
      empresa_id, 
      referencia || '', 
      nombre, 
      categoria, 
      finalCantidad, 
      precio_compra, 
      porcentaje_ganancia, 
      precio_venta, 
      es_servicio ? 1 : 0, 
      permitir_venta_negativa !== undefined ? (permitir_venta_negativa ? 1 : 0) : 1,
      parseFloat(req.body.iva_porcentaje) || 0,
      req.body.fecha_vencimiento || null
    ], 
    (err: any, results: any) => {
      if (err) {
        console.error("Error al insertar producto:", err);
        return res.status(500).json({ error: "Error insertando producto" });
      }
      const newId = results.insertId;

      // Registro automático en Kardex (ENTRADA inicial) solo si NO es servicio y tiene cantidad
      if (!es_servicio && finalCantidad > 0) {
        connection.query(
          "INSERT INTO kardex (producto_id, empresa_id, tipo_movimiento, cantidad_antes, cantidad_modificada, cantidad_despues, motivo, usuario_nombre) VALUES (?, ?, 'ENTRADA', 0, ?, ?, 'Registro inicial de producto', ?)",
          [newId, empresa_id, finalCantidad, finalCantidad, req.user.username || 'Admin'],
          (errK) => { if (errK) console.error("Kardex Init Error:", errK); }
        );
      }

      // Notificar a todos los dispositivos de la empresa
      if (req.io) {
        req.io.to(`empresa_${empresa_id}`).emit('product_updated', {
          id: newId,
          referencia: referencia || '',
          nombre,
          categoria,
          precio_venta,
          precio_compra,
          iva_porcentaje: req.body.iva_porcentaje || 0,
          cantidad: finalCantidad
        });
      }

      res.status(201).json({ id: newId, empresa_id, referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta });
    }
  );
});

// Guardado en Lote (Batch) - Requiere permiso de ingreso
router.post("/batch", verifyPermission("ingreso"), async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const productosData = req.body; 
  
  if (!Array.isArray(productosData) || productosData.length === 0) {
    return res.status(400).json({ error: "No se proporcionaron productos válidos." });
  }

  const promiseDb = connection.promise();
  const conn = await promiseDb.getConnection();

  try {
    await conn.beginTransaction();

    for (const p of productosData) {
      let finalId: number;
      let stockAntes = 0;
      const isServicio = !!p.es_servicio;
      const cantIn = isServicio ? 0 : (p.cantidad || 0);

      if (p.referencia && p.referencia.trim() !== '') {
        const [existing]: any = await conn.query("SELECT id, cantidad FROM productos WHERE empresa_id = ? AND referencia = ? FOR UPDATE", [empresa_id, p.referencia]);
        
        if (existing.length > 0) {
          finalId = existing[0].id;
          stockAntes = existing[0].cantidad;
          const qUpdate = isServicio 
            ? "UPDATE productos SET precio_compra = ?, precio_venta = ?, porcentaje_ganancia = ?, es_servicio = 1, permitir_venta_negativa = ?, fecha_vencimiento = ? WHERE id = ? AND empresa_id = ?"
            : "UPDATE productos SET cantidad = cantidad + ?, precio_compra = ?, precio_venta = ?, porcentaje_ganancia = ?, es_servicio = 0, permitir_venta_negativa = ?, fecha_vencimiento = ? WHERE id = ? AND empresa_id = ?";
          
          const paramsUpdate = isServicio
            ? [p.precio_compra, p.precio_venta, p.porcentaje_ganancia, p.permitir_venta_negativa !== undefined ? (p.permitir_venta_negativa ? 1 : 0) : 1, p.fecha_vencimiento || null, finalId, empresa_id]
            : [cantIn, p.precio_compra, p.precio_venta, p.porcentaje_ganancia, p.permitir_venta_negativa !== undefined ? (p.permitir_venta_negativa ? 1 : 0) : 1, p.fecha_vencimiento || null, finalId, empresa_id];

          await conn.query(qUpdate, paramsUpdate);
        } else {
          const [result]: any = await conn.query(
            "INSERT INTO productos (empresa_id, referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje, fecha_vencimiento) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [empresa_id, p.referencia || '', p.nombre, p.categoria, cantIn, p.precio_compra, p.porcentaje_ganancia, p.precio_venta, isServicio ? 1 : 0, p.permitir_venta_negativa !== undefined ? (p.permitir_venta_negativa ? 1 : 0) : 1, p.iva_porcentaje || 0, p.fecha_vencimiento || null]
          );
          finalId = result.insertId;
        }
      } else {
        const [result]: any = await conn.query(
            "INSERT INTO productos (empresa_id, referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje, fecha_vencimiento) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [empresa_id, '', p.nombre, p.categoria, cantIn, p.precio_compra, p.porcentaje_ganancia, p.precio_venta, isServicio ? 1 : 0, p.permitir_venta_negativa !== undefined ? (p.permitir_venta_negativa ? 1 : 0) : 1, p.iva_porcentaje || 0, p.fecha_vencimiento || null]
          );
          finalId = result.insertId;
      }

      // Registro en Kardex solo si hay movimiento o es cambio relevante (tipo_movimiento dinámico)
      const stockDespues = isServicio ? stockAntes : (stockAntes + cantIn);
      const movKardex = isServicio ? 'INGRESO_SERVICIO_LOTE' : 'ENTRADA_LOTE';

      if (cantIn > 0 || isServicio) {
        await conn.query(
          "INSERT INTO kardex (producto_id, empresa_id, tipo_movimiento, cantidad_antes, cantidad_modificada, cantidad_despues, motivo, usuario_nombre, referencia) VALUES (?, ?, ?, ?, ?, ?, 'Ingreso por Lote / Compra', ?, 'LOTE-BATCH')",
          [finalId, empresa_id, movKardex, stockAntes, cantIn, stockDespues, req.user.username || 'Admin']
        );
      }
    }
    
    await conn.commit();

    // Notificación Masiva por Sockets
    if (req.io) {
       req.io.to(`empresa_${empresa_id}`).emit('inventory_batch_updated', { empresa_id });
    }

    res.status(201).json({ message: "Lote guardado y Kardex actualizado con éxito", affectedRows: productosData.length });
  } catch (err) {
    await conn.rollback();
    console.error("Error al procesar lote de productos:", err);
    res.status(500).json({ error: "Error actualizando el inventario por lotes. Los cambios han sido revertidos." });
  } finally {
    conn.release();
  }
});

// Ajuste rápido de inventario - Requiere permiso de ajustes
router.put("/:id/ajustar", verifyPermission("ajustes"), async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const productoId = req.params.id;
  const { nueva_cantidad, motivo, responsable } = req.body;
  const usuario = responsable || req.user.nombre || "Admin"; 

  if (nueva_cantidad === undefined || isNaN(nueva_cantidad)) {
    return res.status(400).json({ error: "Cantidad no válida proporcionada" });
  }
  if (!motivo) {
    return res.status(400).json({ error: "El motivo del ajuste es obligatorio para el Kardex." });
  }

  const promiseDb = connection.promise();
  const conn = await promiseDb.getConnection();

  try {
    await conn.beginTransaction();

    // 1. Obtener stock actual con bloqueo
    const [stocks]: any = await conn.query("SELECT cantidad FROM productos WHERE id = ? AND empresa_id = ? FOR UPDATE", [productoId, empresa_id]);
    if (stocks.length === 0) throw new Error("Producto no encontrado");
    
    const stock_antes = stocks[0].cantidad;
    const stock_despues = parseInt(nueva_cantidad, 10);
    const diferencia = stock_despues - stock_antes;

    // 2. Actualizar stock
    await conn.query("UPDATE productos SET cantidad = ? WHERE id = ? AND empresa_id = ?", [stock_despues, productoId, empresa_id]);
      
    // 3. Registrar en Kardex
    await conn.query(
      "INSERT INTO kardex (producto_id, empresa_id, tipo_movimiento, cantidad_antes, cantidad_modificada, cantidad_despues, motivo, usuario_nombre) VALUES (?, ?, 'AJUSTE', ?, ?, ?, ?, ?)",
      [productoId, empresa_id, stock_antes, Math.abs(diferencia), stock_despues, motivo, usuario]
    );

    await conn.commit();
    res.json({ success: true, message: "Inventario nivelado y registrado en Kardex correctamente." });
  } catch (err: any) {
    await conn.rollback();
    console.error("Error en ajuste de inventario:", err);
    res.status(500).json({ error: err.message || "No se pudo ajustar el inventario" });
  } finally {
    conn.release();
  }
});

// Inyectar stock incremental desde un borrador (Tiempo Real)
router.post("/inyectar-stock", async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const { items } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "No se proporcionaron ítems válidos." });
  }

  const promiseDb = connection.promise();
  const conn = await promiseDb.getConnection();

  try {
    await conn.beginTransaction();

    for (const item of items) {
      const delta = parseFloat(item.delta) || 0;
      if (delta < 0) continue;

      let product_id: number | null = null;
      let stockAntes = 0;

      // 1. Intentar encontrar el producto por referencia o nombre
      let queryFind = "SELECT id, cantidad FROM productos WHERE empresa_id = ? AND ";
      let paramsFind: any[] = [empresa_id];

      if (item.referencia && item.referencia.trim() !== "") {
        queryFind += "referencia = ? ";
        paramsFind.push(item.referencia);
      } else {
        queryFind += "nombre = ? ";
        paramsFind.push(item.nombre);
      }
      queryFind += " FOR UPDATE";

      const [existing]: any = await conn.query(queryFind, paramsFind);

      if (existing.length > 0) {
        product_id = existing[0].id;
        stockAntes = existing[0].cantidad;
        // Actualizar stock y toda la configuración del producto
        await conn.query(
          "UPDATE productos SET cantidad = cantidad + ?, precio_compra = ?, precio_venta = ?, porcentaje_ganancia = ?, nombre = ?, categoria = ?, es_servicio = ?, permitir_venta_negativa = ?, iva_porcentaje = ?, fecha_vencimiento = ? WHERE id = ? AND empresa_id = ?",
          [
            delta, 
            item.precio_compra, 
            item.precio_venta, 
            item.porcentaje_ganancia, 
            item.nombre,
            item.categoria,
            item.es_servicio ? 1 : 0,
            item.permitir_venta_negativa !== undefined ? (item.permitir_venta_negativa ? 1 : 0) : 1,
            item.iva_porcentaje || 0,
            item.fecha_vencimiento || null,
            product_id,
            empresa_id
          ]
        );
      } else {
        // Crear producto nuevo si no existe (solo si delta > 0)
        if (delta > 0) {
          const [result]: any = await conn.query(
            "INSERT INTO productos (empresa_id, referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje, fecha_vencimiento) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
              empresa_id, 
              item.referencia || '', 
              item.nombre, 
              item.categoria, 
              delta, 
              item.precio_compra, 
              item.porcentaje_ganancia, 
              item.precio_venta, 
              item.es_servicio ? 1 : 0, 
              item.permitir_venta_negativa !== undefined ? (item.permitir_venta_negativa ? 1 : 0) : 1,
              item.iva_porcentaje || 0,
              item.fecha_vencimiento || null
            ]
          );
          product_id = result.insertId;
        }
      }

      // 2. Registrar en Kardex (solo si hay movimiento de inventario, es decir delta > 0)
      if (product_id && delta > 0) {
        await conn.query(
          "INSERT INTO kardex (producto_id, empresa_id, tipo_movimiento, cantidad_antes, cantidad_modificada, cantidad_despues, motivo, usuario_nombre, referencia) VALUES (?, ?, 'ENTRADA_BORRADOR', ?, ?, ?, 'Inyección incremental desde borrador', ?, ?)",
          [
            product_id, 
            empresa_id, 
            stockAntes, 
            delta, 
            stockAntes + delta, 
            req.user.username || 'Sistema', 
            item.referencia || 'S/REF'
          ]
        );
      }
    }

    await conn.commit();

    // Notificación en tiempo real para que otros módulos (como Ventas/Separados) vean el nuevo stock
    if (req.io) {
      req.io.to(`empresa_${empresa_id}`).emit('inventory_batch_updated', { empresa_id });
    }

    res.json({ success: true, message: "Stock inyectado correctamente." });
  } catch (err: any) {
    await conn.rollback();
    console.error("Error al inyectar stock:", err);
    res.status(500).json({ error: "Error interno al inyectar stock: " + err.message });
  } finally {
    conn.release();
  }
});

// Revertir (restar) stock de un producto inyectado desde un borrador
router.post("/revertir-stock", async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const { referencia, nombre, cantidad } = req.body;
  
  if (!cantidad || isNaN(cantidad)) {
    return res.status(400).json({ error: "Cantidad no válida" });
  }

  const promiseDb = connection.promise();
  try {
    if (referencia && referencia.trim() !== "") {
       await promiseDb.query("UPDATE productos SET cantidad = cantidad - ? WHERE empresa_id = ? AND referencia = ? ORDER BY id DESC LIMIT 1", [cantidad, empresa_id, referencia]);
    } else if (nombre) {
       await promiseDb.query("UPDATE productos SET cantidad = cantidad - ? WHERE empresa_id = ? AND nombre = ? ORDER BY id DESC LIMIT 1", [cantidad, empresa_id, nombre]);
    } else {
       return res.status(400).json({ error: "Especifica referencia o nombre" });
    }
    
    res.json({ success: true, message: "Stock descontado exitosamente" });
  } catch(err) {
    console.error("Error revirtiendo stock:", err);
    res.status(500).json({ error: "No se pudo revertir el stock" });
  }
});


// Obtener categorías únicas por empresa
router.get("/categorias", async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  try {
    const [results]: any = await connection.promise().query(
      "SELECT DISTINCT categoria FROM productos WHERE empresa_id = ? AND categoria IS NOT NULL AND categoria != '' ORDER BY categoria ASC",
      [empresa_id]
    );
    const categorias = results.map((r: any) => r.categoria);
    res.json(categorias);
  } catch (err) {
    console.error("Error al obtener categorías:", err);
    res.status(500).json({ error: "Error al obtener categorías" });
  }
});

// Consulta de solo lectura: fecha de registro, número de factura y proveedor (más historial de compras)
router.get("/:id/trazabilidad", async (req: any, res: any) => {
  const productoId = parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(productoId) || productoId <= 0) {
    return res.status(400).json({ error: "ID de producto inválido." });
  }

  const isSuper = req.user.role === "superadmin";
  const promiseDb = connection.promise();

  const normalizarTexto = (val: unknown): string =>
    String(val ?? "").trim().replace(/\s+/g, " ").toLowerCase();

  const normalizarProveedor = (val: unknown): string | null => {
    const limpio = String(val ?? "").trim();
    if (!limpio) return null;
    const upper = limpio.toUpperCase();
    if (["S/P", "S/N", "N/A", "SIN PROVEEDOR", "NINGUNO", "DESCONOCIDO", "-"].includes(upper)) {
      return null;
    }
    return limpio;
  };

  const normalizarFactura = (val: unknown): string | null => {
    const limpio = String(val ?? "").trim();
    if (!limpio) return null;
    const upper = limpio.toUpperCase();
    if (["S/N", "N/A", "SIN FACTURA", "NINGUNA", "-"].includes(upper)) {
      return null;
    }
    return limpio;
  };

  try {
    const [prodRows]: any = isSuper
      ? await promiseDb.query("SELECT * FROM productos WHERE id = ? LIMIT 1", [productoId])
      : await promiseDb.query("SELECT * FROM productos WHERE id = ? AND empresa_id = ? LIMIT 1", [
          productoId,
          req.user.empresa_id,
        ]);

    if (!prodRows || prodRows.length === 0) {
      return res.status(404).json({ error: "Producto no encontrado en tu inventario." });
    }

    const producto = prodRows[0];
    const empresaObjetivo = producto.empresa_id;
    const prodNom = normalizarTexto(producto.nombre);

    // 1. Consultar movimientos históricos del producto en Kardex (solo lectura)
    const [kardexRows]: any = await promiseDb.query(
      `SELECT fecha, tipo_movimiento, motivo, referencia, usuario_nombre
       FROM kardex
       WHERE producto_id = ? AND empresa_id = ?
       ORDER BY fecha ASC, id ASC`,
      [productoId, empresaObjetivo]
    );

    // Recolectar referencias conocidas (actual + referencias históricas registradas en kardex al inyectar)
    const referenciasConocidas = new Set<string>();
    const prodRefActual = normalizarTexto(producto.referencia);
    if (prodRefActual) referenciasConocidas.add(prodRefActual);

    for (const k of kardexRows || []) {
      const refKRaw = String(k.referencia || "").trim();
      const refKNorm = normalizarTexto(refKRaw);
      if (
        refKNorm &&
        !/^fc-/i.test(refKRaw) &&
        !["lote-batch", "s/ref", "s/r", "n/a", "s/n"].includes(refKNorm)
      ) {
        referenciasConocidas.add(refKNorm);
      }
    }

    const coincideItemConProducto = (item: any): boolean => {
      if (!item || typeof item !== "object") return false;
      const itemId = item.id !== undefined && item.id !== null ? Number(item.id) : 0;
      const itemProdId = item.producto_id !== undefined && item.producto_id !== null ? Number(item.producto_id) : 0;
      if ((itemId > 0 && itemId === productoId) || (itemProdId > 0 && itemProdId === productoId)) {
        return true;
      }
      const itemRef = normalizarTexto(item.referencia || item.codigo || item.sku);
      if (itemRef && referenciasConocidas.has(itemRef)) return true;
      const itemNom = normalizarTexto(item.nombre || item.producto || item.descripcion);
      if (prodNom && itemNom && itemNom === prodNom) return true;
      return false;
    };

    // 2. Consultar facturas de compra de la empresa (solo lectura)
    const [facturasRows]: any = await promiseDb.query(
      `SELECT id, proveedor, numero_factura, fecha, datos_json
       FROM facturas_compra
       WHERE empresa_id = ?
       ORDER BY fecha DESC, id DESC`,
      [empresaObjetivo]
    );

    const historialCompras: Array<{
      id: number;
      fecha: string | null;
      numero_factura: string;
      proveedor: string;
      cantidad: number | null;
      precio_compra: number | null;
    }> = [];

    for (const fac of facturasRows || []) {
      let items: any[] = [];
      try {
        items = typeof fac.datos_json === "string" ? JSON.parse(fac.datos_json) : fac.datos_json;
      } catch {
        items = [];
      }
      if (!Array.isArray(items)) continue;

      const coincidencia = items.find(coincideItemConProducto);
      if (coincidencia) {
        const cant = coincidencia.cantidad !== undefined && coincidencia.cantidad !== null ? Number(coincidencia.cantidad) : null;
        const costoRaw = coincidencia.precio_compra ?? coincidencia.costo;
        const costo = costoRaw !== undefined && costoRaw !== null && costoRaw !== "" && !isNaN(Number(costoRaw)) ? Number(costoRaw) : null;

        historialCompras.push({
          id: fac.id,
          fecha: fac.fecha || null,
          numero_factura: normalizarFactura(fac.numero_factura) || "",
          proveedor: normalizarProveedor(fac.proveedor) || "",
          cantidad: Number.isFinite(cant) ? cant : null,
          precio_compra: Number.isFinite(costo) ? costo : null,
        });
      }
    }

    // 2b. Consultar borradores de compra activos (facturas_borrador) por si el producto ingresó en borrador sin cerrar factura
    const historialBorradores: Array<{
      id: number;
      fecha: string | null;
      numero_factura: string;
      proveedor: string;
      cantidad: number | null;
      precio_compra: number | null;
    }> = [];

    try {
      const [borradoresRows]: any = await promiseDb.query(
        `SELECT id, proveedor, numero_factura, fecha, datos_json
         FROM facturas_borrador
         WHERE empresa_id = ?
         ORDER BY fecha DESC, id DESC`,
        [empresaObjetivo]
      );

      for (const bor of borradoresRows || []) {
        let items: any[] = [];
        try {
          items = typeof bor.datos_json === "string" ? JSON.parse(bor.datos_json) : bor.datos_json;
        } catch {
          items = [];
        }
        if (!Array.isArray(items)) continue;

        const coincidencia = items.find(coincideItemConProducto);
        if (coincidencia) {
          const cant = coincidencia.cantidad !== undefined && coincidencia.cantidad !== null ? Number(coincidencia.cantidad) : null;
          const costoRaw = coincidencia.precio_compra ?? coincidencia.costo;
          const costo = costoRaw !== undefined && costoRaw !== null && costoRaw !== "" && !isNaN(Number(costoRaw)) ? Number(costoRaw) : null;
          const numFac = normalizarFactura(bor.numero_factura);

          historialBorradores.push({
            id: -Math.abs(Number(bor.id) || 1),
            fecha: bor.fecha || null,
            numero_factura: numFac ? `${numFac} (Borrador)` : "Borrador sin N°",
            proveedor: normalizarProveedor(bor.proveedor) || "",
            cantidad: Number.isFinite(cant) ? cant : null,
            precio_compra: Number.isFinite(costo) ? costo : null,
          });
        }
      }
    } catch {
      // Si la tabla facturas_borrador no existe en algún entorno, continuar sin error
    }

    // 3. Respaldo desde Kardex buscando el último registro válido de factura y proveedor (sin detenerse en S/P o S/N)
    let fallbackFactura: string | null = null;
    let fallbackProveedor: string | null = null;
    let fallbackFechaCompra: string | null = null;

    if (Array.isArray(kardexRows) && kardexRows.length > 0) {
      for (let i = kardexRows.length - 1; i >= 0; i--) {
        const k = kardexRows[i];
        const refK = String(k.referencia || "").trim();
        const motK = String(k.motivo || "").trim();

        if (!fallbackFactura && /^FC-/i.test(refK)) {
          const numExtraido = normalizarFactura(refK.replace(/^FC-/i, ""));
          if (numExtraido) {
            fallbackFactura = numExtraido;
            if (!fallbackFechaCompra) fallbackFechaCompra = k.fecha || null;
          }
        }
        if (!fallbackProveedor && /^Compra Factura:/i.test(motK)) {
          const provExtraido = normalizarProveedor(motK.replace(/^Compra Factura:\s*/i, ""));
          if (provExtraido) {
            fallbackProveedor = provExtraido;
            if (!fallbackFechaCompra) fallbackFechaCompra = k.fecha || null;
          }
        }
        if (fallbackFactura && fallbackProveedor) break;
      }
    }

    // Combinar historial priorizando facturas cerradas y luego borradores si aplica
    const historialTotal = [...historialCompras, ...historialBorradores];

    // Resolver el último proveedor y número de factura válidos en orden de prioridad
    const proveedorResuelto =
      historialCompras.find((c) => Boolean(c.proveedor))?.proveedor ||
      historialBorradores.find((b) => Boolean(b.proveedor))?.proveedor ||
      fallbackProveedor ||
      normalizarProveedor(producto.proveedor) ||
      null;

    const facturaResuelta =
      historialCompras.find((c) => Boolean(c.numero_factura))?.numero_factura ||
      historialBorradores.find((b) => Boolean(b.numero_factura))?.numero_factura ||
      fallbackFactura ||
      null;

    // 4. Determinar fecha de registro más temprana disponible (sin requerir columnas nuevas)
    const fechaProductoCol = producto.fecha_registro || producto.created_at || producto.fecha_creacion || null;
    const primeraFechaKardex = kardexRows && kardexRows.length > 0 ? kardexRows[0].fecha : null;
    const primeraFechaCompra =
      historialTotal.length > 0 ? historialTotal[historialTotal.length - 1].fecha : null;

    const fechaRegistro = fechaProductoCol || primeraFechaKardex || primeraFechaCompra || null;

    // 5. Determinar origen informativo
    let origen = "Inventario";
    if (historialCompras.length > 0 || fallbackFactura || fallbackProveedor) {
      origen = "Factura de compra";
    } else if (historialBorradores.length > 0) {
      origen = "Borrador de compra";
    } else if (kardexRows && kardexRows.length > 0) {
      const primerMotivo = String(kardexRows[0].motivo || "").toLowerCase();
      if (primerMotivo.includes("venta rápida") || primerMotivo.includes("venta rapida")) {
        origen = "Venta rápida";
      } else if (primerMotivo.includes("borrador")) {
        origen = "Ingreso por borrador";
      } else if (primerMotivo.includes("lote")) {
        origen = "Ingreso por lote";
      } else if (primerMotivo.includes("registro inicial")) {
        origen = "Registro manual";
      }
    }

    const ultimaCompra = historialTotal[0] || null;

    return res.json({
      producto_id: productoId,
      fecha_registro: fechaRegistro,
      ultima_fecha_compra: ultimaCompra?.fecha || fallbackFechaCompra || null,
      numero_factura: facturaResuelta,
      proveedor: proveedorResuelto,
      origen,
      total_compras: historialTotal.length,
      historial_compras: historialTotal,
    });
  } catch (err: any) {
    console.error("Error consultando trazabilidad del producto:", err);
    return res.status(500).json({ error: "Error consultando trazabilidad del producto." });
  }
});

// Registro rápido de producto para Venta Rápida desde POS (requiere permiso de venta)
router.post("/venta-rapida", verifyPermission("venta"), async (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  const { referencia, nombre, descripcion, precio_venta, categoria, cantidad, precio_compra } = req.body || {};

  const nombreFinal = String(nombre || descripcion || "").trim();
  if (!nombreFinal) {
    return res.status(400).json({ error: "La descripción o nombre del producto es obligatorio." });
  }

  const precioVentaNum = Number(precio_venta);
  if (!Number.isFinite(precioVentaNum) || precioVentaNum <= 0) {
    return res.status(400).json({ error: "El precio de venta debe ser un valor mayor a cero." });
  }

  const cantNum = cantidad !== undefined && cantidad !== "" ? parseInt(String(cantidad), 10) : 1;
  if (!Number.isFinite(cantNum) || cantNum < 1) {
    return res.status(400).json({ error: "La cantidad a vender debe ser al menos 1." });
  }

  const precioCompraNum = precio_compra !== undefined && precio_compra !== "" && Number.isFinite(Number(precio_compra)) && Number(precio_compra) >= 0
    ? Number(precio_compra)
    : 0;
  const porcentajeGanancia = precioCompraNum > 0
    ? Math.round(((precioVentaNum - precioCompraNum) / precioCompraNum) * 10000) / 100
    : 0;
  const categoriaFinal = String(categoria || "").trim() || "Venta Rápida";

  const promiseDb = connection.promise();
  const conn = await promiseDb.getConnection();

  try {
    await conn.beginTransaction();

    let refFinal = String(referencia || "").trim();
    if (refFinal) {
      const [existing]: any = await conn.query(
        "SELECT id, referencia, nombre, categoria, cantidad, precio_compra, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje FROM productos WHERE empresa_id = ? AND referencia = ? LIMIT 1",
        [empresa_id, refFinal]
      );
      if (existing.length > 0) {
        await conn.rollback();
        return res.status(409).json({
          error: `Ya existe un producto con la referencia "${refFinal}" (${existing[0].nombre}).`,
          existingProduct: existing[0]
        });
      }
    } else {
      // Autogenerar referencia única VR-XXXXXX
      let intentos = 0;
      while (intentos < 5) {
        const sufijo = `${Date.now().toString().slice(-5)}${Math.floor(10 + Math.random() * 89)}`;
        const candidata = `VR-${sufijo}`;
        const [dup]: any = await conn.query(
          "SELECT id FROM productos WHERE empresa_id = ? AND referencia = ? LIMIT 1",
          [empresa_id, candidata]
        );
        if (dup.length === 0) {
          refFinal = candidata;
          break;
        }
        intentos++;
      }
      if (!refFinal) {
        refFinal = `VR-${Date.now()}`;
      }
    }

    const [result]: any = await conn.query(
      `INSERT INTO productos (empresa_id, referencia, nombre, categoria, cantidad, precio_compra, porcentaje_ganancia, precio_venta, es_servicio, permitir_venta_negativa, iva_porcentaje, fecha_vencimiento)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 0, NULL)`,
      [empresa_id, refFinal, nombreFinal, categoriaFinal, cantNum, precioCompraNum, porcentajeGanancia, precioVentaNum]
    );

    const newId = result.insertId;

    // Registrar entrada inicial en Kardex igual a la cantidad a vender (al cobrar -N queda en 0)
    await conn.query(
      `INSERT INTO kardex (producto_id, empresa_id, tipo_movimiento, cantidad_antes, cantidad_modificada, cantidad_despues, motivo, usuario_nombre, referencia)
       VALUES (?, ?, 'ENTRADA', 0, ?, ?, 'Registro rápido desde POS (Venta Rápida)', ?, ?)`,
      [newId, empresa_id, cantNum, cantNum, req.user.username || 'Cajero', refFinal]
    );

    await conn.commit();

    const productoCreado = {
      id: newId,
      empresa_id,
      referencia: refFinal,
      nombre: nombreFinal,
      categoria: categoriaFinal,
      cantidad: cantNum,
      precio_compra: precioCompraNum,
      porcentaje_ganancia: porcentajeGanancia,
      precio_venta: precioVentaNum,
      es_servicio: 0,
      permitir_venta_negativa: 1,
      iva_porcentaje: 0
    };

    if (req.io) {
      req.io.to(`empresa_${empresa_id}`).emit('product_updated', productoCreado);
    }

    res.status(201).json({
      success: true,
      producto: productoCreado
    });
  } catch (err: any) {
    await conn.rollback();
    console.error("Error en registro rápido de producto (venta-rapida):", err);
    res.status(500).json({ error: err.message || "Error al registrar el producto rápido." });
  } finally {
    conn.release();
  }
});

export default router;

