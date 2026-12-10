import express from "express";
import connection from "../conection";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { verifyTokenAndTenant, verifySuperAdmin } from "../middlewares/authMiddleware";
import {
  firmaValida,
  calcularFirmaIntegridadSaas,
  esLlavePublicaWompiValida,
  obtenerPlanPorCodigo,
  construirReferenciaSaas,
  parsearReferencia,
  LLAVE_WOMPI_EJEMPLO,
} from "../services/wompiEventos";
import { registrarPagoAprobado, activarManual } from "../services/pagosSaasService";

const router = express.Router();

interface UsuarioJwtOpcional {
  empresa_id: number;
  role: string;
}

function extraerUsuarioJwtOpcional(req: any): UsuarioJwtOpcional | null {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ") || !process.env.JWT_SECRET) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const decoded: any = jwt.verify(token, process.env.JWT_SECRET);
    const empId = Number(decoded?.empresa_id);
    return {
      empresa_id: Number.isSafeInteger(empId) && empId > 0 ? empId : 0,
      role: String(decoded?.role || ""),
    };
  } catch {
    return null;
  }
}

function resolverEmpresaObjetivo(req: any, empresaIdSolicitada: unknown): number | null {
  const usuario = extraerUsuarioJwtOpcional(req);
  // Si hay sesión autenticada de una empresa (no superadmin), el JWT es la única fuente de verdad.
  if (usuario && usuario.role !== "superadmin") {
    return usuario.empresa_id > 0 ? usuario.empresa_id : null;
  }

  const raw = Number(empresaIdSolicitada);
  if (Number.isSafeInteger(raw) && raw > 0 && raw <= 999999999) {
    return raw;
  }

  // Solo si es superadmin y no especificó otra empresa, usa su propia empresa_id válida.
  if (usuario && usuario.role === "superadmin" && usuario.empresa_id > 0) {
    return usuario.empresa_id;
  }

  return null;
}

function inferirCodigoPlanDesdeReferencia(referencia: unknown): string | null {
  const parsed = parsearReferencia(referencia);
  if (!parsed) return null;
  if (parsed.esTienda) {
    const dias = parsed.diasDeclarados || 30;
    return `TIENDA_${dias}`;
  }
  const dias = parsed.diasDeclarados || 30;
  if (parsed.incluyeTienda && parsed.feDeclarada) return `${dias}_TIENDA_FE`;
  if (parsed.incluyeTienda) return `${dias}_TIENDA`;
  if (parsed.feDeclarada) return `${dias}_FE`;
  return String(dias);
}

// Información pública/autenticada de estado de checkout para la empresa que va a pagar (sin exponer secretos).
router.get("/checkout-info", async (req: any, res: any) => {
  try {
    const empresaId = resolverEmpresaObjetivo(req, req.query?.empresa_id);
    const [cfg]: any = await connection.promise().query(
      "SELECT wompi_public_key, wompi_integrity_secret FROM plataforma_config WHERE id = 1"
    );
    const config = cfg[0] || {};
    const publicKey = String(config.wompi_public_key || "").trim();
    const integritySecret = String(config.wompi_integrity_secret || "").trim();
    const wompiConfigurado = esLlavePublicaWompiValida(publicKey) && integritySecret.length > 0;
    const ambiente = publicKey.startsWith("pub_prod_") ? "produccion" : publicKey.startsWith("pub_test_") ? "sandbox" : null;

    let empresaNombre: string | null = null;
    let empresaValida = false;
    if (empresaId) {
      const [emp]: any = await connection.promise().query(
        "SELECT id, nombre_comercial FROM empresas_suscritas WHERE id = ?",
        [empresaId]
      );
      if (emp.length === 1) {
        empresaValida = true;
        empresaNombre = emp[0].nombre_comercial || `Empresa #${empresaId}`;
      }
    }

    return res.json({
      wompiConfigurado,
      ambiente,
      empresaId: empresaValida ? empresaId : null,
      empresaNombre,
    });
  } catch (err) {
    console.error("[WOMPI] Error consultando checkout-info:", err);
    return res.status(500).json({ error: "Error consultando configuración de pagos." });
  }
});

// Inicializa y firma un pago de suscripción SaaS para una empresa específica (aislamiento multi-empresa).
// Genera la referencia oficial y la firma de integridad SHA-256 en el servidor sin exponer secretos al cliente.
router.post("/checkout-wompi", async (req: any, res: any) => {
  try {
    const empresaId = resolverEmpresaObjetivo(req, req.body?.empresa_id ?? req.body?.empresaId);
    if (!empresaId) {
      return res.status(400).json({
        error: "No se pudo identificar tu empresa para generar el pago. Inicia sesión o accede desde el enlace de renovación de tu empresa.",
      });
    }

    const [emp]: any = await connection.promise().query(
      "SELECT id, nombre_comercial FROM empresas_suscritas WHERE id = ?",
      [empresaId]
    );
    if (emp.length !== 1) {
      return res.status(404).json({
        error: `La empresa #${empresaId} no existe en el sistema.`,
      });
    }

    const [cfg]: any = await connection.promise().query(
      "SELECT wompi_public_key, wompi_integrity_secret, precio_mes_centavos, precio_semestre_centavos, precio_anio_centavos FROM plataforma_config WHERE id = 1"
    );
    const config = cfg[0] || {};
    const publicKey = String(config.wompi_public_key || "").trim();
    const integritySecret = String(config.wompi_integrity_secret || "").trim();

    if (!esLlavePublicaWompiValida(publicKey) || !integritySecret) {
      return res.status(503).json({
        error:
          publicKey === LLAVE_WOMPI_EJEMPLO
            ? "La pasarela Wompi tiene configurada una llave de ejemplo inválida. El Super Administrador debe configurar la Llave Pública real y el Secreto de Integridad en Configuración Maestra Wompi."
            : "La pasarela Wompi aún no está configurada. El Super Administrador debe guardar la Llave Pública (pub_test_... o pub_prod_...) y el Secreto de Integridad en Configuración Maestra Wompi.",
      });
    }

    const planCode =
      req.body?.planCode ??
      req.body?.plan_code ??
      inferirCodigoPlanDesdeReferencia(req.body?.reference);

    const plan = obtenerPlanPorCodigo(planCode, {
      mes: Number(config.precio_mes_centavos),
      semestre: Number(config.precio_semestre_centavos),
      anio: Number(config.precio_anio_centavos),
    });

    if (!plan) {
      return res.status(400).json({ error: "Plan de suscripción no válido." });
    }

    const reference = construirReferenciaSaas(plan, empresaId);
    const currency = "COP";
    const signatureIntegrity = calcularFirmaIntegridadSaas(
      reference,
      plan.montoCentavos,
      currency,
      integritySecret
    );

    return res.json({
      publicKey,
      reference,
      amountInCents: plan.montoCentavos,
      currency,
      signatureIntegrity,
      empresaId,
      empresaNombre: emp[0].nombre_comercial || `Empresa #${empresaId}`,
      plan: {
        codigo: plan.codigo,
        dias: plan.dias,
        descripcion: plan.descripcion,
      },
    });
  } catch (err) {
    console.error("[WOMPI] Error preparando checkout SaaS:", err);
    return res.status(500).json({ error: "Error preparando el botón de pago Wompi." });
  }
});

// NOTA: Wompi requiere un endpoint público para mandar el Evento (No requiere Token JWT local).
// La autenticidad se garantiza verificando la firma del evento con el "secreto de eventos" configurado
// en plataforma_config (wompi_event_secret). Sin secreto configurado el endpoint no procesa nada.
// Webhook URL a configurar en el Dashboard de Wompi: https://tudominio.com/api/suscripciones/wompi-webhook
router.post("/wompi-webhook", async (req: any, res: any) => {
  const evento = req.body;
  try {
    const [cfg]: any = await connection.promise().query(
      "SELECT wompi_event_secret, precio_mes_centavos, precio_semestre_centavos, precio_anio_centavos FROM plataforma_config WHERE id = 1"
    );
    const config = cfg[0] || {};
    const secreto: string = config.wompi_event_secret || "";

    if (!secreto) {
      // 503: Wompi reintentará cuando el administrador configure el secreto. Nunca se procesa sin verificar.
      console.error("[WOMPI] Evento recibido pero wompi_event_secret no está configurado: no se procesa.");
      return res.status(503).json({ error: "Eventos de pasarela no configurados." });
    }
    if (!firmaValida(evento, secreto)) {
      console.warn("[WOMPI] Evento rechazado: firma inválida.");
      return res.status(401).json({ error: "Firma inválida." });
    }

    // Solo interesan las transacciones aprobadas; el resto se confirma sin efecto.
    const transaction = evento?.data?.transaction;
    if (evento.event !== "transaction.updated" || !transaction || transaction.status !== "APPROVED") {
      return res.status(200).send("OK");
    }

    const eventoId = String(transaction.id ?? "");
    const montoCentavos = Number(transaction.amount_in_cents);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(eventoId) || !Number.isSafeInteger(montoCentavos) || montoCentavos <= 0) {
      console.warn("[WOMPI] Evento firmado pero con transacción mal formada.");
      return res.status(400).json({ error: "Transacción mal formada." });
    }

    const resultado = await registrarPagoAprobado(
      connection.promise(),
      {
        proveedor: "wompi",
        eventoId,
        referencia: transaction.reference,
        montoCentavos,
        moneda: String(transaction.currency || ""),
      },
      {
        mes: Number(config.precio_mes_centavos),
        semestre: Number(config.precio_semestre_centavos),
        anio: Number(config.precio_anio_centavos),
      }
    );

    if (resultado.estado === "aplicado") {
      console.log(`[WOMPI] Suscripción pagada: empresa #${resultado.empresaId}, ${resultado.dias} días (tx ${eventoId}).`);
    } else if (resultado.estado === "conciliar") {
      console.warn(`[WOMPI] Pago ${eventoId} guardado para conciliación manual: ${resultado.motivo}.`);
    } else if (resultado.estado === "duplicado") {
      console.log(`[WOMPI] Evento ${eventoId} ya procesado: sin cambios.`);
    }
    // Wompi exige respuesta 200 rápida; un duplicado también es un éxito.
    return res.status(200).send("OK");
  } catch (err) {
    // Error transitorio (BD caída, etc.): 500 para que Wompi reintente. Es seguro porque es idempotente.
    console.error("[WOMPI] Error procesando evento:", err);
    return res.status(500).json({ error: "Error procesando el evento." });
  }
});

// Endpoint para obtener estado de la suscripción (Protegido para el Front de cada Tenant)
router.get("/estado", verifyTokenAndTenant, (req: any, res: any) => {
  const empresa_id = req.user.empresa_id;
  
  if(req.user.role === 'superadmin') {
     return res.json({ estado: 'Active', diasRestantes: 9999 });
  }

  connection.query(
    "SELECT estado, fecha_vencimiento_suscripcion, DATEDIFF(fecha_vencimiento_suscripcion, CURRENT_DATE()) as diasRestantes FROM empresas_suscritas WHERE id = ?", 
    [empresa_id], 
    (err: any, results: any) => {
      if (err || results.length === 0) return res.status(500).json({ error: "Error consultando estado." });
      res.json(results[0]);
    }
  );
});

// Endpoint exclusivo Super Administrador: Ver TODAS las tiendas
router.get("/superadmin/empresas", verifySuperAdmin, (req: any, res: any) => {
  connection.query(
    `SELECT e.*, 
            (SELECT SUM(monto) FROM pagos_suscripcion WHERE empresa_id = e.id) as total_recaudado,
            (SELECT dias_agregados FROM pagos_suscripcion WHERE empresa_id = e.id ORDER BY id DESC LIMIT 1) as ultimo_plan_dias,
            u.username as owner_username
     FROM empresas_suscritas e
     LEFT JOIN usuarios_plataforma u ON u.empresa_id = e.id AND u.role = 'dueño'
     ORDER BY e.fecha_registro DESC`, 
    (err: any, results: any) => {
      if (err) return res.status(500).json({ error: "Error consultando tiendas SaaS." });
      res.json(results);
    }
  );
});

// Endpoint exclusivo Super Administrador: Ver HISTORIAL DE PAGOS
router.get("/superadmin/pagos", verifySuperAdmin, (req: any, res: any) => {

  connection.query(
    `SELECT p.*, e.nombre_comercial 
     FROM pagos_suscripcion p
     JOIN empresas_suscritas e ON p.empresa_id = e.id
     ORDER BY p.id DESC`,
    (err: any, results: any) => {
      if (err) {
         if (err.code === 'ER_NO_SUCH_TABLE') {
            return res.json([]);
         }
         return res.status(500).json({ error: "Error consultando historial de pagos." });
      }
      res.json(results);
    }
  );
});

// Endpoint para ELIMINAR una empresa (Solo Super Admin)
router.delete("/superadmin/empresas/:id", verifySuperAdmin, (req: any, res: any) => {
  const id = req.params.id;
  
  // Seguridad: No permitir borrar la empresa principal #1
  if (id == '1') {
    return res.status(400).json({ error: "No se puede eliminar la empresa principal del sistema por seguridad." });
  }

  // Al tener ON DELETE CASCADE en las tablas hijas, esto limpia todo automáticamente
  connection.query("DELETE FROM empresas_suscritas WHERE id = ?", [id], (err: any, result: any) => {
    if (err) {
      console.error("Error eliminando empresa:", err);
      return res.status(500).json({ error: "Error técnico al eliminar la empresa." });
    }
    
    if (result.affectedRows === 0) return res.status(404).json({ error: "Empresa no encontrada." });

    res.json({ success: true, message: "Empresa y todos sus datos relacionados (productos, ventas, usuarios) han sido eliminados." });
  });
});

// --- CONFIGURACIÓN GLOBAL SAAS (Solo Super Admin) ---

router.get("/superadmin/config", verifySuperAdmin, (req: any, res: any) => {
  connection.query("SELECT * FROM plataforma_config WHERE id = 1", async (err: any, results: any) => {
    if (err) {
      console.error("[ERROR CONFIG GLOBAL]:", err);
      
      // Si el error es porque la tabla no existe, intentamos crearla al vuelo para evitar el bloqueo del usuario
      if (err.code === 'ER_NO_SUCH_TABLE') {
         console.log("Intentando crear tabla plataforma_config automáticamente...");
         const createQuery = `
           CREATE TABLE IF NOT EXISTS plataforma_config (
             id INT AUTO_INCREMENT PRIMARY KEY,
             wompi_public_key VARCHAR(255) DEFAULT '',
             wompi_private_key VARCHAR(255) DEFAULT '',
             wompi_integrity_secret VARCHAR(255) DEFAULT '',
             wompi_event_secret VARCHAR(255) DEFAULT '',
             precio_mes_centavos BIGINT DEFAULT 7000000,
             precio_semestre_centavos BIGINT DEFAULT 37800000,
             precio_anio_centavos BIGINT DEFAULT 67200000,
             ultima_actualizacion TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
           );
         `;
         connection.query(createQuery, (err2) => {
            if (err2) return res.status(500).json({ error: "Error fatal creando tabla de configuración" });
            connection.query("INSERT IGNORE INTO plataforma_config (id) VALUES (1)", () => {
               return res.json({ id: 1 }); // Retornar objeto vacío inicial
            });
         });
         return;
      }
      
      return res.status(500).json({ error: "Error obteniendo configuración global." });
    }
    res.json(results[0] || {});
  });
});

router.post("/superadmin/config", verifySuperAdmin, (req: any, res: any) => {
  const { 
    wompi_public_key, 
    wompi_private_key, 
    wompi_integrity_secret, 
    wompi_event_secret,
    precio_mes_centavos,
    precio_semestre_centavos,
    precio_anio_centavos
  } = req.body;

  const publicKeyLimpia = String(wompi_public_key || "").trim();
  const privateKeyLimpia = String(wompi_private_key || "").trim();
  const integrityLimpia = String(wompi_integrity_secret || "").trim();
  const eventSecretLimpia = String(wompi_event_secret || "").trim();

  if (publicKeyLimpia === LLAVE_WOMPI_EJEMPLO) {
    return res.status(400).json({
      error: "La llave pública ingresada corresponde a una llave de ejemplo inválida. Usa tu llave real pub_test_... o pub_prod_... de Wompi.",
    });
  }

  const query = `
    INSERT INTO plataforma_config (
      id,
      wompi_public_key,
      wompi_private_key,
      wompi_integrity_secret,
      wompi_event_secret,
      precio_mes_centavos,
      precio_semestre_centavos,
      precio_anio_centavos
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      wompi_public_key = VALUES(wompi_public_key),
      wompi_private_key = VALUES(wompi_private_key),
      wompi_integrity_secret = VALUES(wompi_integrity_secret),
      wompi_event_secret = VALUES(wompi_event_secret),
      precio_mes_centavos = VALUES(precio_mes_centavos),
      precio_semestre_centavos = VALUES(precio_semestre_centavos),
      precio_anio_centavos = VALUES(precio_anio_centavos)
  `;
  const params = [
    publicKeyLimpia,
    privateKeyLimpia,
    integrityLimpia,
    eventSecretLimpia,
    Number(precio_mes_centavos) > 0 ? Number(precio_mes_centavos) : 7000000,
    Number(precio_semestre_centavos) > 0 ? Number(precio_semestre_centavos) : 37800000,
    Number(precio_anio_centavos) > 0 ? Number(precio_anio_centavos) : 67200000,
  ];

  connection.query(query, params, (err: any) => {
    if (err) return res.status(500).json({ error: "Error actualizando configuración global." });
    res.json({ success: true, message: "Configuración de plataforma actualizada correctamente." });
  });
});

// Endpoint exclusivo Super Administrador: ACTIVACIÓN MANUAL (Para pagos en físico)
router.post("/superadmin/activar-manual", verifySuperAdmin, async (req: any, res: any) => {
  const empresaId = Number(req.body?.empresa_id);
  const dias = Number(req.body?.dias);
  const monto = req.body?.monto === undefined || req.body?.monto === "" ? 0 : Number(req.body.monto);

  if (!Number.isSafeInteger(empresaId) || empresaId < 1 || !Number.isSafeInteger(dias) || dias < 1 || dias > 3660) {
    return res.status(400).json({ error: "Datos inválidos: empresa_id debe ser un entero positivo y dias un entero entre 1 y 3660." });
  }
  if (!Number.isFinite(monto) || monto < 0 || monto > 1e12) {
    return res.status(400).json({ error: "El monto debe ser un número mayor o igual a cero." });
  }

  try {
    // Registro del pago y extensión de la suscripción en una sola transacción.
    const resultado = await activarManual(connection.promise(), {
      empresaId, dias, monto,
      operador: String(req.user?.username || "superadmin"),
      idOperacion: `MANUAL_${crypto.randomUUID()}`,
    });
    if (!resultado.ok) return res.status(404).json({ error: (resultado as any).motivo });
    res.json({ success: true, message: `Activación manual de ${dias} días para la empresa #${empresaId} completada exitosamente.` });
  } catch (err) {
    console.error("Error en activación manual:", err);
    res.status(500).json({ error: "Error técnico al registrar la activación manual." });
  }
});

// --- MÓDULO DE GASTOS / SALIDAS DE DINERO SAAS (SUPER ADMIN) ---
// La tabla saas_gastos la crea la migración 20261120_001_pagos_saas_eventos (no se hace DDL en peticiones).

// Listar todas las salidas de dinero
router.get("/superadmin/gastos", verifySuperAdmin, (req: any, res: any) => {
  connection.query(
    "SELECT * FROM saas_gastos ORDER BY fecha DESC, id DESC",
    (err: any, results: any[]) => {
      if (err) {
        console.error("Error consultando saas_gastos:", err);
        return res.status(500).json({ error: "Error consultando gastos SaaS" });
      }
      res.json(results || []);
    }
  );
});

// Crear nueva salida de dinero
router.post("/superadmin/gastos", verifySuperAdmin, (req: any, res: any) => {
  const { categoria, descripcion, monto, fecha, metodo_pago, comprobante_url } = req.body;

  if (!categoria || !descripcion || !monto) {
    return res.status(400).json({ error: "Categoría, descripción y monto son obligatorios." });
  }

  const montoNum = parseFloat(monto);
  if (isNaN(montoNum) || montoNum <= 0) {
    return res.status(400).json({ error: "El monto debe ser un valor numérico positivo." });
  }

  const fechaGasto = fecha || new Date().toISOString().slice(0, 10);
  const user = req.user?.username || "superadmin";

  const q = `
    INSERT INTO saas_gastos (categoria, descripcion, monto, fecha, metodo_pago, comprobante_url, creado_por)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `;

  connection.query(
    q,
    [categoria, descripcion, montoNum, fechaGasto, metodo_pago || "Transferencia", comprobante_url || null, user],
    (err: any, result: any) => {
      if (err) {
        console.error("Error registrando gasto SaaS:", err);
        return res.status(500).json({ error: "Error registrando la salida de dinero." });
      }
      res.json({
        success: true,
        id: result.insertId,
        message: "Salida de dinero registrada exitosamente."
      });
    }
  );
});

// Eliminar salida de dinero
router.delete("/superadmin/gastos/:id", verifySuperAdmin, (req: any, res: any) => {
  const { id } = req.params;
  connection.query("DELETE FROM saas_gastos WHERE id = ?", [id], (err: any, result: any) => {
    if (err) {
      console.error("Error eliminando gasto SaaS:", err);
      return res.status(500).json({ error: "Error al eliminar la salida de dinero." });
    }
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Registro no encontrado." });
    }
    res.json({ success: true, message: "Gasto eliminado exitosamente." });
  });
});

export default router;
