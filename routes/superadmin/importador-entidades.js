const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const XLSX    = require('xlsx');
const pool    = require('../../db');
const { verificarCualquierToken, verificarClienteId } = require('./authMiddleware');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.use(verificarCualquierToken);

// ── Helpers ────────────────────────────────────────────────────────────────────

function leerArchivo(buffer) {
  const wb   = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const hoja = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(hoja, { header: 1, defval: '' });
}

function detectarEncabezado(filas) {
  let mejorIdx = 0, maxNoVacias = 0;
  filas.slice(0, 10).forEach((fila, i) => {
    const noVacias = fila.filter(c => c !== '' && c != null).length;
    if (noVacias > maxNoVacias) { maxNoVacias = noVacias; mejorIdx = i; }
  });
  return mejorIdx;
}

function txt(v) {
  if (v == null) return '';
  return String(v).trim();
}

function valPorCol(fila, nombreCol, encabezados, colPosMap) {
  if (colPosMap && colPosMap[nombreCol] !== undefined) {
    return txt(fila[colPosMap[nombreCol]] ?? '');
  }
  const idx = encabezados.indexOf(nombreCol);
  return idx >= 0 ? txt(fila[idx]) : '';
}

function buildFila(fila, mapeo, encabezados, colPosMap) {
  const out = {};
  for (const [campo, colExcel] of Object.entries(mapeo)) {
    if (colExcel) out[campo] = valPorCol(fila, colExcel, encabezados, colPosMap);
  }
  return out;
}

function analizarArchivo(buffer, filaEncabezadoManual = null) {
  const filas = leerArchivo(buffer);
  if (!filas.length) throw new Error('El archivo está vacío');
  const idxEnc = (filaEncabezadoManual != null && filaEncabezadoManual >= 0 && filaEncabezadoManual < filas.length)
    ? filaEncabezadoManual
    : detectarEncabezado(filas);
  const filaCruda = filas[idxEnc].map(c => txt(c));
  const colPosMap = {};
  filaCruda.forEach((c, i) => { if (c && !colPosMap[c]) colPosMap[c] = i; });
  const columnas  = filaCruda.filter(Boolean);
  const muestra   = filas.slice(idxEnc + 1, idxEnc + 6)
    .map(fila => columnas.map(col => txt(fila[colPosMap[col]] ?? '')));
  const dataFilas = filas.slice(idxEnc + 1).filter(f => f.some(c => c !== '' && c != null));
  return { columnas, muestra, total_filas: dataFilas.length, dataFilas, idxEnc, colPosMap };
}

// ══════════════════════════════════════════════════════════════════════════════
// CLIENTES — cuentas_corrientes_clientes
// ══════════════════════════════════════════════════════════════════════════════

// POST /clientes/:clienteId/analizar
router.post('/clientes/:clienteId/analizar', verificarClienteId, upload.single('archivo'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'No se recibió archivo' });
    const { columnas, muestra, total_filas } = analizarArchivo(req.file.buffer);
    res.json({ columnas, muestra, total_filas });
  } catch (err) {
    res.status(400).json({ mensaje: err.message });
  }
});

// POST /clientes/:clienteId/importar
router.post('/clientes/:clienteId/importar', verificarClienteId, upload.single('archivo'), async (req, res) => {
  const { clienteId } = req.params;
  let mapeo, conflicto;
  try {
    mapeo     = JSON.parse(req.body.mapeo || '{}');
    conflicto = req.body.conflicto || 'actualizar';
  } catch {
    return res.status(400).json({ mensaje: 'mapeo JSON inválido' });
  }
  if (!req.file) return res.status(400).json({ mensaje: 'No se recibió archivo' });

  let importados = 0, actualizados = 0, saltados = 0, errores = 0;

  try {
    const filaEncabezadoManual = req.body.filaEncabezado != null ? parseInt(req.body.filaEncabezado) : null;
    const { columnas, dataFilas, colPosMap } = analizarArchivo(req.file.buffer, filaEncabezadoManual);

    for (const fila of dataFilas) {
      try {
        const d = buildFila(fila, mapeo, columnas, colPosMap);
        const nombre = d.nombre || '';
        const cuit   = d.cuit   || '';
        if (!nombre) { errores++; continue; }

        // Buscar existente por CUIT (si hay) o por nombre
        const existeRes = await pool.query(
          `SELECT id FROM cuentas_corrientes_clientes
           WHERE cliente_id = $1
             AND CASE WHEN $2 != '' THEN comprador_cuit = $2
                                    ELSE comprador_nombre = $3 END
           LIMIT 1`,
          [clienteId, cuit, nombre]
        );

        if (existeRes.rows.length > 0) {
          if (conflicto === 'saltar') { saltados++; continue; }
          await pool.query(
            `UPDATE cuentas_corrientes_clientes SET
               comprador_nombre      = $1,
               comprador_cuit        = $2,
               comprador_razon_social= $3,
               comprador_email       = $4,
               comprador_telefono    = $5,
               comprador_whatsapp    = $6,
               comprador_direccion   = $7,
               comprador_ciudad      = $8,
               condicion_iva         = COALESCE(NULLIF($9,''), condicion_iva),
               limite_credito        = COALESCE(NULLIF($11,'')::numeric, limite_credito),
               plazo_pago_dias       = COALESCE(NULLIF($12,'')::int, plazo_pago_dias),
               descuento_especial    = COALESCE(NULLIF($13,'')::numeric, descuento_especial),
               modificado_en         = now()
             WHERE id = $10`,
            [nombre, cuit,
             d.razon_social      || '',
             d.email             || '',
             d.telefono          || '',
             d.whatsapp          || '',
             d.direccion         || '',
             d.ciudad            || '',
             d.condicion_iva     || '',
             existeRes.rows[0].id,
             d.limite_credito    || '',
             d.plazo_pago_dias   || '',
             d.descuento_especial|| '']
          );
          actualizados++;
        } else {
          await pool.query(
            `INSERT INTO cuentas_corrientes_clientes
               (cliente_id, comprador_nombre, comprador_cuit,
                comprador_razon_social, comprador_email,
                comprador_telefono, comprador_whatsapp,
                comprador_direccion, comprador_ciudad,
                condicion_iva,
                limite_credito, plazo_pago_dias, descuento_especial,
                activo, creado_en)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                     NULLIF($11,'')::numeric, NULLIF($12,'')::int, NULLIF($13,'')::numeric,
                     true, now())`,
            [clienteId, nombre, cuit,
             d.razon_social      || '',
             d.email             || '',
             d.telefono          || '',
             d.whatsapp          || '',
             d.direccion         || '',
             d.ciudad            || '',
             d.condicion_iva     || 'Consumidor Final',
             d.limite_credito    || '',
             d.plazo_pago_dias   || '',
             d.descuento_especial|| '']
          );
          importados++;
        }
      } catch (err) {
        console.error('Error fila cliente:', err.message);
        errores++;
      }
    }

    res.json({ importados, actualizados, saltados, errores });
  } catch (err) {
    console.error('Error importar clientes:', err.message);
    res.status(500).json({ mensaje: 'Error al importar', detalle: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// PROVEEDORES — tabla proveedores
// ══════════════════════════════════════════════════════════════════════════════

// POST /proveedores/:clienteId/analizar
router.post('/proveedores/:clienteId/analizar', verificarClienteId, upload.single('archivo'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'No se recibió archivo' });
    const { columnas, muestra, total_filas } = analizarArchivo(req.file.buffer);
    res.json({ columnas, muestra, total_filas });
  } catch (err) {
    res.status(400).json({ mensaje: err.message });
  }
});

// El mapeo se conserva; la revisión permite elegir una ficha existente por fila.
router.post('/proveedores/:clienteId/revisar-vinculos', verificarClienteId, upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'No se recibió archivo.' });
    const mapeo = JSON.parse(req.body.mapeo || '{}');
    const encabezado = req.body.filaEncabezado == null ? null : Number(req.body.filaEncabezado);
    const { columnas, dataFilas, colPosMap } = analizarArchivo(req.file.buffer, encabezado);
    const existentes = await pool.query('SELECT id,nombre,cuit FROM proveedores WHERE cliente_id=$1 AND activo=true ORDER BY nombre', [req.params.clienteId]);
    const filas = dataFilas.map((fila, indice) => ({ indice, ...buildFila(fila, mapeo, columnas, colPosMap) }));
    res.json({ filas, proveedores: existentes.rows });
  } catch { res.status(400).json({ mensaje: 'No se pudo revisar el archivo.' }); }
});

// POST /proveedores/:clienteId/importar
router.post('/proveedores/:clienteId/importar', verificarClienteId, upload.single('archivo'), async (req, res) => {
  const { clienteId } = req.params;
  let mapeo, conflicto, vinculos;
  try {
    mapeo     = JSON.parse(req.body.mapeo || '{}');
    conflicto = req.body.conflicto || 'actualizar';
    vinculos = JSON.parse(req.body.vinculos || '{}');
    if (!vinculos || typeof vinculos !== 'object' || Array.isArray(vinculos)) throw new Error('Vínculos inválidos');
    const elegidos = Object.values(vinculos).filter(Boolean).map(String);
    if (elegidos.some(id => !/^[1-9]\d*$/.test(id)) || new Set(elegidos).size !== elegidos.length) {
      return res.status(400).json({ mensaje: 'Cada ficha debe elegirse una sola vez.' });
    }
  } catch {
    return res.status(400).json({ mensaje: 'mapeo JSON inválido' });
  }
  if (!req.file) return res.status(400).json({ mensaje: 'No se recibió archivo' });

  let importados = 0, actualizados = 0, saltados = 0, errores = 0;

  try {
    const filaEncabezadoManual = req.body.filaEncabezado != null ? parseInt(req.body.filaEncabezado) : null;
    const { columnas, dataFilas, colPosMap } = analizarArchivo(req.file.buffer, filaEncabezadoManual);

    for (const [indice, fila] of dataFilas.entries()) {
      try {
        const d = buildFila(fila, mapeo, columnas, colPosMap);
        const nombre = d.nombre || '';
        const cuit   = d.cuit   || '';
        if (!nombre) { errores++; continue; }

        const elegido = vinculos[String(indice)];
        const existeRes = elegido ? await pool.query(
          'SELECT id, nombre FROM proveedores WHERE cliente_id=$1 AND id=$2 AND activo=true',
          [clienteId, elegido]
        ) : await pool.query(
          `SELECT id FROM proveedores
           WHERE cliente_id = $1
             AND CASE WHEN $2 != '' THEN cuit = $2
                                    ELSE nombre = $3 END
           LIMIT 1`,
          [clienteId, cuit, nombre]
        );
        if (elegido && !existeRes.rows.length) { errores++; continue; }

        if (existeRes.rows.length > 0) {
          if (!elegido && conflicto === 'saltar') { saltados++; continue; }
          await pool.query(
            `UPDATE proveedores SET
               nombre            = $1,
               cuit              = CASE WHEN $20 THEN COALESCE(NULLIF($2,''),cuit) ELSE $2 END,
               nombre_corto      = COALESCE(NULLIF($3,''), nombre_corto),
               email             = CASE WHEN $20 THEN COALESCE(NULLIF($4,''),email) ELSE $4 END,
               telefono          = CASE WHEN $20 THEN COALESCE(NULLIF($5,''),telefono) ELSE $5 END,
               whatsapp          = CASE WHEN $20 THEN COALESCE(NULLIF($6,''),whatsapp) ELSE $6 END,
               direccion         = CASE WHEN $20 THEN COALESCE(NULLIF($7,''),direccion) ELSE $7 END,
               ciudad            = CASE WHEN $20 THEN COALESCE(NULLIF($8,''),ciudad) ELSE $8 END,
               provincia         = CASE WHEN $20 THEN COALESCE(NULLIF($9,''),provincia) ELSE $9 END,
               contacto_nombre   = CASE WHEN $20 THEN COALESCE(NULLIF($10,''),contacto_nombre) ELSE $10 END,
               contacto_cargo    = CASE WHEN $20 THEN COALESCE(NULLIF($11,''),contacto_cargo) ELSE $11 END,
               condicion_iva     = COALESCE(NULLIF($12,''), condicion_iva),
               notas             = COALESCE(NULLIF($13,''), notas),
               descuento_general = COALESCE(NULLIF($14,'')::numeric, descuento_general),
               limite_credito    = COALESCE(NULLIF($15,'')::numeric, limite_credito),
               plazo_pago_dias   = COALESCE(NULLIF($16,'')::int, plazo_pago_dias),
               codigo_postal     = COALESCE(NULLIF($17,''), codigo_postal),
               sitio_web         = COALESCE(NULLIF($18,''), sitio_web),
               perc_iva_pct = COALESCE(NULLIF($21,'')::numeric, perc_iva_pct),
               perc_iibb_pct = COALESCE(NULLIF($22,'')::numeric, perc_iibb_pct),
               perc_municipal_pct = COALESCE(NULLIF($23,'')::numeric, perc_municipal_pct),
               ingresos_brutos = COALESCE(NULLIF($24,''), ingresos_brutos),
               registro_municipal = COALESCE(NULLIF($25,''), registro_municipal),
               modificado_en     = now()
             WHERE id = $19`,
            [elegido ? existeRes.rows[0].nombre : nombre, cuit,
             d.nombre_corto     || '',
             d.email            || '',
             d.telefono         || '',
             d.whatsapp         || '',
             d.direccion        || '',
             d.ciudad           || '',
             d.provincia        || '',
             d.contacto_nombre  || '',
             d.contacto_cargo   || '',
             d.condicion_iva    || '',
             d.notas            || '',
             d.descuento_general|| '',
             d.limite_credito   || '',
             d.plazo_pago_dias  || '',
             d.codigo_postal    || '',
             d.sitio_web        || '',
             existeRes.rows[0].id, Boolean(elegido),
             d.perc_iva_pct || '', d.perc_iibb_pct || '', d.perc_municipal_pct || '',
             d.ingresos_brutos || '', d.registro_municipal || '']
          );
          actualizados++;
        } else {
          await pool.query(
            `INSERT INTO proveedores
               (cliente_id, nombre, cuit, nombre_corto,
                email, telefono, whatsapp,
                direccion, ciudad, provincia,
                contacto_nombre, contacto_cargo,
                condicion_iva, notas,
                descuento_general, limite_credito, plazo_pago_dias,
                codigo_postal, sitio_web, perc_iva_pct, perc_iibb_pct, perc_municipal_pct, ingresos_brutos, registro_municipal,
                activo, creado_en)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
                     NULLIF($15,'')::numeric, NULLIF($16,'')::numeric, NULLIF($17,'')::int,
                     $18, $19, NULLIF($20,'')::numeric, NULLIF($21,'')::numeric, NULLIF($22,'')::numeric, $23, $24,
                     true, now())`,
            [clienteId, nombre, cuit,
             d.nombre_corto     || '',
             d.email            || '',
             d.telefono         || '',
             d.whatsapp         || '',
             d.direccion        || '',
             d.ciudad           || '',
             d.provincia        || '',
             d.contacto_nombre  || '',
             d.contacto_cargo   || '',
             d.condicion_iva    || 'Responsable Inscripto',
             d.notas            || '',
             d.descuento_general|| '',
             d.limite_credito   || '',
             d.plazo_pago_dias  || '',
             d.codigo_postal    || '',
             d.sitio_web        || '',
             d.perc_iva_pct || '', d.perc_iibb_pct || '', d.perc_municipal_pct || '',
             d.ingresos_brutos || '', d.registro_municipal || '']
          );
          importados++;
        }
      } catch (err) {
        console.error('Error fila proveedor:', err.message);
        errores++;
      }
    }

    res.json({ importados, actualizados, saltados, errores });
  } catch (err) {
    console.error('Error importar proveedores:', err.message);
    res.status(500).json({ mensaje: 'Error al importar', detalle: err.message });
  }
});

module.exports = router;
