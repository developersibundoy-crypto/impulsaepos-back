import type { Pool } from "mysql2/promise";
import { parsearReferencia, resolverPlan, resolverPlanTienda, PreciosPlan } from "./wompiEventos";

export interface PagoAprobado {
  proveedor: "wompi";
  eventoId: string;
  referencia: unknown;
  montoCentavos: number;
  moneda: string;
}

export type ResultadoPago =
  | { estado: "aplicado"; empresaId: number; dias: number }
  | { estado: "conciliar" | "rechazado"; motivo: string }
  | { estado: "duplicado" };

const SQL_EXTENDER_SUSCRIPCION = `
  UPDATE empresas_suscritas
     SET estado = 'Active',
         fecha_vencimiento_suscripcion = CASE
           WHEN fecha_vencimiento_suscripcion < CURRENT_DATE() THEN DATE_ADD(CURRENT_DATE(), INTERVAL ? DAY)
           ELSE DATE_ADD(fecha_vencimiento_suscripcion, INTERVAL ? DAY)
         END
   WHERE id = ?`;

async function extenderTiendaOnline(conn: any, empresaId: number, dias: number, pago: PagoAprobado) {
  const [tiendaRow]: any = await conn.query(
    "SELECT id FROM tiendas WHERE empresa_id = ?",
    [empresaId]
  );
  if (tiendaRow.length === 0) {
    await conn.query(
      "INSERT INTO tiendas (empresa_id, slug, nombre, estado) VALUES (?, CONCAT('tienda-', ?), CONCAT('Tienda ', ?), 'borrador')",
      [empresaId, empresaId, empresaId]
    );
  }

  // Obtener última fecha de vencimiento vigente
  const [ultContrato]: any = await conn.query(
    "SELECT vence_en FROM tienda_contrataciones WHERE empresa_id = ? AND estado = 'vigente' ORDER BY vence_en DESC LIMIT 1 FOR UPDATE",
    [empresaId]
  );

  let venceEnStr: string;
  if (ultContrato.length > 0 && new Date(ultContrato[0].vence_en) >= new Date()) {
    const [calcDate]: any = await conn.query("SELECT DATE_ADD(?, INTERVAL ? DAY) as nueva_fecha", [ultContrato[0].vence_en, dias]);
    venceEnStr = calcDate[0].nueva_fecha;
  } else {
    const [calcDate]: any = await conn.query("SELECT DATE_ADD(CURRENT_DATE(), INTERVAL ? DAY) as nueva_fecha", [dias]);
    venceEnStr = calcDate[0].nueva_fecha;
  }

  await conn.query(
    `INSERT INTO tienda_contrataciones (empresa_id, desde, vence_en, estado, origen, referencia, monto_centavos)
     VALUES (?, CURRENT_DATE(), ?, 'vigente', 'suscripcion', ?, ?)`,
    [empresaId, venceEnStr, String(pago.referencia ?? "").slice(0, 100), pago.montoCentavos]
  );

  await conn.query(
    `INSERT INTO tienda_auditoria (empresa_id, entidad, accion, actor_tipo, actor_id, detalle)
     VALUES (?, 'contratacion', 'pago_suscripcion_wompi', 'wompi', NULL, ?)`,
    [empresaId, JSON.stringify({ dias, montoCentavos: pago.montoCentavos, transaccionId: pago.eventoId })]
  );
}

/**
 * Registra un pago aprobado y extiende la suscripción exactamente una vez.
 *
 * - La clave UNIQUE (proveedor, evento_id) de pagos_saas_eventos garantiza la idempotencia, incluso
 *   con reintentos o entregas concurrentes: el segundo intento espera, ve el duplicado y no suma.
 * - Evento y extensión se confirman en una sola transacción: no existe "pago registrado sin extender"
 *   ni "extendido sin registrar".
 * - Los días se deducen del importe pagado. Si el importe no corresponde a ningún plan, la moneda no es
 *   COP, la empresa no existe o la referencia contradice el importe, el evento se guarda como
 *   'conciliar' para revisión manual y NO se extiende nada.
 */
export async function registrarPagoAprobado(
  pool: Pool,
  pago: PagoAprobado,
  precios: PreciosPlan
): Promise<ResultadoPago> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const ref = parsearReferencia(pago.referencia);
    let empresaId: number | null = ref ? ref.empresaId : null;
    let dias: number | null = null;
    let activarTiendaConPos = false;
    let estado: "aplicado" | "conciliar" = "aplicado";
    let motivo: string | null = null;

    if (!ref) {
      estado = "conciliar"; motivo = "referencia no reconocida";
    } else if (pago.moneda !== "COP") {
      estado = "conciliar"; motivo = "moneda distinta de COP";
    } else if (ref.esTienda) {
      const planTienda = resolverPlanTienda(pago.montoCentavos);
      if (!planTienda) {
        estado = "conciliar"; motivo = "importe no corresponde a plan de tienda online";
      } else if (ref.diasDeclarados !== null && ref.diasDeclarados !== planTienda.dias) {
        estado = "conciliar"; motivo = "la referencia de tienda contradice el importe pagado";
      } else {
        dias = planTienda.dias;
      }
    } else {
      const plan = resolverPlan(pago.montoCentavos, precios, {
        feDeclarada: ref.feDeclarada,
        incluyeTienda: Boolean(ref.incluyeTienda),
      });
      if (!plan) {
        estado = "conciliar"; motivo = "importe no corresponde a ningún plan";
      } else if (
        ref.diasDeclarados !== null &&
        (ref.diasDeclarados !== plan.dias ||
          ref.feDeclarada !== plan.fe ||
          Boolean(ref.incluyeTienda) !== Boolean(plan.tienda))
      ) {
        estado = "conciliar"; motivo = "la referencia contradice el importe pagado";
      } else {
        dias = plan.dias;
        activarTiendaConPos = Boolean(plan.tienda);
      }
    }

    if (estado === "aplicado" && empresaId !== null) {
      // FOR UPDATE serializa renovaciones concurrentes de la misma empresa.
      const [emp]: any = await conn.query("SELECT id FROM empresas_suscritas WHERE id = ? FOR UPDATE", [empresaId]);
      if (emp.length !== 1) {
        estado = "conciliar"; motivo = "empresa inexistente"; dias = null;
      }
    }

    try {
      await conn.query(
        `INSERT INTO pagos_saas_eventos (proveedor, evento_id, referencia, empresa_id, monto_centavos, moneda, dias, estado, detalle)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          pago.proveedor, pago.eventoId, String(pago.referencia ?? "").slice(0, 255),
          empresaId,
          pago.montoCentavos, pago.moneda.slice(0, 3), dias, estado, motivo,
        ]
      );
    } catch (e: any) {
      if (e.code === "ER_DUP_ENTRY") {
        await conn.rollback();
        return { estado: "duplicado" };
      }
      throw e;
    }

    if (estado !== "aplicado" || empresaId === null || dias === null) {
      await conn.commit();
      return { estado: "conciliar", motivo: motivo || "requiere revisión" };
    }

    if (ref?.esTienda) {
      // Extensión / Contratación solo complemento Tienda Online ($70.000 COP / mes)
      await extenderTiendaOnline(conn, empresaId, dias, pago);
    } else {
      // Flujo Suscripción POS (Estándar, FE, Paquete Tienda o Paquete Tienda + FE)
      await conn.query(
        "INSERT INTO pagos_suscripcion (empresa_id, wompi_transaction_id, monto, dias_agregados, metodo_pago) VALUES (?, ?, ?, ?, 'Wompi')",
        [empresaId, pago.eventoId, pago.montoCentavos / 100, dias]
      );
      const [upd]: any = await conn.query(SQL_EXTENDER_SUSCRIPCION, [dias, dias, empresaId]);
      if (upd.affectedRows !== 1) throw new Error("No se pudo extender la suscripción");

      // Si el plan incluye Tienda en Línea ($140.000 o $160.000), activar/extender también Tienda Online atómicamente
      if (activarTiendaConPos) {
        await extenderTiendaOnline(conn, empresaId, dias, pago);
      }
    }

    await conn.commit();
    return { estado: "aplicado", empresaId, dias };
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

export interface ActivacionManual {
  empresaId: number;
  dias: number;
  monto: number;
  operador: string;
  idOperacion: string;
}

/** Activación manual (pago físico): registro y extensión atómicos, con identificador de operación único. */
export async function activarManual(pool: Pool, a: ActivacionManual): Promise<{ ok: true } | { ok: false; motivo: string }> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [emp]: any = await conn.query("SELECT id FROM empresas_suscritas WHERE id = ? FOR UPDATE", [a.empresaId]);
    if (emp.length !== 1) {
      await conn.rollback();
      return { ok: false, motivo: "Empresa no encontrada." };
    }
    await conn.query(
      "INSERT INTO pagos_suscripcion (empresa_id, wompi_transaction_id, monto, dias_agregados, metodo_pago) VALUES (?, ?, ?, ?, ?)",
      [a.empresaId, a.idOperacion, a.monto, a.dias, `Manual (${a.operador}`.slice(0, 98) + ")"]
    );
    await conn.query(SQL_EXTENDER_SUSCRIPCION, [a.dias, a.dias, a.empresaId]);
    await conn.commit();
    return { ok: true };
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
