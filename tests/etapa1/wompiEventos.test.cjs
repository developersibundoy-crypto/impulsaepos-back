'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const {
  LLAVE_WOMPI_EJEMPLO,
  checksumEsperado,
  firmaValida,
  calcularFirmaIntegridadSaas,
  esLlavePublicaWompiValida,
  parsearReferencia,
  obtenerPlanPorCodigo,
  construirReferenciaSaas,
  resolverPlan,
  resolverPlanTienda
} = require('../../dist/services/wompiEventos');

async function testWompiService() {
  console.log('[TEST] Iniciando pruebas unitarias de WompiEventos...');

  const secreto = 'test_event_secret_12345';
  const eventoValido = {
    event: 'transaction.updated',
    data: {
      transaction: {
        id: '12345-67890-test',
        status: 'APPROVED',
        amount_in_cents: 7000000,
        currency: 'COP',
        reference: 'SUB_30_10_1700000000'
      }
    },
    timestamp: 1700000000,
    signature: {
      properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'],
      checksum: ''
    }
  };

  // 1. Cálculo correcto de checksum y defensas criptográficas
  const esperado = checksumEsperado(eventoValido, secreto);
  assert.ok(esperado && esperado.length === 64, 'El checksum esperado debe ser un SHA256 hex de 64 caracteres');
  assert.strictEqual(checksumEsperado(eventoValido, ''), null, 'checksumEsperado debe rechazar secreto vacío');

  // Rechazo de propiedades heredadas del prototipo y duplicadas
  const eventoProto = JSON.parse(JSON.stringify(eventoValido));
  eventoProto.signature.properties.push('transaction.toString');
  assert.strictEqual(checksumEsperado(eventoProto, secreto), null, 'Debe rechazar propiedades heredadas de Object.prototype');

  const eventoDup = JSON.parse(JSON.stringify(eventoValido));
  eventoDup.signature.properties.push('transaction.id');
  assert.strictEqual(checksumEsperado(eventoDup, secreto), null, 'Debe rechazar propiedades duplicadas');

  // 2. Firma válida e inválida
  eventoValido.signature.checksum = esperado;
  assert.strictEqual(firmaValida(eventoValido, secreto), true, 'La firma debe ser válida cuando coincide con el secreto');
  assert.strictEqual(firmaValida(eventoValido, ''), false, 'Firma debe fallar sin secreto');
  assert.strictEqual(firmaValida(eventoValido, 'secreto_falso'), false, 'Firma debe fallar con secreto equivocado');

  // 3. Payload alterado
  const eventoAlterado = JSON.parse(JSON.stringify(eventoValido));
  eventoAlterado.data.transaction.amount_in_cents = 100000;
  assert.strictEqual(firmaValida(eventoAlterado, secreto), false, 'Firma debe fallar si se altera el monto');

  // 4. Firma de integridad y validación de llave pública
  const refFirma = 'SUB_30_TIENDA_24_1732000000000';
  const firmaInt = calcularFirmaIntegridadSaas(refFirma, 14000000, 'COP', 'test_integrity_abc123');
  const firmaIntEsperada = crypto
    .createHash('sha256')
    .update(`${refFirma}14000000COPtest_integrity_abc123`)
    .digest('hex');
  assert.strictEqual(firmaInt, firmaIntEsperada, 'Firma de integridad SaaS debe coincidir con SHA256 oficial de Wompi');
  assert.throws(() => calcularFirmaIntegridadSaas('', 14000000, 'COP', 'secret'), /Parámetros inválidos/);
  assert.throws(() => calcularFirmaIntegridadSaas(refFirma, 0, 'COP', 'secret'), /Parámetros inválidos/);
  assert.throws(() => calcularFirmaIntegridadSaas(refFirma, 14000000, 'COP', ''), /Parámetros inválidos/);

  assert.strictEqual(esLlavePublicaWompiValida(LLAVE_WOMPI_EJEMPLO), false, 'Debe rechazar la llave de ejemplo hardcodeada');
  assert.strictEqual(esLlavePublicaWompiValida(''), false, 'Debe rechazar llave vacía');
  assert.strictEqual(esLlavePublicaWompiValida('pub_test_MiComercioReal12345'), true, 'Debe aceptar llave sandbox válida');
  assert.strictEqual(esLlavePublicaWompiValida('pub_prod_MiComercioReal12345'), true, 'Debe aceptar llave producción válida');

  // 5. Parseo de referencias (incluyendo espacios y rechazo de empresaId = 0)
  assert.deepStrictEqual(parsearReferencia('SUB_30_5_1732000000'), { empresaId: 5, diasDeclarados: 30, feDeclarada: false });
  assert.deepStrictEqual(parsearReferencia('  SUB_180_FE_12_1732000000  '), { empresaId: 12, diasDeclarados: 180, feDeclarada: true });
  assert.deepStrictEqual(parsearReferencia('SUB_LOGIN_7_1732000000'), { empresaId: 7, diasDeclarados: null, feDeclarada: false });
  assert.deepStrictEqual(parsearReferencia('SUB_TIENDA_30_8_1732000000'), { empresaId: 8, diasDeclarados: 30, feDeclarada: false, esTienda: true });
  assert.deepStrictEqual(parsearReferencia('SUB_TIENDA_8_1732000000'), { empresaId: 8, diasDeclarados: 30, feDeclarada: false, esTienda: true });
  assert.deepStrictEqual(parsearReferencia('SUB_30_FE_TIENDA_19_1732000000'), { empresaId: 19, diasDeclarados: 30, feDeclarada: true, incluyeTienda: true });

  // Rechazo estricto de empresaId = 0 y referencias inválidas
  assert.strictEqual(parsearReferencia('SUB_30_0_1732000000'), null, 'Debe rechazar empresaId = 0 en POS');
  assert.strictEqual(parsearReferencia('SUB_30_TIENDA_0_1732000000'), null, 'Debe rechazar empresaId = 0 en paquete Tienda');
  assert.strictEqual(parsearReferencia('SUB_TIENDA_30_0_1732000000'), null, 'Debe rechazar empresaId = 0 en complemento Tienda');
  assert.strictEqual(parsearReferencia('SUB_TIENDA_0_1732000000'), null, 'Debe rechazar empresaId = 0 en complemento Tienda simple');
  assert.strictEqual(parsearReferencia('SUB_LOGIN_0_1732000000'), null, 'Debe rechazar empresaId = 0 en login');
  assert.strictEqual(parsearReferencia('SUB_null_1732000000'), null, 'Debe rechazar empresaId null');
  assert.strictEqual(parsearReferencia('MALICIOSO_1_2'), null, 'Referencias desconocidas deben retornar null');

  // 6. Catálogo de planes por código y generación multi-empresa (round-trip)
  const precios = { mes: 7000000, semestre: 37800000, anio: 67200000 };
  const planTienda25 = obtenerPlanPorCodigo('30_TIENDA_FE', precios);
  assert.ok(planTienda25 && planTienda25.montoCentavos === 16000000 && planTienda25.fe && planTienda25.incluyeTienda);
  const refEmp25 = construirReferenciaSaas(planTienda25, 25, 1732000000000);
  assert.strictEqual(refEmp25, 'SUB_30_TIENDA_FE_25_1732000000000');
  assert.deepStrictEqual(parsearReferencia(refEmp25), { empresaId: 25, diasDeclarados: 30, feDeclarada: true, incluyeTienda: true });
  assert.throws(() => construirReferenciaSaas(planTienda25, 0), /empresaId inválido/);

  // 7. Resolución de planes por centavos, respaldo ante NaN y desempate por preferencia
  assert.deepStrictEqual(resolverPlan(7000000, precios), { dias: 30, fe: false });
  assert.deepStrictEqual(resolverPlan(54000000, precios), { dias: 180, fe: true });
  assert.strictEqual(resolverPlan(123456, precios), null, 'Montos extraños no deben asociarse a planes');
  assert.strictEqual(resolverPlan(0, precios), null, 'Monto 0 no es válido');
  assert.strictEqual(resolverPlan(-7000000, precios), null, 'Monto negativo no es válido');
  assert.strictEqual(resolverPlan(NaN, precios), null, 'Monto NaN no es válido');

  // Respaldo automático si plataforma_config viene con NaN o 0
  assert.deepStrictEqual(
    resolverPlan(7000000, { mes: NaN, semestre: 0, anio: NaN }),
    { dias: 30, fe: false },
    'Debe usar precios base de respaldo si plataforma_config viene con NaN/0'
  );

  // Desempate si el precio base coincide con el de Tienda ($140.000)
  const preciosColision = { mes: 14000000, semestre: 37800000, anio: 67200000 };
  assert.deepStrictEqual(
    resolverPlan(14000000, preciosColision, { feDeclarada: false, incluyeTienda: true }),
    { dias: 30, fe: false, tienda: true },
    'Con preferencia incluyeTienda debe resolver el plan Tienda aunque el precio base coincida'
  );

  // 8. Resolución de plan de Tienda Online ($70.000 COP / mes = 7.000.000 centavos)
  assert.deepStrictEqual(resolverPlanTienda(7000000), { dias: 30 });
  assert.strictEqual(resolverPlanTienda(5000000), null);
  assert.strictEqual(resolverPlanTienda(0), null);
  assert.strictEqual(resolverPlanTienda(NaN), null);

  // 9. Nuevos planes paquete: Tienda en Línea ($140k) y Tienda + Facturación Electrónica ($160k)
  assert.deepStrictEqual(parsearReferencia('SUB_30_TIENDA_15_1732000000'), { empresaId: 15, diasDeclarados: 30, feDeclarada: false, incluyeTienda: true });
  assert.deepStrictEqual(parsearReferencia('SUB_180_TIENDA_15_1732000000'), { empresaId: 15, diasDeclarados: 180, feDeclarada: false, incluyeTienda: true });
  assert.deepStrictEqual(parsearReferencia('SUB_365_TIENDA_15_1732000000'), { empresaId: 15, diasDeclarados: 365, feDeclarada: false, incluyeTienda: true });
  assert.deepStrictEqual(parsearReferencia('SUB_30_TIENDA_FE_15_1732000000'), { empresaId: 15, diasDeclarados: 30, feDeclarada: true, incluyeTienda: true });
  assert.deepStrictEqual(parsearReferencia('SUB_180_TIENDA_FE_15_1732000000'), { empresaId: 15, diasDeclarados: 180, feDeclarada: true, incluyeTienda: true });
  assert.deepStrictEqual(parsearReferencia('SUB_365_TIENDA_FE_15_1732000000'), { empresaId: 15, diasDeclarados: 365, feDeclarada: true, incluyeTienda: true });

  assert.deepStrictEqual(resolverPlan(14000000, precios), { dias: 30, fe: false, tienda: true });
  assert.deepStrictEqual(resolverPlan(75600000, precios), { dias: 180, fe: false, tienda: true });
  assert.deepStrictEqual(resolverPlan(134400000, precios), { dias: 365, fe: false, tienda: true });
  assert.deepStrictEqual(resolverPlan(16000000, precios), { dias: 30, fe: true, tienda: true });
  assert.deepStrictEqual(resolverPlan(86400000, precios), { dias: 180, fe: true, tienda: true });
  assert.deepStrictEqual(resolverPlan(153600000, precios), { dias: 365, fe: true, tienda: true });

  console.log('✅ [TEST] WompiEventos: Todas las aserciones pasaron correctamente.');
}

testWompiService().catch(err => {
  console.error('❌ [TEST] Error en WompiEventos:', err);
  process.exit(1);
});
