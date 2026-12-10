import crypto from "crypto";

/**
 * Verificación, firma de integridad y validación de eventos de Wompi para el cobro SaaS.
 * Son funciones puras (sin acceso a base de datos) para poder probarlas de forma aislada.
 */

export interface WompiEvento {
  event?: string;
  data?: any;
  timestamp?: number;
  signature?: { properties?: string[]; checksum?: string };
}

// Propiedades que la firma debe cubrir obligatoriamente: id, estado e importe de la transacción.
const PROPIEDADES_OBLIGATORIAS = ["transaction.id", "transaction.status", "transaction.amount_in_cents"];

// Llave de ejemplo histórica que nunca corresponde a un comercio real de Wompi.
export const LLAVE_WOMPI_EJEMPLO = "pub_test_Q5yDA9xoKdePzhS8jA3I3nB0M2mJ4K6d";

function valorPorRuta(origen: any, ruta: string): string | null {
  let actual = origen;
  for (const clave of ruta.split(".")) {
    if (
      actual === null ||
      typeof actual !== "object" ||
      !Object.prototype.hasOwnProperty.call(actual, clave)
    ) {
      return null;
    }
    actual = actual[clave];
  }
  if (actual === null || actual === undefined || typeof actual === "object") return null;
  return String(actual);
}

/** Calcula el checksum que Wompi debió enviar: SHA256(valores firmados + timestamp + secreto de eventos). */
export function checksumEsperado(evento: WompiEvento, secreto: string): string | null {
  if (typeof secreto !== "string" || secreto.length === 0) return null;
  const props = evento?.signature?.properties;
  if (!Array.isArray(props) || props.length === 0 || props.length > 20) return null;
  if (new Set(props).size !== props.length) return null;
  if (!PROPIEDADES_OBLIGATORIAS.every((p) => props.includes(p))) return null;
  if (typeof evento.timestamp !== "number" || !Number.isFinite(evento.timestamp)) return null;

  let cadena = "";
  for (const prop of props) {
    if (typeof prop !== "string" || !/^[a-zA-Z0-9_.]+$/.test(prop)) return null;
    const valor = valorPorRuta(evento.data, prop);
    if (valor === null) return null;
    cadena += valor;
  }
  cadena += String(evento.timestamp) + secreto;
  return crypto.createHash("sha256").update(cadena).digest("hex");
}

/** Comparación en tiempo constante. Sin secreto configurado siempre devuelve false (falla cerrado). */
export function firmaValida(evento: WompiEvento, secreto: string): boolean {
  if (typeof secreto !== "string" || secreto.length === 0) return false;
  const esperado = checksumEsperado(evento, secreto);
  const recibido = evento?.signature?.checksum;
  if (!esperado || typeof recibido !== "string" || !/^[a-fA-F0-9]{64}$/.test(recibido)) return false;

  const bufEsperado = new Uint8Array(Buffer.from(esperado, "hex"));
  const bufRecibido = new Uint8Array(Buffer.from(recibido.toLowerCase(), "hex"));
  if (bufEsperado.byteLength !== bufRecibido.byteLength) return false;
  return crypto.timingSafeEqual(bufEsperado, bufRecibido);
}

/**
 * Calcula la firma de integridad obligatoria del Widget Checkout de Wompi:
 * SHA256(referencia + montoEnCentavos + moneda + secretoIntegridad).
 */
export function calcularFirmaIntegridadSaas(
  referencia: string,
  montoCentavos: number,
  moneda: string,
  secretoIntegridad: string
): string {
  const ref = typeof referencia === "string" ? referencia.trim() : "";
  const curr = typeof moneda === "string" ? moneda.trim().toUpperCase() : "";
  const secret = typeof secretoIntegridad === "string" ? secretoIntegridad.trim() : "";

  if (
    !ref ||
    !Number.isSafeInteger(montoCentavos) ||
    montoCentavos <= 0 ||
    !/^[A-Z]{3}$/.test(curr) ||
    !secret
  ) {
    throw new Error("Parámetros inválidos para generar la firma de integridad de Wompi.");
  }

  return crypto
    .createHash("sha256")
    .update(`${ref}${montoCentavos}${curr}${secret}`)
    .digest("hex");
}

/** Verifica que una llave pública de Wompi tenga formato válido y no sea la llave falsa de ejemplo. */
export function esLlavePublicaWompiValida(publicKey: unknown): boolean {
  if (typeof publicKey !== "string") return false;
  const key = publicKey.trim();
  if (!key || key === LLAVE_WOMPI_EJEMPLO) return false;
  return /^pub_(test|prod)_[A-Za-z0-9]{10,}$/.test(key);
}

export interface ReferenciaPago {
  empresaId: number;
  /** Días declarados en la referencia (solo formato nuevo). Se contrasta con el importe, no se confía en él. */
  diasDeclarados: number | null;
  feDeclarada: boolean;
  /** True solo para el complemento independiente de Tienda Online ($70.000/mes). */
  esTienda?: boolean;
  /** True para paquetes completos POS + Tienda ($140.000/mes) o POS + Tienda + FE ($160.000/mes). */
  incluyeTienda?: boolean;
}

function esEmpresaIdValido(empresaId: number): boolean {
  return Number.isSafeInteger(empresaId) && empresaId > 0 && empresaId <= 999999999;
}

/**
 * Formatos que emite el sistema actual:
 *  - SUB_TIENDA_<30|180|365>_<empresa>_<timestamp>          (Tienda Online Add-on)
 *  - SUB_TIENDA_<empresa>_<timestamp>                        (Tienda Online Add-on 30 días)
 *  - SUB_<30|180|365>[_TIENDA][_FE]_<empresa>_<timestamp>    (PricingPlans POS / FE / Tienda / Tienda+FE)
 *  - SUB_<empresa>_<timestamp>                               (Dashboard POS, formato antiguo)
 *  - SUB_LOGIN_<empresa>_<timestamp>                         (renovación desde el login)
 */
export function parsearReferencia(referencia: unknown): ReferenciaPago | null {
  if (typeof referencia !== "string") return null;
  const ref = referencia.trim();
  if (!ref || ref.length > 100) return null;

  // 1. Complemento Tienda Online ($70.000 COP / mes)
  let mTienda = /^SUB_TIENDA_(30|180|365)_(\d{1,9})_(\d{10,15})$/.exec(ref);
  if (mTienda) {
    const empresaId = Number(mTienda[2]);
    if (!esEmpresaIdValido(empresaId)) return null;
    return { empresaId, diasDeclarados: Number(mTienda[1]), feDeclarada: false, esTienda: true };
  }
  mTienda = /^SUB_TIENDA_(\d{1,9})_(\d{10,15})$/.exec(ref);
  if (mTienda) {
    const empresaId = Number(mTienda[1]);
    if (!esEmpresaIdValido(empresaId)) return null;
    return { empresaId, diasDeclarados: 30, feDeclarada: false, esTienda: true };
  }

  // 2. Suscripción POS Base / Facturación Electrónica / Tienda en Línea / Tienda + FE
  let m = /^SUB_(30|180|365)(_TIENDA)?(_FE)?_(\d{1,9})_(\d{10,15})$/.exec(ref);
  if (m) {
    const empresaId = Number(m[4]);
    if (!esEmpresaIdValido(empresaId)) return null;
    const res: ReferenciaPago = {
      empresaId,
      diasDeclarados: Number(m[1]),
      feDeclarada: Boolean(m[3]),
    };
    if (m[2]) res.incluyeTienda = true;
    return res;
  }

  // Variante tolerante en orden invertido (_FE_TIENDA)
  m = /^SUB_(30|180|365)_FE_TIENDA_(\d{1,9})_(\d{10,15})$/.exec(ref);
  if (m) {
    const empresaId = Number(m[2]);
    if (!esEmpresaIdValido(empresaId)) return null;
    return {
      empresaId,
      diasDeclarados: Number(m[1]),
      feDeclarada: true,
      incluyeTienda: true,
    };
  }

  m = /^SUB_LOGIN_(\d{1,9})_(\d{10,15})$/.exec(ref) || /^SUB_(\d{1,9})_(\d{10,15})$/.exec(ref);
  if (m) {
    const empresaId = Number(m[1]);
    if (!esEmpresaIdValido(empresaId)) return null;
    return { empresaId, diasDeclarados: null, feDeclarada: false };
  }
  return null;
}

export interface PreciosPlan {
  mes: number;
  semestre: number;
  anio: number;
}

export interface PreferenciaPlan {
  feDeclarada?: boolean;
  incluyeTienda?: boolean;
}

// Precios base de respaldo cuando plataforma_config no tiene valores válidos guardados.
export const PRECIOS_ESTANDAR_DEFAULT: Readonly<PreciosPlan> = {
  mes: 7000000,
  semestre: 37800000,
  anio: 67200000,
};

// Planes con facturación electrónica: mismos importes que ofrece PricingPlans.tsx.
export const PRECIOS_FE = { 30: 10000000, 180: 54000000, 365: 96000000 } as const;

// Planes paquete POS + Tienda en Línea ($140.000/mes, -10% semestral, -20% anual)
export const PRECIOS_TIENDA_COMBO = { 30: 14000000, 180: 75600000, 365: 134400000 } as const;

// Planes paquete POS + Tienda en Línea + Facturación Electrónica ($160.000/mes, -10% semestral, -20% anual)
export const PRECIOS_TIENDA_FE = { 30: 16000000, 180: 86400000, 365: 153600000 } as const;

// Precios oficiales complemento Tienda Online: $70.000 COP / mes
export const PRECIOS_TIENDA = { 30: 7000000, 180: 37800000, 365: 71400000 } as const;

export function normalizarPreciosBase(precios?: Partial<PreciosPlan> | null): PreciosPlan {
  const mes = Number(precios?.mes);
  const semestre = Number(precios?.semestre);
  const anio = Number(precios?.anio);
  return {
    mes: Number.isSafeInteger(mes) && mes > 0 ? mes : PRECIOS_ESTANDAR_DEFAULT.mes,
    semestre: Number.isSafeInteger(semestre) && semestre > 0 ? semestre : PRECIOS_ESTANDAR_DEFAULT.semestre,
    anio: Number.isSafeInteger(anio) && anio > 0 ? anio : PRECIOS_ESTANDAR_DEFAULT.anio,
  };
}

export interface DefinicionPlanSaas {
  codigo: string;
  prefijoReferencia: string;
  dias: number;
  montoCentavos: number;
  fe: boolean;
  esTiendaAddon: boolean;
  incluyeTienda: boolean;
  descripcion: string;
}

/**
 * Resuelve la definición oficial de un plan SaaS a partir de su código (p.ej. '30', '180_FE', '30_TIENDA', '365_TIENDA_FE', 'TIENDA_30').
 */
export function obtenerPlanPorCodigo(
  codigo: unknown,
  precios?: Partial<PreciosPlan> | null
): DefinicionPlanSaas | null {
  if (typeof codigo !== "string") return null;
  const code = codigo.trim().toUpperCase();
  const base = normalizarPreciosBase(precios);

  const tabla: Record<string, DefinicionPlanSaas> = {
    "30": { codigo: "30", prefijoReferencia: "SUB_30", dias: 30, montoCentavos: base.mes, fe: false, esTiendaAddon: false, incluyeTienda: false, descripcion: "Plan Mensual POS (30 días)" },
    "180": { codigo: "180", prefijoReferencia: "SUB_180", dias: 180, montoCentavos: base.semestre, fe: false, esTiendaAddon: false, incluyeTienda: false, descripcion: "Plan Semestral POS (180 días)" },
    "365": { codigo: "365", prefijoReferencia: "SUB_365", dias: 365, montoCentavos: base.anio, fe: false, esTiendaAddon: false, incluyeTienda: false, descripcion: "Plan Anual POS (365 días)" },

    "30_FE": { codigo: "30_FE", prefijoReferencia: "SUB_30_FE", dias: 30, montoCentavos: PRECIOS_FE[30], fe: true, esTiendaAddon: false, incluyeTienda: false, descripcion: "Plan Mensual POS + Facturación Electrónica" },
    "180_FE": { codigo: "180_FE", prefijoReferencia: "SUB_180_FE", dias: 180, montoCentavos: PRECIOS_FE[180], fe: true, esTiendaAddon: false, incluyeTienda: false, descripcion: "Plan Semestral POS + Facturación Electrónica" },
    "365_FE": { codigo: "365_FE", prefijoReferencia: "SUB_365_FE", dias: 365, montoCentavos: PRECIOS_FE[365], fe: true, esTiendaAddon: false, incluyeTienda: false, descripcion: "Plan Anual POS + Facturación Electrónica" },

    "30_TIENDA": { codigo: "30_TIENDA", prefijoReferencia: "SUB_30_TIENDA", dias: 30, montoCentavos: PRECIOS_TIENDA_COMBO[30], fe: false, esTiendaAddon: false, incluyeTienda: true, descripcion: "Plan Mensual POS + Tienda en Línea" },
    "180_TIENDA": { codigo: "180_TIENDA", prefijoReferencia: "SUB_180_TIENDA", dias: 180, montoCentavos: PRECIOS_TIENDA_COMBO[180], fe: false, esTiendaAddon: false, incluyeTienda: true, descripcion: "Plan Semestral POS + Tienda en Línea" },
    "365_TIENDA": { codigo: "365_TIENDA", prefijoReferencia: "SUB_365_TIENDA", dias: 365, montoCentavos: PRECIOS_TIENDA_COMBO[365], fe: false, esTiendaAddon: false, incluyeTienda: true, descripcion: "Plan Anual POS + Tienda en Línea" },

    "30_TIENDA_FE": { codigo: "30_TIENDA_FE", prefijoReferencia: "SUB_30_TIENDA_FE", dias: 30, montoCentavos: PRECIOS_TIENDA_FE[30], fe: true, esTiendaAddon: false, incluyeTienda: true, descripcion: "Plan Mensual POS + Tienda en Línea + FE" },
    "180_TIENDA_FE": { codigo: "180_TIENDA_FE", prefijoReferencia: "SUB_180_TIENDA_FE", dias: 180, montoCentavos: PRECIOS_TIENDA_FE[180], fe: true, esTiendaAddon: false, incluyeTienda: true, descripcion: "Plan Semestral POS + Tienda en Línea + FE" },
    "365_TIENDA_FE": { codigo: "365_TIENDA_FE", prefijoReferencia: "SUB_365_TIENDA_FE", dias: 365, montoCentavos: PRECIOS_TIENDA_FE[365], fe: true, esTiendaAddon: false, incluyeTienda: true, descripcion: "Plan Anual POS + Tienda en Línea + FE" },

    "TIENDA_30": { codigo: "TIENDA_30", prefijoReferencia: "SUB_TIENDA_30", dias: 30, montoCentavos: PRECIOS_TIENDA[30], fe: false, esTiendaAddon: true, incluyeTienda: true, descripcion: "Complemento Tienda Online (30 días)" },
    "TIENDA_180": { codigo: "TIENDA_180", prefijoReferencia: "SUB_TIENDA_180", dias: 180, montoCentavos: PRECIOS_TIENDA[180], fe: false, esTiendaAddon: true, incluyeTienda: true, descripcion: "Complemento Tienda Online (180 días)" },
    "TIENDA_365": { codigo: "TIENDA_365", prefijoReferencia: "SUB_TIENDA_365", dias: 365, montoCentavos: PRECIOS_TIENDA[365], fe: false, esTiendaAddon: true, incluyeTienda: true, descripcion: "Complemento Tienda Online (365 días)" },
  };

  return tabla[code] || null;
}

/** Construye una referencia SaaS canónica para una empresa específica (siempre empresaId > 0). */
export function construirReferenciaSaas(
  plan: DefinicionPlanSaas,
  empresaId: number,
  timestampMs: number = Date.now()
): string {
  if (!esEmpresaIdValido(empresaId)) {
    throw new Error("empresaId inválido para construir la referencia de pago.");
  }
  const ts = Math.trunc(timestampMs);
  if (!Number.isSafeInteger(ts) || String(ts).length < 10 || String(ts).length > 15) {
    throw new Error("timestamp inválido para construir la referencia de pago.");
  }
  return `${plan.prefijoReferencia}_${empresaId}_${ts}`;
}

export function resolverPlanTienda(montoCentavos: number): { dias: number } | null {
  if (!Number.isSafeInteger(montoCentavos) || montoCentavos <= 0) return null;
  if (montoCentavos === PRECIOS_TIENDA[30]) return { dias: 30 };
  if (montoCentavos === PRECIOS_TIENDA[180]) return { dias: 180 };
  if (montoCentavos === PRECIOS_TIENDA[365]) return { dias: 365 };
  return null;
}

/** Resuelve el plan por el importe pagado (centavos). Los días jamás se toman de la referencia. */
export function resolverPlan(
  montoCentavos: number,
  precios: PreciosPlan,
  preferencia?: PreferenciaPlan
): { dias: number; fe: boolean; tienda?: boolean } | null {
  if (!Number.isSafeInteger(montoCentavos) || montoCentavos <= 0) return null;
  const preciosSeguros = normalizarPreciosBase(precios);

  const catalogo: { dias: number; fe: boolean; tienda?: boolean; centavos: number }[] = [
    { dias: 30, fe: false, centavos: preciosSeguros.mes },
    { dias: 180, fe: false, centavos: preciosSeguros.semestre },
    { dias: 365, fe: false, centavos: preciosSeguros.anio },
    { dias: 30, fe: true, centavos: PRECIOS_FE[30] },
    { dias: 180, fe: true, centavos: PRECIOS_FE[180] },
    { dias: 365, fe: true, centavos: PRECIOS_FE[365] },
    { dias: 30, fe: false, tienda: true, centavos: PRECIOS_TIENDA_COMBO[30] },
    { dias: 180, fe: false, tienda: true, centavos: PRECIOS_TIENDA_COMBO[180] },
    { dias: 365, fe: false, tienda: true, centavos: PRECIOS_TIENDA_COMBO[365] },
    { dias: 30, fe: true, tienda: true, centavos: PRECIOS_TIENDA_FE[30] },
    { dias: 180, fe: true, tienda: true, centavos: PRECIOS_TIENDA_FE[180] },
    { dias: 365, fe: true, tienda: true, centavos: PRECIOS_TIENDA_FE[365] },
  ];

  const coincidencias = catalogo.filter(
    (p) => Number.isSafeInteger(p.centavos) && p.centavos > 0 && p.centavos === montoCentavos
  );
  if (coincidencias.length === 0) return null;

  let plan = coincidencias[0];
  if (coincidencias.length > 1 && preferencia) {
    const preferido = coincidencias.find(
      (p) =>
        p.fe === Boolean(preferencia.feDeclarada) &&
        Boolean(p.tienda) === Boolean(preferencia.incluyeTienda)
    );
    if (preferido) plan = preferido;
  }

  return plan.tienda ? { dias: plan.dias, fe: plan.fe, tienda: true } : { dias: plan.dias, fe: plan.fe };
}
