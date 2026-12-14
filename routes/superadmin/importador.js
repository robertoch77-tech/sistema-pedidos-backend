const express  = require('express');
const router   = express.Router();
const multer   = require('multer');
const XLSX     = require('xlsx');
const bcrypt   = require('bcryptjs');
const pool     = require('../../db');
const { verificarCualquierToken, verificarClienteId, verificarClienteIdBody } = require('./authMiddleware');
const { registrarCambios, registrarEvento } = require('./historial-helper');
const { registroProducto, escribirProducto, fijarRegistro, guardarEvidencia } = require('./registro-productos');
const { buildSearchConditions } = require('./search-helper');
const { parseNumeroImportacion, parsePorcentajeImportacion } = require('../../utils/parseNumeroImportacion');

// ── Multer en memoria ─────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
  fileFilter: (req, file, cb) => {
    const ok = /\.(xls|xlsx)$/i.test(file.originalname);
    cb(ok ? null : new Error('Solo se aceptan archivos .xls y .xlsx'), ok);
  },
});

// ── Asegurar tablas ───────────────────────────────────────────
async function asegurarTablas() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS proveedores (
        id           BIGSERIAL PRIMARY KEY,
        cliente_id   BIGINT NOT NULL,
        nombre       TEXT   NOT NULL,
        activo       BOOLEAN DEFAULT true,
        creado_en    TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Agregar constraint si no existe
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname='proveedores_cliente_nombre_uq'
        ) THEN
          ALTER TABLE proveedores ADD CONSTRAINT proveedores_cliente_nombre_uq UNIQUE(cliente_id, nombre);
        END IF;
      END $$
    `).catch(() => {});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS proveedores_mapeo_excel (
        id              BIGSERIAL PRIMARY KEY,
        cliente_id      BIGINT NOT NULL,
        proveedor_id    BIGINT NOT NULL,
        proveedor_nombre TEXT,
        mapeo           JSONB  NOT NULL,
        fila_encabezado INT    DEFAULT 0,
        actualizado_en  TIMESTAMPTZ DEFAULT now()
      )
    `);
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname='prov_mapeo_cli_prov_uq'
        ) THEN
          ALTER TABLE proveedores_mapeo_excel ADD CONSTRAINT prov_mapeo_cli_prov_uq UNIQUE(cliente_id, proveedor_id);
        END IF;
      END $$
    `).catch(() => {});
    // Columnas opcionales que pueden no existir en tablas ya creadas
    const colsExtra = [
      ['proveedores_mapeo_excel', 'mapeo',            "JSONB NOT NULL DEFAULT '{}'::jsonb"],
      ['proveedores_mapeo_excel', 'proveedor_nombre', 'TEXT'],
      ['proveedores_mapeo_excel', 'fila_encabezado',  'INT DEFAULT 0'],
      ['proveedores_mapeo_excel', 'actualizado_en',   'TIMESTAMPTZ DEFAULT now()'],
      ['proveedores_mapeo_excel', 'perfiles_por_rubro', "JSONB NOT NULL DEFAULT '{}'::jsonb"],
      ['proveedores_mapeo_excel', 'perfiles_por_marca', "JSONB NOT NULL DEFAULT '{}'::jsonb"],
      ['productos_propios', 'precio_costo_anterior', 'NUMERIC DEFAULT 0'],
      ['productos_propios', 'unidad_medida',         'TEXT'],
      ['productos_propios', 'ean',                   'TEXT'],
      ['productos_propios', 'proveedor_id',           'BIGINT'],
      ['productos_propios', 'modificado_en',          'TIMESTAMPTZ DEFAULT now()'],
      ['productos_propios', 'descripcion_corta',     'TEXT'],
      ['productos_propios', 'rubro',                 'TEXT'],
      ['productos_propios', 'tipo',                  'TEXT'],
      ['productos_propios', 'precio_costo_final',    'NUMERIC DEFAULT 0'],
      ['productos_propios', 'precio_venta_1',        'NUMERIC DEFAULT 0'],
      ['productos_propios', 'precio_venta_2',        'NUMERIC DEFAULT 0'],
      ['productos_propios', 'precio_venta_final',    'NUMERIC DEFAULT 0'],
      ['productos_propios', 'alicuota_iva',          'NUMERIC DEFAULT 0'],
      ['productos_propios', 'imagen_url',            'TEXT'],
      ['productos_propios', 'stock_actual',          'NUMERIC DEFAULT 0'],
      ['productos_propios', 'dto_1',               'NUMERIC DEFAULT 0'],
      ['productos_propios', 'dto_2',               'NUMERIC DEFAULT 0'],
      ['productos_propios', 'dto_3',               'NUMERIC DEFAULT 0'],
      ['productos_propios', 'dto_4',               'NUMERIC DEFAULT 0'],
      ['productos_propios', 'imp_1',               'NUMERIC DEFAULT 0'],
      ['productos_propios', 'imp_2',               'NUMERIC DEFAULT 0'],
      ['productos_propios', 'utilidad_1',          'NUMERIC DEFAULT 0'],
      ['productos_propios', 'utilidad_2',          'NUMERIC DEFAULT 0'],
      ['productos_propios', 'utilidad_3',          'NUMERIC DEFAULT 0'],
      ['productos_propios', 'precio_venta_3',      'NUMERIC DEFAULT 0'],
      ['productos_propios', 'punto_reposicion',    'NUMERIC DEFAULT 0'],
      ['productos_propios', 'destacado',          'BOOLEAN DEFAULT false'],
      ['productos_propios', 'visible_catalogo',   'BOOLEAN DEFAULT true'],
      ['productos_propios', 'imagen_url',         'TEXT'],
      ['importaciones_historial', 'total_excel',  'INT DEFAULT 0'],
      ['importaciones_historial', 'nuevos',        'INT DEFAULT 0'],
      ['importaciones_historial', 'subieron',      'INT DEFAULT 0'],
      ['importaciones_historial', 'bajaron',       'INT DEFAULT 0'],
      ['importaciones_historial', 'sin_cambio',    'INT DEFAULT 0'],
      ['importaciones_historial', 'quitados',      'INT DEFAULT 0'],
      ['importaciones_historial', 'aplicados',     'INT DEFAULT 0'],
      ['importaciones_historial', 'errores',       'INT DEFAULT 0'],
      ['importaciones_historial', 'proveedor_id',  'BIGINT'],
      ['importaciones_detalle', 'importacion_id',       'BIGINT'],
      ['importaciones_detalle', 'proveedor_id',         'BIGINT'],
      ['importaciones_detalle', 'codigo',               'TEXT'],
      ['importaciones_detalle', 'descripcion',          'TEXT'],
      ['importaciones_detalle', 'precio_anterior',      'NUMERIC'],
      ['importaciones_detalle', 'precio_nuevo',         'NUMERIC'],
      ['importaciones_detalle', 'variacion_porcentaje', 'NUMERIC'],
      ['importaciones_detalle', 'tipo',                 'TEXT'],
    ];
    for (const [tabla, col, tipo] of colsExtra) {
      await pool.query(`ALTER TABLE ${tabla} ADD COLUMN IF NOT EXISTS ${col} ${tipo}`).catch(() => {});
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS productos_propios_precios (
        id                    BIGSERIAL PRIMARY KEY,
        producto_id           BIGINT NOT NULL,
        cliente_id            BIGINT NOT NULL,
        precio_costo_anterior NUMERIC DEFAULT 0,
        precio_venta_anterior NUMERIC DEFAULT 0,
        fecha                 TIMESTAMPTZ DEFAULT now()
      )
    `).catch(() => {});
    await pool.query(`
      CREATE TABLE IF NOT EXISTS importaciones_historial (
        id              BIGSERIAL PRIMARY KEY,
        cliente_id      BIGINT NOT NULL,
        proveedor_id    BIGINT NOT NULL,
        total_excel     INT DEFAULT 0,
        nuevos          INT DEFAULT 0,
        subieron        INT DEFAULT 0,
        bajaron         INT DEFAULT 0,
        sin_cambio      INT DEFAULT 0,
        quitados        INT DEFAULT 0,
        aplicados       INT DEFAULT 0,
        errores         INT DEFAULT 0,
        creado_en       TIMESTAMPTZ DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS importaciones_v2_operaciones (
        id              UUID PRIMARY KEY,
        cliente_id      BIGINT NOT NULL,
        proveedor       TEXT,
        estado          TEXT NOT NULL DEFAULT 'en_curso',
        filas_evaluadas INT NOT NULL DEFAULT 0,
        resultado       JSONB,
        error           TEXT,
        creado_en       TIMESTAMPTZ NOT NULL DEFAULT now(),
        actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS importaciones_detalle (
        id                   BIGSERIAL PRIMARY KEY,
        importacion_id       BIGINT NOT NULL,
        cliente_id           BIGINT NOT NULL,
        proveedor_id         BIGINT NOT NULL,
        codigo               TEXT,
        descripcion          TEXT,
        precio_anterior      NUMERIC,
        precio_nuevo         NUMERIC,
        variacion_porcentaje NUMERIC,
        tipo                 TEXT,
        creado_en            TIMESTAMPTZ DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS productos_propios (
        id                    BIGSERIAL PRIMARY KEY,
        cliente_id            BIGINT NOT NULL,
        proveedor_id          BIGINT,
        codigo                TEXT,
        descripcion           TEXT   NOT NULL,
        marca                 TEXT,
        unidad_medida         TEXT,
        ean                   TEXT,
        precio_costo          NUMERIC DEFAULT 0,
        precio_costo_anterior NUMERIC DEFAULT 0,
        precio_venta          NUMERIC DEFAULT 0,
        stock_actual          NUMERIC DEFAULT 0,
        stock_minimo          NUMERIC DEFAULT 0,
        activo                BOOLEAN DEFAULT true,
        creado_en             TIMESTAMPTZ DEFAULT now(),
        modificado_en         TIMESTAMPTZ DEFAULT now()
      )
    `);
  } catch (err) {
    console.error('Importador: error al asegurar tablas:', err.message);
  }
}
asegurarTablas();

// ── Temp file cache (30 min TTL) ─────────────────────────────
const tempFiles = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [id, f] of tempFiles) if (f.expires < now) tempFiles.delete(id);
}, 5 * 60 * 1000);

function genTempId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}
function calcPrefix(nombre) {
  return (nombre || '').trim().split(/\s+/).map(w => (w[0] || '').toUpperCase()).join('');
}

// ── Helpers ───────────────────────────────────────────────────

// Leer Excel y devolver array de filas (cada fila es array de valores)
function leerExcel(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
}

// Detectar la fila con más celdas no vacías (probable encabezado)
function detectarEncabezado(filas) {
  let mejorFila = 0, maxNoVacias = 0;
  filas.forEach((fila, idx) => {
    const noVacias = fila.filter(c => c !== '' && c != null).length;
    if (noVacias > maxNoVacias) { maxNoVacias = noVacias; mejorFila = idx; }
  });
  return mejorFila;
}

function val(fila, columna, encabezados) {
  if (!columna) return '';
  const idx = encabezados.indexOf(columna);
  if (idx === -1) return '';
  const v = fila[idx];
  return v === undefined || v === null ? '' : String(v).trim();
}

function numVal(fila, columna, encabezados) {
  const s = val(fila, columna, encabezados);
  const n = parseFloat(s.replace(/[^0-9.,]/g, '').replace(',', '.'));
  return isNaN(n) ? null : n;
}

const CAMPOS_NUMERICOS_V2 = [
  { campo: 'precio_costo',     mapeo: 'precio_costo',   label: 'Precio costo' },
  { campo: 'precio_venta_1',   mapeo: 'precio_venta_1', label: 'Precio venta 1' },
  { campo: 'precio_venta_2',   mapeo: 'precio_venta_2', label: 'Precio venta 2' },
  { campo: 'precio_venta_3',   mapeo: 'precio_venta_3', label: 'Precio venta 3' },
  { campo: 'dto_1',            mapeo: 'descuento_1',    label: 'Descuento 1%', porcentaje: true },
  { campo: 'dto_2',            mapeo: 'descuento_2',    label: 'Descuento 2%', porcentaje: true },
  { campo: 'dto_3',            mapeo: 'descuento_3',    label: 'Descuento 3%', porcentaje: true },
  { campo: 'alicuota_iva',     mapeo: 'iva',            label: 'IVA%', porcentaje: true },
  { campo: 'stock_actual',     mapeo: 'stock',          label: 'Stock' },
  { campo: 'stock_minimo',     mapeo: 'stock_minimo',   label: 'Stock mínimo' },
  { campo: 'utilidad_1',       mapeo: 'utilidad_1',     label: 'Utilidad 1%', porcentaje: true },
  { campo: 'utilidad_2',       mapeo: 'utilidad_2',     label: 'Utilidad 2%', porcentaje: true },
  { campo: 'utilidad_3',       mapeo: 'utilidad_3',     label: 'Utilidad 3%', porcentaje: true },
];

function celdaExcelImportacion(hojaExcel, filaExcel, indiceColumna) {
  if (!hojaExcel) return null;
  const rango = hojaExcel['!ref']
    ? XLSX.utils.decode_range(hojaExcel['!ref'])
    : { s: { r: 0, c: 0 } };
  const direccion = XLSX.utils.encode_cell({
    r: rango.s.r + filaExcel - 1,
    c: rango.s.c + indiceColumna,
  });
  return hojaExcel[direccion] || null;
}

function leerNumerosV2(fila, mapeo, encabezados, hoja, filaExcel, hojaExcel = null) {
  const valores = {};
  const celdas = [];
  const faltantes = [];
  const errores = [];

  for (const def of CAMPOS_NUMERICOS_V2) {
    const columna = mapeo[def.mapeo];
    if (!columna) {
      valores[def.campo] = null;
      continue;
    }

    const idx = encabezados.indexOf(columna);
    if (idx === -1) {
      valores[def.campo] = null;
      faltantes.push(def);
      continue;
    }

    const parsed = def.porcentaje
      ? parsePorcentajeImportacion(fila[idx], celdaExcelImportacion(hojaExcel, filaExcel, idx))
      : parseNumeroImportacion(fila[idx]);
    valores[def.campo] = parsed.estado === 'valido' ? parsed.valor : null;
    if (parsed.estado === 'vacio') faltantes.push(def);
    celdas.push({
      hoja, fila: filaExcel, columna, campo: def.campo, label: def.label,
      valor_original: parsed.original,
      valor_interpretado: parsed.estado === 'valido' ? parsed.valor : null,
      estado: parsed.estado,
    });
    if (parsed.estado === 'invalido') {
      errores.push({
        hoja, fila: filaExcel, columna, campo: def.campo,
        valor_original: parsed.original, motivo: parsed.motivo, etapa: 'validacion',
      });
    }
  }

  return { valores, celdas, errores, faltantes };
}

// ── Middleware de auth (aplica a todas las rutas) ─────────────
router.use(verificarCualquierToken);
require('./costos-proveedor').rutasCostos(router, { pool, upload, verificarClienteId, detectarEncabezado, calcPCF, val, calcPrefix, identidadExcelImportacion, mapearProductosPorCodigo, resolverDestinoImportacion, candidatosCodigoImportacion });

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 1 — POST /analizar
// ═══════════════════════════════════════════════════════════════
router.post('/analizar', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'Se requiere un archivo Excel' });

    const filas = leerExcel(req.file.buffer);
    if (!filas.length) return res.status(400).json({ mensaje: 'El archivo está vacío' });

    const filaEnc = detectarEncabezado(filas);
    const columnasConIdx = filas[filaEnc]
      .map((c, i) => ({ nombre: String(c ?? '').trim().replace('[object Object]', ''), idx: i }))
      .filter(({ nombre }) => nombre !== '');
    const columnas = columnasConIdx.map(c => c.nombre);

    const datos = filas.slice(filaEnc + 1).filter(f => f.some(c => c !== '' && c != null));
    const muestra = datos.slice(0, 5).map(fila =>
      Object.fromEntries(columnasConIdx.map(({ nombre, idx }) => [nombre, fila[idx] != null ? String(fila[idx]) : '']))
    );

    res.json({
      columnas,
      fila_encabezado: filaEnc,
      muestra,
      total_filas: datos.length,
    });
  } catch (err) {
    console.error('POST /analizar error:', err.message);
    res.status(500).json({ mensaje: 'Error al analizar el archivo', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 2 — POST /mapear
// ═══════════════════════════════════════════════════════════════
router.post('/mapear', verificarClienteIdBody, async (req, res) => {
  try {
    const { cliente_id, proveedor_nombre, mapeo, fila_encabezado = 0, perfiles_por_rubro, perfiles_por_marca } = req.body;
    const perfilesRubroJson = perfiles_por_rubro === undefined ? null : JSON.stringify(normalizarPerfilesMapeo(perfiles_por_rubro));
    const perfilesMarcaJson = perfiles_por_marca === undefined ? null : JSON.stringify(normalizarPerfilesMapeo(perfiles_por_marca));
    if (!cliente_id || !proveedor_nombre || !mapeo) {
      return res.status(400).json({ mensaje: 'Faltan campos obligatorios' });
    }

    // Crear o recuperar proveedor (sin ON CONFLICT para compatibilidad)
    let proveedor_id;
    const provExiste = await pool.query(
      'SELECT id FROM proveedores WHERE cliente_id=$1 AND LOWER(nombre)=LOWER($2) LIMIT 1',
      [cliente_id, proveedor_nombre.trim()]
    );
    if (provExiste.rows[0]) {
      proveedor_id = provExiste.rows[0].id;
      await pool.query('UPDATE proveedores SET activo=true WHERE id=$1 AND cliente_id=$2', [proveedor_id, cliente_id]);
    } else {
      const ins = await pool.query(
        'INSERT INTO proveedores (cliente_id, nombre, activo) VALUES ($1,$2,true) RETURNING id',
        [cliente_id, proveedor_nombre.trim()]
      );
      proveedor_id = ins.rows[0].id;
    }

    // Guardar mapeo (upsert manual)
    const mapeoExiste = await pool.query(
      'SELECT id FROM proveedores_mapeo_excel WHERE cliente_id=$1 AND proveedor_id=$2 LIMIT 1',
      [cliente_id, proveedor_id]
    );
    if (mapeoExiste.rows[0]) {
      await pool.query(
        `UPDATE proveedores_mapeo_excel
         SET mapeo=$1, fila_encabezado=$2, proveedor_nombre=$3,
             perfiles_por_rubro=COALESCE($4::jsonb, perfiles_por_rubro),
             perfiles_por_marca=COALESCE($5::jsonb, perfiles_por_marca), actualizado_en=now()
         WHERE cliente_id=$6 AND proveedor_id=$7`,
        [JSON.stringify(mapeo), fila_encabezado, proveedor_nombre.trim(), perfilesRubroJson, perfilesMarcaJson, cliente_id, proveedor_id]
      );
    } else {
      await pool.query(
        `INSERT INTO proveedores_mapeo_excel
           (cliente_id, proveedor_id, proveedor_nombre, mapeo, fila_encabezado, perfiles_por_rubro, perfiles_por_marca)
         VALUES ($1,$2,$3,$4,$5,COALESCE($6::jsonb,'{}'::jsonb),COALESCE($7::jsonb,'{}'::jsonb))`,
        [cliente_id, proveedor_id, proveedor_nombre.trim(), JSON.stringify(mapeo), fila_encabezado, perfilesRubroJson, perfilesMarcaJson]
      );
    }

    res.json({ ok: true, proveedor_id });
  } catch (err) {
    console.error('POST /mapear error:', err.message);
    res.status(500).json({ mensaje: 'Error al guardar mapeo', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 3 — POST /comparar
// ═══════════════════════════════════════════════════════════════
router.post('/comparar', upload.single('archivo'), verificarClienteIdBody, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'Se requiere un archivo Excel' });

    const { cliente_id, proveedor_id } = req.body;
    const mapeo = typeof req.body.mapeo === 'string' ? JSON.parse(req.body.mapeo) : req.body.mapeo;
    const fila_encabezado = parseInt(req.body.fila_encabezado || '0', 10);

    if (!cliente_id || !proveedor_id || !mapeo) {
      return res.status(400).json({ mensaje: 'Faltan campos obligatorios' });
    }

    // Leer Excel
    const filas = leerExcel(req.file.buffer);
    const encabezados = filas[fila_encabezado].map(c => String(c).trim());
    const datos = filas.slice(fila_encabezado + 1).filter(f => f.some(c => c !== '' && c != null));

    // Productos actuales en DB para este cliente+proveedor
    const dbRes = await pool.query(
      `SELECT id, codigo, precio_costo, precio_venta_1 FROM productos_propios
       WHERE cliente_id=$1 AND proveedor_id=$2 AND activo=true`,
      [cliente_id, proveedor_id]
    );
    const dbMap = new Map(dbRes.rows.map(r => [String(r.codigo).trim().toUpperCase(), r]));
    const codigosExcel = new Set();

    const detalle = [];
    let subieron = 0, bajaron = 0, sin_cambio = 0, nuevos = 0;

    for (const fila of datos) {
      const codigo      = val(fila, mapeo.codigo, encabezados);
      const descripcion = val(fila, mapeo.descripcion, encabezados);
      if (!codigo && !descripcion) continue;

      const precio_nuevo  = numVal(fila, mapeo.precio_costo, encabezados);
      const codigoKey     = codigo.toUpperCase();
      codigosExcel.add(codigoKey);
      const existente     = dbMap.get(codigoKey);

      let tipo, precio_actual = null, variacion_porcentaje = null;

      if (!existente) {
        tipo = 'nuevo';
        nuevos++;
      } else {
        precio_actual = parseFloat(existente.precio_costo) || 0;
        const pv1Roto = !(parseFloat(existente.precio_venta_1) > 0);
        if (precio_nuevo === null || (precio_actual === precio_nuevo && !pv1Roto)) {
          tipo = 'sin_cambio'; sin_cambio++;
        } else if (pv1Roto && (precio_nuevo === null || precio_actual === precio_nuevo)) {
          // precio_venta quedó en 0 por bug anterior — forzar recálculo
          tipo = 'subio'; subieron++;
          variacion_porcentaje = 0;
        } else {
          variacion_porcentaje = precio_actual > 0
            ? Math.round(((precio_nuevo - precio_actual) / precio_actual) * 1000) / 10
            : null;
          tipo = precio_nuevo > precio_actual ? 'subio' : 'bajo';
          if (tipo === 'subio') subieron++; else bajaron++;
        }
      }

      detalle.push({
        codigo,
        descripcion,
        precio_actual,
        precio_nuevo,
        variacion_porcentaje,
        tipo,
        marca:          val(fila, mapeo.marca, encabezados),
        unidad_medida:  val(fila, mapeo.unidad_medida, encabezados),
        ean:            val(fila, mapeo.ean, encabezados),
      });
    }

    // Productos ausentes (en DB pero no en Excel): solo informar
    let quitados = 0;
    for (const [codigo, row] of dbMap) {
      if (!codigosExcel.has(codigo)) {
        quitados++;
        detalle.push({
          codigo: row.codigo, descripcion: row.descripcion, precio_actual: parseFloat(row.precio_costo),
          precio_nuevo: null, variacion_porcentaje: null, tipo: 'ausente',
        });
      }
    }

    const variaciones = detalle
      .filter(d => d.variacion_porcentaje !== null)
      .map(d => d.variacion_porcentaje);
    const variacion_promedio = variaciones.length
      ? Math.round((variaciones.reduce((a, b) => a + b, 0) / variaciones.length) * 10) / 10
      : 0;

    res.json({
      resumen: {
        total_excel: datos.filter(f => f.some(c => c !== '' && c != null)).length,
        nuevos, subieron, bajaron, sin_cambio, ausentes: quitados, variacion_promedio,
      },
      detalle,
    });
  } catch (err) {
    console.error('POST /comparar error:', err.message);
    res.status(500).json({ mensaje: 'Error al comparar', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 4 — POST /aplicar
// ═══════════════════════════════════════════════════════════════
router.post('/aplicar', verificarClienteIdBody, async (req, res) => {
  try {
    const { cliente_id, proveedor_id, productos_aprobados = [] } = req.body;
    if (!cliente_id || !proveedor_id) {
      return res.status(400).json({ mensaje: 'Faltan campos obligatorios' });
    }

    let aplicados = 0, errores = 0;
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      for (const prod of productos_aprobados) {
        if (prod.tipo === 'ausente' || prod.tipo === 'quitado') continue;
        try {
          if (prod.tipo === 'nuevo') {
            const pcNuevo = prod.precio_nuevo ?? 0;
            await client.query(
              `INSERT INTO productos_propios
                 (cliente_id, proveedor_id, codigo, descripcion, marca, unidad_medida, ean,
                  precio_costo, precio_costo_final, precio_venta_final,
                  precio_venta_1, precio_venta_2, precio_venta_3, activo)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,
                  $8::numeric,
                  $8::numeric * (1 + 21.0/100),
                  $8::numeric * (1 + 21.0/100),
                  $8::numeric * (1 + 21.0/100),
                  $8::numeric * (1 + 21.0/100),
                  true)
               ON CONFLICT DO NOTHING`,
              [cliente_id, proveedor_id,
               prod.codigo || null, prod.descripcion || '',
               prod.marca || null, prod.unidad_medida || null, prod.ean || null,
               pcNuevo]
            );
            registrarEvento({
              cliente_id, producto_id: null,
              codigo: prod.codigo, descripcion: prod.descripcion || '',
              campo: 'producto', valor_anterior: null, valor_nuevo: 'Producto nuevo',
              tipo_operacion: 'nuevo', origen: 'Importar Excel'
            });
          } else if (prod.tipo === 'subio' || prod.tipo === 'bajo') {
            await client.query(
              `UPDATE productos_propios
               SET precio_costo=$1, precio_costo_anterior=$2,
                   precio_costo_final = $1::numeric
                     * (1 - COALESCE(dto_1,0)/100)
                     * (1 - COALESCE(dto_2,0)/100)
                     * (1 - COALESCE(dto_3,0)/100),
                   precio_venta_final = $1::numeric
                     * (1 - COALESCE(dto_1,0)/100) * (1 - COALESCE(dto_2,0)/100) * (1 - COALESCE(dto_3,0)/100)
                     * (1 + COALESCE(imp_1,0)/100) * (1 + COALESCE(imp_2,0)/100)
                     * (1 + COALESCE(alicuota_iva,21)/100)
                     * CASE WHEN COALESCE(utilidad_1,0) > 0 THEN (1 + utilidad_1/100) ELSE 1 END,
                   precio_venta_1 = $1::numeric
                     * (1 - COALESCE(dto_1,0)/100) * (1 - COALESCE(dto_2,0)/100) * (1 - COALESCE(dto_3,0)/100)
                     * (1 + COALESCE(imp_1,0)/100) * (1 + COALESCE(imp_2,0)/100)
                     * (1 + COALESCE(alicuota_iva,21)/100)
                     * CASE WHEN COALESCE(utilidad_1,0) > 0 THEN (1 + utilidad_1/100) ELSE 1 END,
                   precio_venta_2 = $1::numeric
                     * (1 - COALESCE(dto_1,0)/100) * (1 - COALESCE(dto_2,0)/100) * (1 - COALESCE(dto_3,0)/100)
                     * (1 + COALESCE(imp_1,0)/100) * (1 + COALESCE(imp_2,0)/100)
                     * (1 + COALESCE(alicuota_iva,21)/100)
                     * CASE WHEN COALESCE(utilidad_2,0) > 0 THEN (1 + utilidad_2/100) ELSE 1 END,
                   precio_venta_3 = $1::numeric
                     * (1 - COALESCE(dto_1,0)/100) * (1 - COALESCE(dto_2,0)/100) * (1 - COALESCE(dto_3,0)/100)
                     * (1 + COALESCE(imp_1,0)/100) * (1 + COALESCE(imp_2,0)/100)
                     * (1 + COALESCE(alicuota_iva,21)/100)
                     * CASE WHEN COALESCE(utilidad_3,0) > 0 THEN (1 + utilidad_3/100) ELSE 1 END,
                   modificado_en=now()
               WHERE cliente_id=$3 AND proveedor_id=$4 AND codigo=$5`,
              [prod.precio_nuevo, prod.precio_actual, cliente_id, proveedor_id, prod.codigo]
            );
            registrarCambios({
              cliente_id, producto_id: null,
              codigo: prod.codigo, descripcion: prod.descripcion || '',
              cambios: { precio_costo: { anterior: prod.precio_actual, nuevo: prod.precio_nuevo } },
              tipo_operacion: 'importacion',
              origen: 'Importar Excel'
            });
          }
          aplicados++;
        } catch {
          errores++;
        }
      }

      // Guardar historial
      const histRes = await client.query(
        `INSERT INTO importaciones_historial
           (cliente_id, proveedor_id, total_excel, nuevos, subieron, bajaron,
            sin_cambio, quitados, aplicados, errores)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [
          cliente_id, proveedor_id,
          productos_aprobados.length,
          productos_aprobados.filter(p => p.tipo === 'nuevo').length,
          productos_aprobados.filter(p => p.tipo === 'subio').length,
          productos_aprobados.filter(p => p.tipo === 'bajo').length,
          productos_aprobados.filter(p => p.tipo === 'sin_cambio').length,
          0,
          aplicados, errores,
        ]
      );
      const importacion_id = histRes.rows[0].id;

      // Guardar detalle
      for (const prod of productos_aprobados) {
        if (prod.tipo === 'ausente' || prod.tipo === 'quitado') continue;
        await client.query(
          `INSERT INTO importaciones_detalle
             (importacion_id, cliente_id, proveedor_id, codigo, descripcion,
              precio_anterior, precio_nuevo, variacion_porcentaje, tipo)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [importacion_id, cliente_id, proveedor_id,
           prod.codigo || null, prod.descripcion || null,
           prod.precio_actual ?? null, prod.precio_nuevo ?? null,
           prod.variacion_porcentaje ?? null, prod.tipo]
        );
      }

      await client.query('COMMIT');
      res.json({ ok: true, aplicados, errores, importacion_id });

    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('POST /aplicar error:', err.message);
    res.status(500).json({ mensaje: 'Error al aplicar importación', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 5 — GET /productos/:cliente_id
// ═══════════════════════════════════════════════════════════════
function filtrosProductos(cliente_id, filtros) {
  const { buscar = '', proveedor_id, marca = '', rubro = '', activo, visible_catalogo, sin_foto, fecha_desde, fecha_hasta, fecha_tipo = 'importacion' } = filtros;
  const buscarTexto = String(buscar).trim();
  const values  = [cliente_id];
  const where   = ['cliente_id = $1'];

  if (buscarTexto) {
    const { condition } = buildSearchConditions(buscarTexto, values.length + 1, values);
    if (condition) where.push(condition);
  }
  if (proveedor_id) {
    values.push(proveedor_id);
    where.push(`proveedor_id = $${values.length}`);
  }
  if (marca.trim()) {
    values.push(marca.trim());
    where.push(`marca = $${values.length}`);
  }
  if (rubro && rubro.trim()) {
    values.push(rubro.trim());
    where.push(`rubro = $${values.length}`);
  }
  if (activo === 'true' || activo === 'false') {
    values.push(activo === 'true');
    where.push(`activo = $${values.length}`);
  }
  if (visible_catalogo === 'true' || visible_catalogo === 'false') {
    values.push(visible_catalogo === 'true');
    where.push(`COALESCE(visible_catalogo, true) = $${values.length}`);
  }
  if (sin_foto === 'true') {
    where.push(`(imagen_url IS NULL OR imagen_url = '')`);
  }
  const campoFecha = fecha_tipo === 'actualizacion' ? 'modificado_en' : 'creado_en';
  if (fecha_desde) {
    values.push(fecha_desde);
    where.push(`${campoFecha} >= $${values.length}`);
  }
  if (fecha_hasta) {
    values.push(fecha_hasta);
    where.push(`${campoFecha} <= ($${values.length}::date + interval '1 day')`);
  }

  return {values, where};
}

const alcanceProductos = require('./alcance-productos');
router.post('/alcance-productos', verificarClienteIdBody, async (req, res) => {
  try {
    const {cliente_id, grupo} = req.body;
    res.json(await alcanceProductos.consultar(pool, cliente_id, grupo || {}, filtrosProductos));
  } catch (err) {
    if (!alcanceProductos.error(res, err)) res.status(500).json({mensaje:'No se pudo revisar el grupo.'});
  }
});

require('./recalcular-precios')(router, pool, verificarClienteId, filtrosProductos, resolverMapeoFila);

router.get('/productos/:cliente_id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id } = req.params;
    const { buscar = '', page = '1', limit = '25' } = req.query;

    const buscarTexto = String(buscar).trim();
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limiteSolicitado = Math.max(1, parseInt(limit, 10) || 25);
    const limitNum = buscarTexto
      ? Math.min(50, limiteSolicitado)
      : Math.min(5000, limiteSolicitado);
    const offset   = (pageNum - 1) * limitNum;

    // La ruta también alimenta el listado general sin búsqueda. Solo evitamos
    // consultar PostgreSQL cuando el usuario empezó a buscar pero todavía no
    // alcanzó el mínimo de dos caracteres.
    if (buscarTexto.length === 1) {
      return res.json({
        productos: [],
        total: 0,
        pagina: pageNum,
        paginas: 1,
        por_pagina: limitNum,
      });
    }

    const {values, where} = filtrosProductos(cliente_id, req.query);
    const whereStr = where.join(' AND ');
    const priorizarPrefijo = buscarTexto.length >= 2;
    const dataValues = priorizarPrefijo ? [...values, `${buscarTexto}%`] : values;
    const orderBy = priorizarPrefijo
      ? `CASE
           WHEN descripcion ILIKE $${dataValues.length} OR codigo ILIKE $${dataValues.length} THEN 0
           ELSE 1
         END,
         descripcion ASC,
         codigo ASC,
         id ASC`
      : 'descripcion ASC';

    const [dataRes, countRes] = await Promise.all([
      pool.query(
        `SELECT id, codigo, descripcion, marca,
                proveedor_id, rubro, unidad_medida, ean, imagen_url,
                (SELECT nombre FROM proveedores pv WHERE pv.id=productos_propios.proveedor_id AND pv.cliente_id=$1) AS proveedor_nombre,
                COALESCE(precio_costo, 0)        AS precio_costo,
                COALESCE(precio_costo_final, 0)  AS precio_costo_final,
                dto_1, dto_2, dto_3, imp_1, imp_2,
                COALESCE(precio_venta_1, 0)      AS precio_venta_1,
                COALESCE(precio_venta_2, 0)      AS precio_venta_2,
                COALESCE(precio_venta_final, 0)  AS precio_venta_final,
                COALESCE(precio_venta_3, 0)      AS precio_venta_3,
                COALESCE(alicuota_iva, 21)       AS alicuota_iva,
                utilidad_1, utilidad_2, utilidad_3,
                COALESCE(stock_actual, 0) AS stock_actual,
                COALESCE(stock_minimo, 0) AS stock_minimo,
                activo, destacado, COALESCE(visible_catalogo, true) AS visible_catalogo, creado_en, modificado_en
         FROM productos_propios
         WHERE ${whereStr}
         ORDER BY ${orderBy}
         LIMIT $${dataValues.length + 1} OFFSET $${dataValues.length + 2}`,
        [...dataValues, limitNum, offset]
      ),
      pool.query(
        `SELECT COUNT(*) FROM productos_propios WHERE ${whereStr}`,
        values
      ),
    ]);

    const total   = parseInt(countRes.rows[0].count, 10);
    const paginas = Math.max(1, Math.ceil(total / limitNum));

    res.json({
      productos: dataRes.rows,
      total,
      pagina:    pageNum,
      paginas,
      por_pagina: limitNum,
    });
  } catch (err) {
    console.error('GET /productos error:', err.message);
    res.status(500).json({ mensaje: 'Error al listar productos', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 5b — GET /productos/:cliente_id/exportar
// ═══════════════════════════════════════════════════════════════
router.get('/productos/:cliente_id/exportar', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id } = req.params;
    const {
      buscar = '', proveedor_id, marca = '', rubro = '', activo,
      fecha_desde, fecha_hasta, fecha_tipo = 'importacion',
    } = req.query;

    const values = [cliente_id];
    const where  = ['p.cliente_id = $1'];

    if (buscar.trim()) {
      values.push(`%${buscar.trim()}%`);
      const n = values.length;
      where.push(`(p.codigo ILIKE $${n} OR p.descripcion ILIKE $${n} OR p.marca ILIKE $${n})`);
    }
    if (proveedor_id) { values.push(proveedor_id); where.push(`p.proveedor_id = $${values.length}`); }
    if (marca.trim()) { values.push(marca.trim()); where.push(`p.marca = $${values.length}`); }
    if (rubro && rubro.trim()) { values.push(rubro.trim()); where.push(`p.rubro = $${values.length}`); }
    if (activo === 'true' || activo === 'false') { values.push(activo === 'true'); where.push(`p.activo = $${values.length}`); }
    const campoFecha = fecha_tipo === 'actualizacion' ? 'p.modificado_en' : 'p.creado_en';
    if (fecha_desde) { values.push(fecha_desde); where.push(`${campoFecha} >= $${values.length}`); }
    if (fecha_hasta) { values.push(fecha_hasta); where.push(`${campoFecha} <= ($${values.length}::date + interval '1 day')`); }

    const dataRes = await pool.query(
      `SELECT p.codigo, p.descripcion, p.marca,
              pv.nombre AS proveedor,
              p.rubro, p.precio_costo, p.precio_venta_1, p.precio_venta_2,
              p.precio_venta_final, p.alicuota_iva,
              COALESCE(p.stock_actual, 0) AS stock,
              COALESCE(p.stock_minimo, 0) AS stock_minimo,
              p.unidad_medida, p.ean,
              p.activo, p.creado_en AS fecha_importacion
       FROM productos_propios p
       LEFT JOIN proveedores pv ON pv.id = p.proveedor_id
       WHERE ${where.join(' AND ')}
       ORDER BY p.descripcion ASC`,
      values
    );

    res.json({ productos: dataRes.rows, total: dataRes.rows.length });
  } catch (err) {
    console.error('GET /exportar error:', err.message);
    res.status(500).json({ mensaje: 'Error al exportar', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 6 — GET /productos/:cliente_id/filtros
// ═══════════════════════════════════════════════════════════════
router.get('/productos/:cliente_id/filtros', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id } = req.params;

    const [provRes, marcaRes, rubroRes] = await Promise.all([
      pool.query(
        `SELECT p.id, p.nombre
         FROM proveedores p
         WHERE p.cliente_id = $1 AND p.activo = true
         ORDER BY p.nombre ASC`,
        [cliente_id]
      ),
      pool.query(
        `SELECT DISTINCT marca
         FROM productos_propios
         WHERE cliente_id = $1 AND marca IS NOT NULL AND marca <> ''
         ORDER BY marca ASC`,
        [cliente_id]
      ),
      pool.query(
        `SELECT DISTINCT rubro
         FROM productos_propios
         WHERE cliente_id = $1 AND rubro IS NOT NULL AND rubro <> ''
         ORDER BY rubro ASC`,
        [cliente_id]
      ),
    ]);

    res.json({
      proveedores: provRes.rows,
      marcas:      marcaRes.rows.map(r => r.marca),
      rubros:      rubroRes.rows.map(r => r.rubro),
    });
  } catch (err) {
    console.error('GET /filtros error:', err.message);
    res.status(500).json({ mensaje: 'Error al obtener filtros', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 7 — POST /productos/:cliente_id  (crear producto)
// ═══════════════════════════════════════════════════════════════
router.post('/productos/:cliente_id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id } = req.params;
    const {
      codigo, descripcion, descripcion_corta, marca, proveedor_id, rubro, tipo,
      precio_costo = 0, dto_1 = 0, dto_2 = 0, dto_3 = 0, dto_4 = 0,
      precio_costo_final = 0, imp_1 = 0, imp_2 = 0, alicuota_iva = 0,
      utilidad_1 = 0, utilidad_2 = 0, utilidad_3 = 0,
      precio_venta_1 = 0, precio_venta_2 = 0, precio_venta_3 = 0, precio_venta_final = 0,
      stock = 0, stock_minimo = 0, punto_reposicion = 0,
      unidad_medida, ean, imagen_url, activo = true,
    } = req.body;

    if (!descripcion || !descripcion.trim()) {
      return res.status(400).json({ mensaje: 'La descripción es obligatoria' });
    }

    const r = await escribirProducto(pool, registroProducto('nuevo', 'Alta manual'),
      `INSERT INTO productos_propios
         (cliente_id, codigo, descripcion, descripcion_corta, marca, proveedor_id, rubro, tipo,
          precio_costo, dto_1, dto_2, dto_3, dto_4, precio_costo_final,
          imp_1, imp_2, alicuota_iva, utilidad_1, utilidad_2, utilidad_3,
          precio_venta_1, precio_venta_2, precio_venta_3, precio_venta_final,
          stock_actual, stock_minimo, punto_reposicion,
          unidad_medida, ean, imagen_url, activo, creado_en, modificado_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,now(),now())
       RETURNING id`,
      [
        cliente_id, codigo || null, descripcion.trim(), descripcion_corta || null,
        marca || null, proveedor_id || null, rubro || null, tipo || null,
        precio_costo, dto_1, dto_2, dto_3, dto_4, precio_costo_final,
        imp_1, imp_2, alicuota_iva, utilidad_1, utilidad_2, utilidad_3,
        precio_venta_1, precio_venta_2, precio_venta_3, precio_venta_final,
        stock, stock_minimo, punto_reposicion,
        unidad_medida || null, ean || null, imagen_url || null, activo,
      ]
    );
    res.json({ ok: true, id: r.rows[0].id });
  } catch (err) {
    console.error('POST /productos/:cliente_id error:', err.message);
    res.status(500).json({ mensaje: 'Error al crear producto', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 8 — PUT /productos/:cliente_id/:id  (editar producto)
// ═══════════════════════════════════════════════════════════════
router.put('/productos/:cliente_id/:id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, id } = req.params;
    const {
      codigo, descripcion, descripcion_corta, marca, proveedor_id, rubro, tipo,
      precio_costo = 0, dto_1 = 0, dto_2 = 0, dto_3 = 0, dto_4 = 0,
      precio_costo_final = 0, imp_1 = 0, imp_2 = 0, alicuota_iva = 0,
      utilidad_1 = 0, utilidad_2 = 0, utilidad_3 = 0,
      precio_venta_1 = 0, precio_venta_2 = 0, precio_venta_3 = 0, precio_venta_final = 0,
      stock = 0, stock_minimo = 0, punto_reposicion = 0,
      unidad_medida, ean, imagen_url, activo = true,
    } = req.body;

    if (!descripcion || !descripcion.trim()) {
      return res.status(400).json({ mensaje: 'La descripción es obligatoria' });
    }

    const r = await escribirProducto(pool, registroProducto('edicion_manual', 'Ficha de Productos'),
      `UPDATE productos_propios SET
         codigo=$1, descripcion=$2, descripcion_corta=$3, marca=$4, proveedor_id=$5,
         rubro=$6, tipo=$7, precio_costo=$8, dto_1=$9, dto_2=$10, dto_3=$11, dto_4=$12,
         precio_costo_final=$13, imp_1=$14, imp_2=$15, alicuota_iva=$16,
         utilidad_1=$17, utilidad_2=$18, utilidad_3=$19,
         precio_venta_1=$20, precio_venta_2=$21, precio_venta_3=$22, precio_venta_final=$23,
         stock_actual=$24, stock_minimo=$25, punto_reposicion=$26,
         unidad_medida=$27, ean=$28, imagen_url=$29, activo=$30,
         modificado_en=now()
       WHERE id=$31 AND cliente_id=$32`,
      [
        codigo || null, descripcion.trim(), descripcion_corta || null,
        marca || null, proveedor_id || null, rubro || null, tipo || null,
        precio_costo, dto_1, dto_2, dto_3, dto_4, precio_costo_final,
        imp_1, imp_2, alicuota_iva, utilidad_1, utilidad_2, utilidad_3,
        precio_venta_1, precio_venta_2, precio_venta_3, precio_venta_final,
        stock, stock_minimo, punto_reposicion,
        unidad_medida || null, ean || null, imagen_url || null, activo,
        id, cliente_id,
      ]
    );
    if (r.rowCount === 0) return res.status(404).json({ mensaje: 'Producto no encontrado' });
    res.json({ ok: true });
  } catch (err) {
    console.error('PUT /productos/:cliente_id/:id error:', err.message);
    res.status(500).json({ mensaje: 'Error al actualizar producto', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 9 — DELETE /productos/:cliente_id/:id  (desactivar)
// ═══════════════════════════════════════════════════════════════
router.delete('/productos/:cliente_id/:id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, id } = req.params;
    const r = await escribirProducto(pool, registroProducto('desactivado', 'Desactivar producto'),
      `UPDATE productos_propios SET activo=false, modificado_en=now()
       WHERE id=$1 AND cliente_id=$2`,
      [id, cliente_id]
    );
    if (r.rowCount === 0) return res.status(404).json({ mensaje: 'Producto no encontrado' });
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /productos/:cliente_id/:id error:', err.message);
    res.status(500).json({ mensaje: 'Error al desactivar producto', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 10 — DELETE /productos  (eliminar masivo por IDs o filtros)
// ═══════════════════════════════════════════════════════════════
router.delete('/productos', verificarClienteIdBody, async (req, res) => {
  let op;
  try {
    const { cliente_id, clave_usuario, ids, buscar, proveedor_id, marca, rubro, activo,
            fecha_desde, fecha_hasta, fecha_tipo } = req.body;
    if (!cliente_id) return res.status(400).json({ mensaje: 'cliente_id requerido' });
    if (!clave_usuario) return res.status(400).json({ mensaje: 'Ingresá la clave del usuario del sistema' });

    const clienteRes = await pool.query(
      'SELECT password_hash FROM clientes_roberto WHERE id=$1',
      [cliente_id]
    );
    const passwordHash = clienteRes.rows[0]?.password_hash;
    if (!passwordHash || !bcrypt.compareSync(clave_usuario, passwordHash)) {
      return res.status(403).json({ mensaje: 'Clave del usuario del sistema incorrecta' });
    }

    if (req.body.grupo) {
      op = await alcanceProductos.abrir(pool, req.body, filtrosProductos, true);
      await fijarRegistro(op.db, registroProducto('eliminacion', 'Eliminar productos'));
      const resultado = await op.db.query('DELETE FROM productos_propios WHERE cliente_id=$1 AND id=ANY($2::bigint[])', [cliente_id, op.ids]);
      await alcanceProductos.cerrar(op, resultado.rowCount, true);
      return res.json({ok:true, eliminados:resultado.rowCount});
    }
    let query, vals;

    if (ids && Array.isArray(ids) && ids.length > 0) {
      query = `DELETE FROM productos_propios WHERE cliente_id=$1 AND id = ANY($2::bigint[]) RETURNING id`;
      vals  = [cliente_id, ids];
    } else {
      const conds = ['cliente_id=$1'];
      vals = [cliente_id];
      let i = 2;
      if (buscar) {
        const { condition, newIdx } = buildSearchConditions(buscar, i, vals, ['codigo', 'descripcion']);
        if (condition) { conds.push(condition); i = newIdx; }
      }
      if (proveedor_id) { conds.push(`proveedor_id=$${i}`);  vals.push(proveedor_id); i++; }
      if (marca)        { conds.push(`marca=$${i}`);         vals.push(marca); i++; }
      if (rubro)        { conds.push(`rubro=$${i}`);         vals.push(rubro); i++; }
      if (activo !== undefined && activo !== null && activo !== '') {
        conds.push(`activo=$${i}`); vals.push(activo === 'true' || activo === true); i++;
      }
      const campoFecha = fecha_tipo === 'actualizacion' ? 'modificado_en' : 'creado_en';
      if (fecha_desde) { conds.push(`${campoFecha} >= $${i}::date`);                        vals.push(fecha_desde); i++; }
      if (fecha_hasta) { conds.push(`${campoFecha} < ($${i}::date + interval '1 day')`);    vals.push(fecha_hasta); i++; }
      if (conds.length === 1) return res.status(400).json({ mensaje: 'Se requieren ids o al menos un filtro' });
      query = `DELETE FROM productos_propios WHERE ${conds.join(' AND ')} RETURNING id`;
    }

    const r = await escribirProducto(pool, registroProducto('eliminacion', 'Eliminar productos'), query, vals);
    res.json({ ok: true, eliminados: r.rowCount });
  } catch (err) {
    await alcanceProductos.cancelar(op);
    if (alcanceProductos.error(res, err, op)) return;
    console.error('DELETE /productos error:', err.message);
    if (err.code === '23503') {
      return res.status(400).json({ error: 'No se puede eliminar: uno o más productos tienen ventas asociadas.' });
    }
    res.status(500).json({ mensaje: 'Error al eliminar productos', detalle: err.message });
  }
});

// ════════════════════════════════════════════════════════════════
// HELPERS — IMPORTADOR LIBRE
// ════════════════════════════════════════════════════════════════

function leerExcelConMapeoLibre(buffer, mapeo) {
  const filas = leerExcel(buffer);
  if (!filas.length) return [];
  const headerIdx = detectarEncabezado(filas);
  const enc = filas[headerIdx].map(c => String(c).trim());
  const datos = filas.slice(headerIdx + 1).filter(f => f.some(c => c !== '' && c != null));
  return datos.map(fila => ({
    codigo:         val(fila, mapeo.codigo, enc),
    descripcion:    val(fila, mapeo.descripcion, enc),
    precio_costo:   val(fila, mapeo.precio_costo, enc),
    precio_venta_1: val(fila, mapeo.precio_venta_1, enc),
    precio_venta_2: val(fila, mapeo.precio_venta_2, enc),
    precio_venta_3: val(fila, mapeo.precio_venta_3, enc),
    marca:          val(fila, mapeo.marca, enc),
    rubro:          val(fila, mapeo.rubro, enc),
    unidad_medida:  val(fila, mapeo.unidad_medida, enc),
    ean:            val(fila, mapeo.ean, enc),
    descuento_1:    val(fila, mapeo.descuento_1, enc),
    descuento_2:    val(fila, mapeo.descuento_2, enc),
    descuento_3:    val(fila, mapeo.descuento_3, enc),
    iva:            val(fila, mapeo.iva, enc),
  }));
}

function toNum(str) {
  if (!str) return null;
  const n = parseFloat(String(str).replace(/[^0-9.,\-]/g, '').replace(',', '.'));
  return isNaN(n) ? null : n;
}

function calcPCF(pc, d1, d2, d3) {
  const n = v => parseFloat(v) || 0;
  return n(pc) * (1 - n(d1)/100) * (1 - n(d2)/100) * (1 - n(d3)/100);
}


function resolverPreciosImportados(v, p, mapeo) {
  const dato = campo => Number(v[campo] ?? p?.[campo] ?? (p && campo === 'alicuota_iva' ? 21 : 0));
  const listas = [1, 2, 3];
  const directo = listas.some(i => mapeo['precio_venta_' + i]);
  const cambiaBase = ['precio_costo','dto_1','dto_2','dto_3','alicuota_iva','utilidad_1','utilidad_2','utilidad_3']
    .some(campo => v[campo] != null);
  const pcf = cambiaBase ? calcPCF(dato('precio_costo'), dato('dto_1'), dato('dto_2'), dato('dto_3')) : null;
  const calcular = cambiaBase && (v.precio_costo != null || dato('precio_costo') > 0);
  const precios = listas.map(i => calcular && !mapeo['precio_venta_' + i] && (!directo || v['utilidad_' + i] != null)
    ? pcf * (1 + Number(p?.imp_1 || 0)/100) * (1 + Number(p?.imp_2 || 0)/100)
      * (1 + dato('alicuota_iva')/100) * (1 + dato('utilidad_' + i)/100)
    : v['precio_venta_' + i]);
  const iguales = (a,b) => a != null && b != null && Math.round(Number(a)*100) === Math.round(Number(b)*100);
  const activas = listas.filter(i => p && iguales(p['precio_venta_'+i], p.precio_venta_final));
  const finales = activas.map(i => precios[i-1] ?? p['precio_venta_'+i]);
  const ambiguo = Number(p?.precio_venta_final) !== 0 && finales.some(x => !iguales(x, finales[0]));
  const final = precios.every(x => x == null) ? null : (activas.length ? finales[0] : precios[0]);
  return {pcf, precios, final, ambiguo};
}
function faltantesFila(numericos, destino) {
  const p = destino.tipo === 'actualizar' ? destino.existing : null;
  return numericos.faltantes.map(def => ({campo:def.campo, nombre:def.label, valor:p?.[def.campo] ?? null}));
}

function normalizarPerfilesMapeo(valor) {
  if (typeof valor === 'string') {
    try { valor = JSON.parse(valor); } catch { return {}; }
  }
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return {};
  return Object.fromEntries(Object.entries(valor).flatMap(([nombre, mapeo]) => {
    if (!nombre.trim() || !mapeo || typeof mapeo !== 'object' || Array.isArray(mapeo)) return [];
    const campos = Object.fromEntries(Object.entries(mapeo).filter(([campo, columna]) =>
      !['codigo', 'descripcion', 'rubro', 'marca'].includes(campo) && typeof columna === 'string'
    ));
    return [[nombre.trim(), campos]];
  }));
}

function mezclarPerfilesMapeo(guardados, recibidos) {
  return { ...normalizarPerfilesMapeo(guardados), ...normalizarPerfilesMapeo(recibidos) };
}

async function cargarPerfilesMapeo(cliente_id, proveedor_id, recibidos = {}) {
  let guardados = {};
  if (proveedor_id) {
    const result = await pool.query(
      'SELECT perfiles_por_rubro, perfiles_por_marca FROM proveedores_mapeo_excel WHERE cliente_id=$1 AND proveedor_id=$2 LIMIT 1',
      [cliente_id, proveedor_id]
    );
    guardados = result.rows[0] || {};
  }
  return {
    porRubro: mezclarPerfilesMapeo(guardados.perfiles_por_rubro, recibidos.perfiles_por_rubro),
    porMarca: mezclarPerfilesMapeo(guardados.perfiles_por_marca, recibidos.perfiles_por_marca),
  };
}

function normalizarClavePerfil(valor) {
  return String(valor || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase();
}

function obtenerPerfilMapeo(perfiles, valor) {
  const clave = normalizarClavePerfil(valor);
  if (!clave) return {};
  const entrada = Object.entries(perfiles).find(([nombre]) => normalizarClavePerfil(nombre) === clave);
  return entrada ? entrada[1] : {};
}

function normalizarIdentidadImportacion(valor) {
  return String(valor || '').trim().toLocaleLowerCase();
}

function normalizarAlcanceImportacion(valor, proveedor) {
  const tipo = ['proveedor', 'rubro', 'marca'].includes(valor?.tipo) ? valor.tipo : 'proveedor';
  const clave = String(tipo === 'proveedor' ? proveedor || '' : valor?.clave || '').trim();
  if (!clave) return null;
  return { tipo, clave };
}

function perteneceAlcanceImportacion(row, alcance, proveedor_id) {
  if (alcance.tipo === 'proveedor') {
    return proveedor_id != null && row.proveedor_id != null &&
      Number(row.proveedor_id) === Number(proveedor_id);
  }
  return normalizarClavePerfil(row[alcance.tipo]) === normalizarClavePerfil(alcance.clave);
}

function identidadExcelImportacion(codigo, descripcion) {
  return String(codigo || '').trim().toUpperCase() + '\u0000' +
    normalizarIdentidadImportacion(descripcion);
}
function mapearProductosPorCodigo(rows) {
  const mapa = new Map();
  for (const row of rows) {
    const clave = String(row.codigo || '').trim().toUpperCase();
    if (!clave) continue;
    if (!mapa.has(clave)) mapa.set(clave, []);
    mapa.get(clave).push(row);
  }
  return mapa;
}

function codigoAlternativoImportacion(codigo, prefix, rubro, marca) {
  const slug = valor => normalizarClavePerfil(valor).toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16) || 'SIN';
  return [prefix || 'P', slug(rubro), slug(marca), codigo].join('-');
}

function candidatosCodigoImportacion(codigoOriginal, prefix, rubro, marca) {
  return [...new Set([
    codigoOriginal,
    prefix ? prefix + '-' + codigoOriginal : null,
    codigoAlternativoImportacion(codigoOriginal, prefix, rubro, marca),
  ].filter(Boolean).map(v => String(v).trim()))];
}
function resolverDestinoImportacion(codigo, descripcion, rubro, marca, alcance, proveedor_id, prefix, dbPorCodigo) {
  const codigoOriginal = String(codigo || '').trim();
  if (!codigoOriginal || !String(descripcion || '').trim()) {
    return { tipo: 'omitido', motivo: 'Código y descripción son obligatorios para identificar el producto' };
  }
  const alternativas = candidatosCodigoImportacion(codigoOriginal, prefix, rubro, marca);
  for (const codigoFinal of alternativas) {
    const filas = dbPorCodigo.get(codigoFinal.toUpperCase()) || [];
    const coincidentes = filas.filter(row =>
      perteneceAlcanceImportacion(row, alcance, proveedor_id) &&
      normalizarIdentidadImportacion(row.descripcion) === normalizarIdentidadImportacion(descripcion)
    );
    if (coincidentes.length > 1) return { tipo: 'omitido', motivo: 'Coincidencia ambigua: varios productos tienen código y descripción en el alcance elegido' };
    if (coincidentes.length === 1) {
      if (coincidentes[0].id == null) return { tipo: 'omitido', motivo: 'Código alternativo reservado por otra fila del Excel' };
      return { tipo: 'actualizar', existing: coincidentes[0], codigo_final: codigoFinal };
    }
  }

  const libre = alternativas.find(codigoFinal => !(dbPorCodigo.get(codigoFinal.toUpperCase()) || []).length);
  if (libre) return { tipo: 'nuevo', codigo_final: libre, prefijado: libre.toUpperCase() !== codigoOriginal.toUpperCase() };
  return { tipo: 'omitido', motivo: 'Código ocupado por otro producto; no hay un código alternativo libre en este alcance' };
}
function resolverFilaRevisada(codigo, descripcion, rubro, marca, alcance, proveedorId, prefix, mapa, eleccion) {
  const destino = resolverDestinoImportacion(codigo, descripcion, rubro, marca, alcance, proveedorId, prefix, mapa);
  if (!eleccion && !(destino.tipo === 'nuevo' && destino.prefijado)) return destino;
  const ocupantes = mapa.get(String(codigo).trim().toUpperCase()) || [];
  const candidatos = ocupantes.filter(p => p.id != null && proveedorId != null &&
    String(p.proveedor_id) === String(proveedorId) && perteneceAlcanceImportacion(p, alcance, proveedorId));
  const candidato = candidatos.length === 1 ? candidatos[0] : null;
  const conflicto = destino.tipo === 'nuevo' && destino.prefijado ? {
    codigo_original: codigo, codigo_nuevo: destino.codigo_final, descripcion,
    candidato_id: candidato?.id ?? null, descripcion_actual: candidato?.descripcion ?? null,
    proveedor_id: candidato?.proveedor_id ?? ocupantes[0]?.proveedor_id
  } : null;
  if (!eleccion) return { ...destino, conflicto };
  if (eleccion.accion === 'omitir') return { tipo:'omitido', motivo:'Omitido por decisión del cliente', conflicto };
  if (!conflicto || !candidato || eleccion.accion !== 'actualizar' ||
      String(candidato.id) !== String(eleccion.id) || candidato.descripcion !== eleccion.descripcion_actual)
    return { tipo:'omitido', motivo:'La coincidencia cambió. Revisá esta fila nuevamente.', conflicto };
  return { tipo:'actualizar', existing:candidato, codigo_final:candidato.codigo, conservarDescripcion:true, conflicto };
}

function resolverMapeoFila(mapeo, fila, encabezados, perfiles, defaults = {}) {
  const rubro = val(fila, mapeo.rubro, encabezados) || defaults.rubro || '';
  const marca = val(fila, mapeo.marca, encabezados) || defaults.marca || '';
  const permitido = perfil => Object.fromEntries(Object.entries(perfil).filter(([campo]) =>
    !['codigo', 'descripcion', 'rubro', 'marca'].includes(campo)
  ));
  const porRubro = permitido(obtenerPerfilMapeo(perfiles.porRubro, rubro));
  const porMarca = permitido(obtenerPerfilMapeo(perfiles.porMarca, marca));
  const conflictos = Object.keys(porRubro).filter(campo =>
    Object.prototype.hasOwnProperty.call(porMarca, campo) && porRubro[campo] !== porMarca[campo]
  ).map(campo => ({
    campo, columna_rubro: porRubro[campo], columna_marca: porMarca[campo],
    prevalece: 'marca',
  }));
  const perfilesAplicados = [];
  if (Object.keys(porRubro).length) perfilesAplicados.push({ tipo: 'rubro', clave: rubro });
  if (Object.keys(porMarca).length) perfilesAplicados.push({ tipo: 'marca', clave: marca });
  return {
    mapeo: { ...mapeo, ...porRubro, ...porMarca },
    rubro, marca, perfiles_aplicados: perfilesAplicados, conflictos,
    prevalece: conflictos.length ? 'marca' : null,
  };
}
async function getOrCreateProveedor(cliente_id, nombre) {
  const row = await pool.query(
    'SELECT id FROM proveedores WHERE cliente_id=$1 AND LOWER(nombre)=LOWER($2) LIMIT 1',
    [cliente_id, nombre.trim()]
  );
  if (row.rows[0]) return row.rows[0].id;
  const ins = await pool.query(
    'INSERT INTO proveedores (cliente_id, nombre, activo) VALUES ($1,$2,true) RETURNING id',
    [cliente_id, nombre.trim()]
  );
  return ins.rows[0].id;
}

// ═══════════════════════════════════════════════════════════════
// ENDPOINT LIBRE 1 — POST /analizar-libre
// ═══════════════════════════════════════════════════════════════
router.post('/analizar-libre', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'Se requiere un archivo Excel' });
    const filas = leerExcel(req.file.buffer);
    if (!filas.length) return res.status(400).json({ mensaje: 'El archivo está vacío' });
    const headerIdx = detectarEncabezado(filas);
    const columnasConIdx = filas[headerIdx]
      .map((c, i) => ({ nombre: String(c ?? '').trim().replace('[object Object]', ''), idx: i }))
      .filter(({ nombre }) => nombre !== '');
    const columnas = columnasConIdx.map(c => c.nombre);
    const datos = filas.slice(headerIdx + 1).filter(f => f.some(c => c !== '' && c != null));
    const muestra = datos.slice(0, 5).map(fila =>
      Object.fromEntries(columnasConIdx.map(({ nombre, idx }) => [nombre, fila[idx] != null ? String(fila[idx]) : '']))
    );
    res.json({ columnas, muestra, total_filas: datos.length, proveedor_sugerido: null });
  } catch (err) {
    console.error('POST /analizar-libre error:', err.message);
    res.status(500).json({ mensaje: 'Error al analizar', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT LIBRE 2 — GET /mapeo-proveedor/:cliente_id/:proveedor
// ═══════════════════════════════════════════════════════════════
router.get('/mapeo-proveedor/:cliente_id/:proveedor', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, proveedor } = req.params;
    const r = await pool.query(
      `SELECT mapeo, perfiles_por_rubro, perfiles_por_marca FROM proveedores_mapeo_excel
       WHERE cliente_id=$1 AND proveedor_nombre=$2
       ORDER BY actualizado_en DESC LIMIT 1`,
      [cliente_id, decodeURIComponent(proveedor)]
    );
    res.json({ mapeo: r.rows[0]?.mapeo || null, perfiles_por_rubro: r.rows[0]?.perfiles_por_rubro || {}, perfiles_por_marca: r.rows[0]?.perfiles_por_marca || {} });
  } catch (err) {
    console.error('GET /mapeo-proveedor error:', err.message);
    res.status(500).json({ mensaje: 'Error', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT LIBRE 3 — POST /mapeo-proveedor/:cliente_id
// ═══════════════════════════════════════════════════════════════
router.post('/mapeo-proveedor/:cliente_id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id } = req.params;
    const { proveedor, mapeo, perfiles_por_rubro, perfiles_por_marca } = req.body;
    if (!cliente_id || !proveedor || !mapeo) return res.status(400).json({ mensaje: 'Faltan campos' });
    const perfilesRubroJson = perfiles_por_rubro === undefined ? null : JSON.stringify(normalizarPerfilesMapeo(perfiles_por_rubro));
    const perfilesMarcaJson = perfiles_por_marca === undefined ? null : JSON.stringify(normalizarPerfilesMapeo(perfiles_por_marca));
    const proveedor_id = await getOrCreateProveedor(cliente_id, proveedor);
    const existe = await pool.query(
      'SELECT id FROM proveedores_mapeo_excel WHERE cliente_id=$1 AND proveedor_id=$2 LIMIT 1',
      [cliente_id, proveedor_id]
    );
    if (existe.rows[0]) {
      await pool.query(
        `UPDATE proveedores_mapeo_excel
         SET mapeo=$1, proveedor_nombre=$2,
             perfiles_por_rubro=COALESCE($3::jsonb, perfiles_por_rubro),
             perfiles_por_marca=COALESCE($4::jsonb, perfiles_por_marca), actualizado_en=now()
         WHERE cliente_id=$5 AND proveedor_id=$6`,
        [JSON.stringify(mapeo), proveedor.trim(), perfilesRubroJson, perfilesMarcaJson, cliente_id, proveedor_id]
      );
    } else {
      await pool.query(
        `INSERT INTO proveedores_mapeo_excel
           (cliente_id, proveedor_id, proveedor_nombre, mapeo, fila_encabezado, perfiles_por_rubro, perfiles_por_marca)
         VALUES ($1,$2,$3,$4,0,COALESCE($5::jsonb,'{}'::jsonb),COALESCE($6::jsonb,'{}'::jsonb))`,
        [cliente_id, proveedor_id, proveedor.trim(), JSON.stringify(mapeo), perfilesRubroJson, perfilesMarcaJson]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /mapeo-proveedor error:', err.message);
    res.status(500).json({ mensaje: 'Error al guardar mapeo', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT LIBRE 3b — DELETE /mapeo-proveedor/:cliente_id/:clave
// ═══════════════════════════════════════════════════════════════
router.delete('/mapeo-proveedor/:cliente_id/:clave', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, clave } = req.params;
    await pool.query(
      'DELETE FROM proveedores_mapeo_excel WHERE cliente_id=$1 AND proveedor_nombre=$2',
      [cliente_id, decodeURIComponent(clave)]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /mapeo-proveedor error:', err.message);
    res.status(500).json({ mensaje: 'Error al eliminar mapeo', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT LIBRE 4 — POST /aplicar-libre
// ═══════════════════════════════════════════════════════════════
router.post('/aplicar-libre', (req, res, next) => { req.setTimeout(300000); next(); }, verificarClienteIdBody, async (req, res) => {
  try {
    const { cliente_id, proveedor_nombre, archivo_base64, mapeo } = req.body;
    if (!cliente_id || !archivo_base64 || !mapeo) return res.status(400).json({ mensaje: 'Faltan datos obligatorios' });

    const buffer = Buffer.from(archivo_base64, 'base64');
    const filas = leerExcelConMapeoLibre(buffer, mapeo);
    const proveedor_id = proveedor_nombre ? await getOrCreateProveedor(cliente_id, proveedor_nombre) : null;

    const existRes = await pool.query(
      'SELECT id, codigo FROM productos_propios WHERE cliente_id=$1',
      [cliente_id]
    );
    const existMap = new Map(existRes.rows.map(r => [String(r.codigo || '').trim().toUpperCase(), r.id]));

    let nuevos = 0, actualizados = 0, errores = 0;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const BATCH = 100;
      for (let i = 0; i < filas.length; i += BATCH) {
        const lote = filas.slice(i, i + BATCH);
        for (const prod of lote) {
          const descripcion = prod.descripcion.trim();
          const codigo = prod.codigo.trim();
          if (!descripcion && !codigo) continue;
          const key = codigo.toUpperCase();
          try {
            const lPCF = calcPCF(toNum(prod.precio_costo), toNum(prod.descuento_1), toNum(prod.descuento_2), toNum(prod.descuento_3));
            const lPVF = toNum(prod.precio_venta_1) || lPCF || 0;
            if (existMap.has(key)) {
              await client.query(
                `UPDATE productos_propios SET
                   descripcion=$1,
                   precio_costo=COALESCE($2, precio_costo),
                   precio_venta_1=COALESCE($3, precio_venta_1),
                   precio_venta_2=COALESCE($4, precio_venta_2),
                   precio_venta_3=COALESCE($5, precio_venta_3),
                   precio_costo_final=COALESCE($6, precio_costo_final),
                   precio_venta_final=COALESCE($7, precio_venta_final),
                   marca=COALESCE(NULLIF($8,''), marca),
                   rubro=COALESCE(NULLIF($9,''), rubro),
                   unidad_medida=COALESCE(NULLIF($10,''), unidad_medida),
                   ean=COALESCE(NULLIF($11,''), ean),
                   dto_1=COALESCE($12, dto_1), dto_2=COALESCE($13, dto_2), dto_3=COALESCE($14, dto_3),
                   alicuota_iva=COALESCE($15, alicuota_iva),
                   proveedor_id=COALESCE($16, proveedor_id), modificado_en=now()
                 WHERE id=$17 AND cliente_id=$18`,
                [
                  descripcion,
                  toNum(prod.precio_costo), toNum(prod.precio_venta_1), toNum(prod.precio_venta_2),
                  toNum(prod.precio_venta_3),
                  lPCF||null, lPVF||null,
                  prod.marca, prod.rubro, prod.unidad_medida, prod.ean,
                  toNum(prod.descuento_1), toNum(prod.descuento_2), toNum(prod.descuento_3),
                  toNum(prod.iva), proveedor_id, existMap.get(key), cliente_id,
                ]
              );
              actualizados++;
            } else {
              await client.query(
                `INSERT INTO productos_propios
                   (cliente_id, proveedor_id, codigo, descripcion, precio_costo, precio_venta_1,
                    precio_venta_2, precio_venta_3, precio_costo_final, precio_venta_final,
                    marca, rubro, unidad_medida, ean, dto_1, dto_2, dto_3, alicuota_iva, activo)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,true)`,
                [
                  cliente_id, proveedor_id, codigo || null, descripcion,
                  toNum(prod.precio_costo) ?? 0, toNum(prod.precio_venta_1) ?? 0,
                  toNum(prod.precio_venta_2) ?? 0, toNum(prod.precio_venta_3) ?? 0,
                  lPCF||0, lPVF||0,
                  prod.marca || null, prod.rubro || null, prod.unidad_medida || null, prod.ean || null,
                  toNum(prod.descuento_1) ?? 0, toNum(prod.descuento_2) ?? 0,
                  toNum(prod.descuento_3) ?? 0, toNum(prod.iva) ?? 0,
                ]
              );
              if (key) existMap.set(key, -1);
              nuevos++;
            }
          } catch { errores++; }
        }
      }
      await client.query(
        `INSERT INTO importaciones_historial
           (cliente_id, proveedor_id, total_excel, nuevos, aplicados, errores)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [cliente_id, proveedor_id, filas.length, nuevos, nuevos + actualizados, errores]
      );
      await client.query('COMMIT');
      res.json({ ok: true, importados: nuevos + actualizados, nuevos, actualizados, errores, proveedor_id });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('POST /aplicar-libre error:', err.message);
    res.status(500).json({ mensaje: 'Error al importar', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINT 10 — PUT /actualizar-precios  (batch price update)
// ═══════════════════════════════════════════════════════════════
router.put('/actualizar-precios', verificarClienteIdBody, async (req, res) => {
  const { cliente_id, productos } = req.body;
  if (!cliente_id || !Array.isArray(productos) || productos.length === 0)
    return res.status(400).json({ mensaje: 'Datos incompletos' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let actualizados = 0;
    for (const p of productos) {
      // Recálculo server-side
      const pc  = Number(p.precio_costo)  || 0;
      const d1  = Number(p.descuento_1)   || 0, d2 = Number(p.descuento_2) || 0, d3 = Number(p.descuento_3) || 0;
      const i1  = Number(p.impuesto_1)    || 0, i2 = Number(p.impuesto_2)  || 0;
      const iva = Number(p.iva)           || 0;
      const u1  = Number(p.utilidad_1)    || 0, u2 = Number(p.utilidad_2)  || 0, u3 = Number(p.utilidad_3) || 0;
      const pcF = pc * (1-d1/100) * (1-d2/100) * (1-d3/100);
      const pv1 = pcF * (1+i1/100) * (1+i2/100) * (1+iva/100) * (1+u1/100);
      const pv2 = pcF * (1+i1/100) * (1+i2/100) * (1+iva/100) * (1+u2/100);
      const pv3 = pcF * (1+i1/100) * (1+i2/100) * (1+iva/100) * (1+u3/100);
      const r = await client.query(
        `UPDATE productos_propios
         SET precio_costo=$1, precio_costo_final=$2,
             dto_1=$3, dto_2=$4, dto_3=$5,
             imp_1=$6, imp_2=$7,
             alicuota_iva=$8,
             utilidad_1=$9, utilidad_2=$10, utilidad_3=$11,
             precio_venta_1=$12, precio_venta_2=$13, precio_venta_3=$14,
             precio_venta_final=$15,
             modificado_en=now()
         WHERE id=$16 AND cliente_id=$17`,
        [
          pc, pcF,
          d1, d2, d3,
          i1, i2,
          iva,
          u1, u2, u3,
          pv1, pv2, pv3,
          pv1,
          p.id, cliente_id,
        ]
      );
      actualizados += r.rowCount;
    }
    await client.query('COMMIT');
    res.json({ ok: true, actualizados });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('PUT /actualizar-precios error:', err.message);
    res.status(500).json({ mensaje: 'Error al actualizar precios', detalle: err.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════════════════════════
// GET /productos/:cliente_id/:id  — producto individual
// ═══════════════════════════════════════════════════════════════
router.get('/productos/:cliente_id/:id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, id } = req.params;
    const r = await pool.query(
      `SELECT p.*, pv.nombre AS proveedor_nombre
       FROM productos_propios p
       LEFT JOIN proveedores pv ON pv.id = p.proveedor_id
       WHERE p.id=$1 AND p.cliente_id=$2 LIMIT 1`,
      [id, cliente_id]
    );
    if (!r.rows[0]) return res.status(404).json({ mensaje: 'Producto no encontrado' });
    res.json({ producto: r.rows[0] });
  } catch (err) {
    res.status(500).json({ mensaje: 'Error', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// GET /productos/:cliente_id/:id/historial  — historial precios
// ═══════════════════════════════════════════════════════════════
router.get('/productos/:cliente_id/:id/historial', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, id } = req.params;
    const r = await pool.query(
      `SELECT precio_costo_anterior, precio_venta_anterior, fecha
       FROM productos_propios_precios
       WHERE producto_id=$1 AND cliente_id=$2
       ORDER BY fecha DESC LIMIT 5`,
      [id, cliente_id]
    ).catch(() => ({ rows: [] }));
    res.json({ historial: r.rows });
  } catch (err) {
    res.json({ historial: [] });
  }
});

// ═══════════════════════════════════════════════════════════════
// POST /analizar-diff  — clasificar sin importar (paso 3 UI)
// ═══════════════════════════════════════════════════════════════
router.post('/analizar-diff', upload.single('archivo'), verificarClienteIdBody, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'Se requiere un archivo Excel' });
    const { cliente_id, proveedor } = req.body;
    if (!cliente_id) return res.status(400).json({ mensaje: 'cliente_id requerido' });

    const cfg = typeof req.body.configuracion === 'string'
      ? JSON.parse(req.body.configuracion) : (req.body.configuracion || {});
    const { hojas_seleccionadas = [], mapeo = {}, marca_defecto, rubro_defecto } = cfg;
    const alcance = normalizarAlcanceImportacion(cfg.alcance_importacion, proveedor);
    if (!alcance) return res.status(400).json({ mensaje: 'Elegí un proveedor, rubro o marca para definir el alcance' });
    const defaultsAlcance = {
      rubro: alcance.tipo === 'rubro' ? alcance.clave : rubro_defecto,
      marca: alcance.tipo === 'marca' ? alcance.clave : marca_defecto,
    };

    // Guardar archivo temporal 30 min
    const tempId = genTempId();
    tempFiles.set(tempId, {
      buffer: req.file.buffer,
      nombreArchivo: req.file.originalname,
      expires: Date.now() + 30 * 60 * 1000,
      cliente_id: String(cliente_id),
      procesadas: new Set(),
      reintentables: new Set(),
      enProceso: false,
    });

    // Resolver proveedor_id
    let proveedor_id = null;
    if (proveedor && proveedor.trim()) {
      const pe = await pool.query('SELECT id FROM proveedores WHERE cliente_id=$1 AND nombre=$2 LIMIT 1', [cliente_id, proveedor.trim()]);
      if (pe.rows[0]) proveedor_id = pe.rows[0].id;
    }
    const prefix = calcPrefix(proveedor || '');
    const perfilesMapeo = await cargarPerfilesMapeo(cliente_id, proveedor_id, cfg);
    Object.assign(tempFiles.get(tempId), { proveedor: String(proveedor || '').trim(), configuracion: JSON.stringify(cfg), perfilesMapeo });

    // Cargar DB — productos del cliente
    const dbRes = await pool.query(
      `SELECT id, codigo, proveedor_id, descripcion,
              precio_costo, precio_venta_1, precio_venta_2, precio_venta_3, precio_venta_final,
              dto_1, dto_2, dto_3, alicuota_iva, utilidad_1, utilidad_2, utilidad_3,
              imp_1, imp_2, stock_actual, stock_minimo, marca, rubro, activo, unidad_medida, ean, modificado_en::text AS version_fila
       FROM productos_propios WHERE cliente_id=$1`,
      [cliente_id]
    );
    const dbMap = mapearProductosPorCodigo(dbRes.rows);

    // Nombres de proveedores para mostrar en UI
    const provRes = await pool.query('SELECT id, nombre FROM proveedores WHERE cliente_id=$1', [cliente_id]);
    const provNombres = new Map(provRes.rows.map(r => [Number(r.id), r.nombre]));

    // Leer Excel
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, cellNF: true });

    const CAMPOS_DIFF = [
      { campo: 'precio_costo',      label: 'Precio costo', tipo: 'num' },
      { campo: 'precio_venta_1',    label: 'PV1',          tipo: 'num' },
      { campo: 'precio_venta_2',    label: 'PV2',          tipo: 'num' },
      { campo: 'precio_venta_final',label: 'PV Final',     tipo: 'num' },
      { campo: 'precio_venta_3',    label: 'PV3',          tipo: 'num' },
      { campo: 'descripcion',       label: 'Descripción',  tipo: 'str' },
      { campo: 'marca',             label: 'Marca',        tipo: 'str' },
      { campo: 'rubro',             label: 'Rubro',        tipo: 'str' },
      { campo: 'unidad_medida',     label: 'Unidad',       tipo: 'str' },
      { campo: 'ean',               label: 'EAN',          tipo: 'str' },
      { campo: 'dto_1',             label: 'Descuento 1%', tipo: 'num' },
      { campo: 'dto_2',             label: 'Descuento 2%', tipo: 'num' },
      { campo: 'dto_3',             label: 'Descuento 3%', tipo: 'num' },
      { campo: 'alicuota_iva',      label: 'IVA%',         tipo: 'num' },
      { campo: 'stock_actual',      label: 'Stock',        tipo: 'num' },
      { campo: 'stock_minimo',      label: 'Stock mínimo', tipo: 'num' },
    ];

    const nuevos = [], actualizar = [], prefijados = [], omitidosPrevistos = [], conflictosPerfiles = [];
    const erroresValidacion = [], interpretaciones = [], datosFicha = [];
    const versiones = new Map();
    const idsPresentes = new Set(), identidadesExcel = new Set(), identidadesCandidatasExcel = new Set(), filasInvalidas = new Set();
    let preciosSuben = 0, preciosBajan = 0, preciosSinCambio = 0, sumVar = 0, cntVar = 0;
    let filasConPerfilAplicado = 0;
    for (const hojaName of hojas_seleccionadas) {
      if (!wb.Sheets[hojaName]) continue;
      const filas = XLSX.utils.sheet_to_json(wb.Sheets[hojaName], { header: 1, defval: '' });
      if (!filas.length) continue;
      const headerIdx = detectarEncabezado(filas);
      const enc = filas[headerIdx].map(c => String(c).trim());
      const datos = filas
        .map((fila, idx) => ({ fila, filaExcel: idx + 1 }))
        .slice(headerIdx + 1)
        .filter(({ fila }) => fila.some(c => c !== '' && c != null));

      for (const { fila, filaExcel } of datos) {
        const resolucionPerfil = resolverMapeoFila(mapeo, fila, enc, perfilesMapeo, defaultsAlcance);
        const mapeoFila = resolucionPerfil.mapeo;
        const rowId = hojaName + ':' + filaExcel;
        if (resolucionPerfil.perfiles_aplicados.length) filasConPerfilAplicado++;
        if (resolucionPerfil.conflictos.length) conflictosPerfiles.push({
          row_id: rowId, codigo: val(fila, mapeo.codigo, enc),
          rubro: resolucionPerfil.rubro, marca: resolucionPerfil.marca,
          conflictos: resolucionPerfil.conflictos, prevalece: 'marca',
        });
        const descCols = Array.isArray(mapeo.descripcion) ? mapeo.descripcion : (mapeo.descripcion ? [mapeo.descripcion] : []);
        const descripcion = descCols.map(c => val(fila, c, enc)).filter(Boolean).join(' ').trim();
        const codigo = val(fila, mapeo.codigo, enc) || null;
        if (!descripcion && !codigo) {
          omitidosPrevistos.push({ row_id: rowId, codigo, descripcion, motivo: 'Código y descripción vacíos' });
          continue;
        }
        const rubro = resolucionPerfil.rubro || null;
        const marca = resolucionPerfil.marca || null;
        const filaAlcance = { proveedor_id, rubro, marca };
        if (alcance.tipo !== 'proveedor' && !perteneceAlcanceImportacion(filaAlcance, alcance, proveedor_id)) {
          omitidosPrevistos.push({ row_id: rowId, codigo, descripcion, rubro, marca,
            motivo: 'Fila fuera del alcance elegido: ' + alcance.tipo + ' ' + alcance.clave });
          continue;
        }
        const identidad = identidadExcelImportacion(codigo, descripcion);
        if (identidadesExcel.has(identidad)) {
          omitidosPrevistos.push({ row_id: rowId, codigo, descripcion, motivo: 'Producto duplicado en Excel dentro del mismo alcance' });
          continue;
        }
        identidadesExcel.add(identidad);
        for (const candidato of candidatosCodigoImportacion(codigo, prefix, rubro, marca)) {
          identidadesCandidatasExcel.add(identidadExcelImportacion(candidato, descripcion));
        }
        const numericos = leerNumerosV2(fila, mapeoFila, enc, hojaName, filaExcel, wb.Sheets[hojaName]);
        interpretaciones.push(...numericos.celdas.filter(c => c.estado !== 'vacio'));
        if (numericos.errores.length) {
          filasInvalidas.add(rowId);
          erroresValidacion.push(...numericos.errores.map(e => ({ ...e, row_id: `${hojaName}:${filaExcel}` })));
          continue;
        }
        const camposExcel = {
          precio_costo:       numericos.valores.precio_costo,
          precio_venta_1:     numericos.valores.precio_venta_1,
          precio_venta_2:     numericos.valores.precio_venta_2,
          precio_venta_final: numericos.valores.precio_venta_1,
          precio_venta_3:     numericos.valores.precio_venta_3,
          descripcion:        descripcion || null,
          marca:              marca,
          rubro:              rubro,
          unidad_medida:      val(fila, mapeoFila.unidad_medida, enc) || null,
          ean:                val(fila, mapeoFila.ean, enc) || null,
          dto_1:              numericos.valores.dto_1,
          dto_2:              numericos.valores.dto_2,
          dto_3:              numericos.valores.dto_3,
          alicuota_iva:       numericos.valores.alicuota_iva,
          stock_actual:       numericos.valores.stock_actual,
          stock_minimo:       numericos.valores.stock_minimo,
        };

        const destino = resolverFilaRevisada(codigo, descripcion, rubro, marca, alcance, proveedor_id, prefix, dbMap, cfg.decisiones_fila?.[rowId]);
        if (destino.conflicto) prefijados.push({ ...destino.conflicto, row_id:rowId,
          proveedor_existente: provNombres.get(Number(destino.conflicto.proveedor_id)) || 'Otro alcance' });
        if (destino.conservarDescripcion) camposExcel.descripcion = destino.existing.descripcion;
        if (destino.tipo === 'omitido') {
          omitidosPrevistos.push({ row_id: rowId, codigo, descripcion, motivo: destino.motivo });
          continue;
        }

        const faltantes = faltantesFila(numericos, destino);
        const sinDato = faltantes.filter(f => f.valor == null);
        const ficha = destino.tipo === 'actualizar' ? destino.existing : null;
        const calculo = resolverPreciosImportados(numericos.valores, ficha, mapeoFila);
        if (sinDato.length || calculo.ambiguo) {
          filasInvalidas.add(rowId);
          erroresValidacion.push({row_id:rowId, hoja:hojaName, fila:filaExcel, codigo,
            columna:sinDato.map(f => f.nombre).join(', '), motivo:sinDato.length
              ? 'Falta el dato en Excel y en Productos' : 'Revisar la lista de precio activa en Productos'});
          continue;
        }
        if (ficha) versiones.set(rowId, {id:ficha.id, version:ficha.version_fila});
        if (faltantes.length) datosFicha.push({row_id:rowId, codigo, descripcion, campos:faltantes});
        [camposExcel.precio_venta_1, camposExcel.precio_venta_2, camposExcel.precio_venta_3] = calculo.precios;
        camposExcel.precio_venta_final = calculo.final;
        if (destino.tipo === 'nuevo') {
          nuevos.push({ row_id: rowId, codigo, codigo_final: destino.codigo_final, descripcion, rubro, marca,
            perfiles: resolucionPerfil.perfiles_aplicados });
          const claveNueva = destino.codigo_final.toUpperCase();
          if (!dbMap.has(claveNueva)) dbMap.set(claveNueva, []);
          dbMap.get(claveNueva).push({ codigo: destino.codigo_final, descripcion, proveedor_id, rubro, marca, id: null });
        } else {
          const existing = destino.existing;
          if (existing.id != null) idsPresentes.add(Number(existing.id));
          // Coincidencia de código y descripción dentro del alcance elegido
            const diffs = [];
            for (const { campo, label, tipo } of CAMPOS_DIFF) {
              const vEx = camposExcel[campo];
              if (vEx === null || vEx === undefined) continue;
              const vDb = existing[campo];
              const changed = tipo === 'num'
                ? Math.abs((parseFloat(vEx) || 0) - (parseFloat(vDb) || 0)) > 0.001
                : String(vEx || '').trim() !== String(vDb || '').trim();
              if (changed) {
                const celda = tipo === 'num' ? numericos.celdas.find(c => c.campo === campo) : null;
                diffs.push({
                  campo, label, anterior: vDb ?? null, nuevo: vEx,
                  valor_original: celda?.valor_original ?? String(vEx),
                  valor_interpretado: vEx,
                  diferencia: tipo === 'num' ? Number(vEx) - (parseFloat(vDb) || 0) : null,
                });
              }
            }

            // Estadísticas de precio
            const pcDb = parseFloat(existing.precio_costo) || 0;
            const pcEx = camposExcel.precio_costo;
            if (pcEx !== null) {
              if (pcEx > pcDb)      { preciosSuben++;    sumVar += pcDb > 0 ? ((pcEx - pcDb) / pcDb) * 100 : 0; cntVar++; }
              else if (pcEx < pcDb) { preciosBajan++;    sumVar += pcDb > 0 ? ((pcEx - pcDb) / pcDb) * 100 : 0; cntVar++; }
              else                   preciosSinCambio++;
            }

            actualizar.push({ row_id: rowId, codigo, descripcion: camposExcel.descripcion, id: existing.id, rubro, marca,
              diffs, perfiles: resolucionPerfil.perfiles_aplicados });
        }
      }
    }

    const elegidos = new Set(actualizar.filter(p=>cfg.decisiones_fila?.[p.row_id]?.accion==='actualizar').map(p=>p.id));
    const usados = new Set();
    for (const p of actualizar) {
      if (elegidos.has(p.id) && usados.has(p.id)) return res.status(409).json({mensaje:'Dos filas actualizarían el mismo artículo. Elegí una y omití la otra.'});
      usados.add(p.id);
    }
    // Ausencia informativa: jamás modifica el estado del producto.
    const ausentes = dbRes.rows.filter(row =>
      row.activo && row.codigo &&
      perteneceAlcanceImportacion(row, alcance, proveedor_id) &&
      !idsPresentes.has(Number(row.id)) &&
      !identidadesCandidatasExcel.has(identidadExcelImportacion(row.codigo, row.descripcion))
    ).map(row => ({ id: row.id, codigo: row.codigo, descripcion: row.descripcion,
      rubro: row.rubro, marca: row.marca, precio_costo: parseFloat(row.precio_costo) || 0 }));
    const vistaPrevia = {
      resumen: {
        nuevos:             nuevos.length,
        actualizar:         actualizar.length,
        prefijados:         prefijados.length,
        ausentes:           ausentes.length,
        omitidos:           omitidosPrevistos.length + filasInvalidas.size,
        precios_suben:      preciosSuben,
        precios_bajan:      preciosBajan,
        precios_sin_cambio: preciosSinCambio,
        variacion_promedio: cntVar > 0 ? Math.round(sumVar / cntVar * 10) / 10 : 0,
        errores_validacion: erroresValidacion.length,
      },
      nuevos,
      actualizar,
      prefijados,
      ausentes, omitidos_previstos: omitidosPrevistos, conflictos_perfiles: conflictosPerfiles,
      alcance_importacion: alcance,
      interpretaciones: interpretaciones.slice(0, 500),
      errores_validacion: erroresValidacion, datos_ficha: datosFicha,
      perfiles_por_fila: { proveedor: proveedor || '', excepciones_aplicadas: filasConPerfilAplicado },
    };
    const temporal = tempFiles.get(tempId);
    if (temporal) { temporal.vistaPrevia = vistaPrevia; temporal.versiones = versiones; temporal.nuevas = new Map(nuevos.map(f => [f.row_id, f.codigo_final])); temporal.filasFicha = new Set(datosFicha.map(f => f.row_id)); }
    res.json({ temp_id: tempId, ...vistaPrevia, decisiones_revisadas: cfg.decisiones_fila || {} });
  } catch (err) {
    console.error('POST /analizar-diff error:', err.message);
    res.status(500).json({ mensaje: 'Error al analizar', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// POST /analizar-v2  — detectar todas las hojas del Excel
// ═══════════════════════════════════════════════════════════════
router.post('/analizar-v2', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'Se requiere un archivo Excel' });
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const hojas = wb.SheetNames.map(nombre => {
      try {
        const filas = XLSX.utils.sheet_to_json(wb.Sheets[nombre], { header: 1, defval: '' });
        if (!filas.length) return { nombre, columnas: [], total_filas: 0, muestra: [] };
        const headerIdx = detectarEncabezado(filas);
        const columnasConIdx = filas[headerIdx]
          .map((c, i) => ({ nombre: String(c ?? '').trim().replace('[object Object]', ''), idx: i }))
          .filter(({ nombre }) => nombre !== '');
        const columnas = columnasConIdx.map(c => c.nombre);
        const datos = filas.slice(headerIdx + 1).filter(f => f.some(c => c !== '' && c != null));
        const muestra = datos.slice(0, 3).map(fila =>
          Object.fromEntries(columnasConIdx.map(({ nombre, idx }) => [nombre, fila[idx] != null ? String(fila[idx]) : '']))
        );
        return { nombre, columnas, total_filas: datos.length, muestra };
      } catch { return { nombre, columnas: [], total_filas: 0, muestra: [] }; }
    });
    res.json({ hojas });
  } catch (err) {
    console.error('POST /analizar-v2 error:', err.message);
    res.status(500).json({ mensaje: 'Error al analizar', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// POST /importar-v2  — importar con selección de hojas
// ═══════════════════════════════════════════════════════════════
const OPERACION_IMPORTACION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function estadoOperacionImportacion(row) {
  const sinConfirmacion = row.estado === 'en_curso' &&
    Date.now() - new Date(row.actualizado_en).getTime() > 15 * 60 * 1000;
  return {
    operacion_id: row.id,
    estado: sinConfirmacion ? 'sin_confirmacion' : row.estado,
    filas_evaluadas: row.filas_evaluadas,
    resultado: row.resultado,
    mensaje: row.error,
  };
}

function responderOperacionExistente(res, row) {
  const estado = estadoOperacionImportacion(row);
  if (row.estado === 'completada') return res.json({ ...row.resultado, operacion_id: row.id, estado: 'completada' });
  if (row.estado === 'fallida') return res.status(409).json(estado);
  return res.status(202).json(estado);
}

router.get('/importar-v2/estado/:cliente_id/:operacion_id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, operacion_id } = req.params;
    if (!OPERACION_IMPORTACION_RE.test(operacion_id)) return res.status(400).json({ mensaje: 'ID de importacion invalido' });
    const op = await pool.query(
      'SELECT id, estado, filas_evaluadas, resultado, error, actualizado_en FROM importaciones_v2_operaciones WHERE id=$1 AND cliente_id=$2',
      [operacion_id, cliente_id]
    );
    if (!op.rows[0]) return res.status(404).json({ mensaje: 'Operacion no encontrada' });
    return res.json(estadoOperacionImportacion(op.rows[0]));
  } catch (err) {
    console.error('GET /importar-v2/estado error:', err.message);
    return res.status(500).json({ mensaje: 'No se pudo consultar la importacion' });
  }
});
router.post('/importar-v2', (req, res, next) => { req.setTimeout(300000); next(); }, upload.single('archivo'), verificarClienteIdBody, async (req, res) => {
  const client = await pool.connect();
  let tempEntrada = null;
  let operacionRegistrada = false;
  let operacionConfirmada = false;
  try {
    const { cliente_id, operacion_id } = req.body;
    if (!OPERACION_IMPORTACION_RE.test(String(operacion_id || ''))) {
      return res.status(400).json({ mensaje: 'ID de importacion invalido' });
    }
    const anterior = await pool.query(
      'SELECT id, estado, filas_evaluadas, resultado, error, actualizado_en FROM importaciones_v2_operaciones WHERE id=$1 AND cliente_id=$2',
      [operacion_id, cliente_id]
    );
    if (anterior.rows[0]) return responderOperacionExistente(res, anterior.rows[0]);

    // Aceptar archivo subido O temp_id del análisis previo
    let fileBuffer;
    if (req.file) {
      fileBuffer = req.file.buffer;
    } else {
      const tmpId = req.body.temp_id;
      if (!tmpId) return res.status(400).json({ mensaje: 'Se requiere un archivo Excel o temp_id' });
      const tmp = tempFiles.get(tmpId);
      if (!tmp) return res.status(400).json({ mensaje: 'Archivo temporal no encontrado o expirado. Volvé al mapeo y analizá de nuevo.' });
      if (tmp.cliente_id && String(tmp.cliente_id) !== String(req.body.cliente_id)) {
        return res.status(403).json({ mensaje: 'El análisis temporal no pertenece a este cliente' });
      }
      if (tmp.enProceso) return res.status(409).json({ mensaje: 'Esta importación ya se está procesando' });
      tmp.enProceso = true;
      tmp.expires = Date.now() + 30 * 60 * 1000;
      tempEntrada = tmp;
      fileBuffer = tmp.buffer;
    }

    const { proveedor } = req.body;
    const cfg = typeof req.body.configuracion === 'string'
      ? JSON.parse(req.body.configuracion) : (req.body.configuracion || {});
    const { hojas_seleccionadas = [], mapeo = {}, marca_defecto, rubro_defecto } = cfg;
    const alcance = normalizarAlcanceImportacion(cfg.alcance_importacion, proveedor);
    if (!alcance) return res.status(400).json({ mensaje: 'Elegí un proveedor, rubro o marca para definir el alcance' });
    const defaultsAlcance = {
      rubro: alcance.tipo === 'rubro' ? alcance.clave : rubro_defecto,
      marca: alcance.tipo === 'marca' ? alcance.clave : marca_defecto,
    };
    if (tempEntrada?.vistaPrevia?.datos_ficha?.length && req.body.usar_datos_ficha !== 'si') return res.status(409).json({mensaje:'Aceptá usar los valores de Productos antes de importar.'});
    if (cfg.decisiones_fila && !tempEntrada?.vistaPrevia) return res.status(409).json({mensaje:'Revisá la vista previa antes de confirmar tus decisiones.'});
    if (tempEntrada && (tempEntrada.proveedor !== String(proveedor || '').trim() ||
        tempEntrada.configuracion !== JSON.stringify(cfg))) {
      return res.status(409).json({ mensaje: 'El proveedor o mapeo cambió desde la previsualización. Analizá de nuevo.' });
    }

    let proveedor_id = null;
    if (proveedor && proveedor.trim()) {
      const pe = await pool.query('SELECT id FROM proveedores WHERE cliente_id=$1 AND nombre=$2 LIMIT 1', [cliente_id, proveedor.trim()]);
      if (pe.rows[0]) { proveedor_id = pe.rows[0].id; }
      else { const ins = await pool.query('INSERT INTO proveedores (cliente_id, nombre, activo) VALUES ($1,$2,true) RETURNING id', [cliente_id, proveedor.trim()]); proveedor_id = ins.rows[0].id; }
    }
    const prefix = calcPrefix(proveedor || '');
    const perfilesMapeo = tempEntrada?.perfilesMapeo || await cargarPerfilesMapeo(cliente_id, proveedor_id, cfg);


    const wb = XLSX.read(fileBuffer, { type: 'buffer', cellDates: true, cellNF: true });
    const existRes = await pool.query('SELECT id, codigo, descripcion, proveedor_id, rubro, marca, activo FROM productos_propios WHERE cliente_id=$1', [cliente_id]);
    const existMap = mapearProductosPorCodigo(existRes.rows);

    let soloFilas = null;
    if (req.body.solo_filas) {
      try {
        const parsed = typeof req.body.solo_filas === 'string' ? JSON.parse(req.body.solo_filas) : req.body.solo_filas;
        if (!Array.isArray(parsed) || parsed.some(id => typeof id !== 'string')) throw new Error('invalid');
        soloFilas = new Set(parsed);
      } catch {
        return res.status(400).json({ mensaje: 'Lista de filas para reintento inválida' });
      }
      if (!tempEntrada) return res.status(400).json({ mensaje: 'El reintento requiere un temp_id vigente' });
      const noAutorizadas = [...soloFilas].filter(id => !tempEntrada.reintentables.has(id));
      if (noAutorizadas.length) {
        return res.status(409).json({ mensaje: 'El reintento contiene filas que no fallaron en la ejecución anterior' });
      }
    }

    const creada = await pool.query(
      `INSERT INTO importaciones_v2_operaciones (id, cliente_id, proveedor, estado)
       VALUES ($1,$2,$3,'en_curso') ON CONFLICT (id) DO NOTHING RETURNING id`,
      [operacion_id, cliente_id, proveedor || null]
    );
    if (!creada.rowCount) {
      const existente = await pool.query(
        'SELECT id, estado, filas_evaluadas, resultado, error, actualizado_en FROM importaciones_v2_operaciones WHERE id=$1 AND cliente_id=$2',
        [operacion_id, cliente_id]
      );
      if (!existente.rows[0]) return res.status(409).json({ mensaje: 'ID de importacion ya utilizado' });
      return responderOperacionExistente(res, existente.rows[0]);
    }
    operacionRegistrada = true;

    let totalSolicitados = 0, totalNuevos = 0, totalActualizados = 0, totalOmitidos = 0, totalFallidos = 0;
    let filasConPerfilAplicado = 0;
    const idsPresentes = new Set(), identidadesExcel = new Set(), identidadesCandidatasExcel = new Set();
    const procesados = [], conflictosPerfiles = [];
    const porHoja = [];
    const detalle = [];
    const filasExitosas = [];
    const filasFallidas = [];
    const BATCH = 100;

    await client.query('BEGIN');
    await fijarRegistro(client, registroProducto('importacion', 'Importación Excel', operacion_id));
    for (const hojaName of hojas_seleccionadas) {
      if (!wb.Sheets[hojaName]) continue;
      const filas = XLSX.utils.sheet_to_json(wb.Sheets[hojaName], { header: 1, defval: '' });
      if (!filas.length) { porHoja.push({ hoja: hojaName, solicitados: 0, nuevos: 0, actualizados: 0, omitidos: 0, fallidos: 0, errores: 0 }); continue; }
      const headerIdx = detectarEncabezado(filas);
      const enc = filas[headerIdx].map(c => String(c).trim());
      const datos = filas
        .map((fila, idx) => ({ fila, filaExcel: idx + 1 }))
        .slice(headerIdx + 1)
        .filter(({ fila }) => fila.some(c => c !== '' && c != null));
      let solicitados = 0, nuevos = 0, actualizados = 0, omitidos = 0, fallidos = 0;

      for (let i = 0; i < datos.length; i += BATCH) {
        for (const { fila, filaExcel } of datos.slice(i, i + BATCH)) {
          const rowId = `${hojaName}:${filaExcel}`;
          if (soloFilas && !soloFilas.has(rowId)) continue;
          solicitados++;
          totalSolicitados++;

          if (tempEntrada?.procesadas.has(rowId)) {
            omitidos++; totalOmitidos++;
            detalle.push({ row_id: rowId, hoja: hojaName, fila: filaExcel, etapa: 'idempotencia', estado: 'omitido', motivo: 'La fila ya fue procesada correctamente' });
            continue;
          }

          const resolucionPerfil = resolverMapeoFila(mapeo, fila, enc, perfilesMapeo, defaultsAlcance);
          const mapeoFila = resolucionPerfil.mapeo;
          if (resolucionPerfil.perfiles_aplicados.length) filasConPerfilAplicado++;
          if (resolucionPerfil.conflictos.length) conflictosPerfiles.push({
            row_id: rowId, codigo: val(fila, mapeo.codigo, enc),
            rubro: resolucionPerfil.rubro, marca: resolucionPerfil.marca,
            conflictos: resolucionPerfil.conflictos, prevalece: 'marca',
          });
          const descCols = Array.isArray(mapeo.descripcion) ? mapeo.descripcion : (mapeo.descripcion ? [mapeo.descripcion] : []);
          const descripcion = descCols.map(c => val(fila, c, enc)).filter(Boolean).join(' ').trim();
          const codigo = val(fila, mapeo.codigo, enc) || null;
          const rubro = resolucionPerfil.rubro || null;
          const marca = resolucionPerfil.marca || null;
          if (!descripcion || !codigo) {
            omitidos++; totalOmitidos++;
            detalle.push({ row_id: rowId, hoja: hojaName, fila: filaExcel, codigo, etapa: 'validacion',
              estado: 'omitido', motivo: 'Código y descripción son obligatorios para identificar el producto' });
            continue;
          }
          const filaAlcance = { proveedor_id, rubro, marca };
          if (alcance.tipo !== 'proveedor' && !perteneceAlcanceImportacion(filaAlcance, alcance, proveedor_id)) {
            omitidos++; totalOmitidos++;
            detalle.push({ row_id: rowId, hoja: hojaName, fila: filaExcel, codigo, etapa: 'alcance',
              estado: 'omitido', motivo: 'Fila fuera del alcance elegido: ' + alcance.tipo + ' ' + alcance.clave });
            continue;
          }
          const identidad = identidadExcelImportacion(codigo, descripcion);
          if (identidadesExcel.has(identidad)) {
            omitidos++; totalOmitidos++;
            detalle.push({ row_id: rowId, hoja: hojaName, fila: filaExcel, codigo, etapa: 'validacion',
              estado: 'omitido', motivo: 'Producto duplicado en Excel dentro del mismo alcance' });
            continue;
          }
          identidadesExcel.add(identidad);
          for (const candidato of candidatosCodigoImportacion(codigo, prefix, rubro, marca)) {
            identidadesCandidatasExcel.add(identidadExcelImportacion(candidato, descripcion));
          }
          const numericos = leerNumerosV2(fila, mapeoFila, enc, hojaName, filaExcel, wb.Sheets[hojaName]);
          if (numericos.errores.length) {
            omitidos++; totalOmitidos++;
            detalle.push(...numericos.errores.map(e => ({ ...e, row_id: rowId, estado: 'omitido' })));
            continue;
          }

          const destino = resolverFilaRevisada(codigo, descripcion, rubro, marca, alcance, proveedor_id, prefix, existMap, cfg.decisiones_fila?.[rowId]);
          if (destino.tipo === 'omitido') {
            omitidos++; totalOmitidos++;
            detalle.push({ row_id: rowId, hoja: hojaName, fila: filaExcel, codigo, etapa: 'coincidencia',
              estado: 'omitido', motivo: destino.motivo });
            continue;
          }
          await client.query('SAVEPOINT fila_importacion');
          try {
            const campos = {
              precio_costo:   numericos.valores.precio_costo,
              precio_venta_1: numericos.valores.precio_venta_1,
              precio_venta_2: numericos.valores.precio_venta_2,
              precio_venta_3: numericos.valores.precio_venta_3,
              marca,
              rubro,
              unidad_medida:  val(fila, mapeoFila.unidad_medida, enc) || null,
              ean:            val(fila, mapeoFila.ean, enc) || null,
              dto_1:          numericos.valores.dto_1,
              dto_2:          numericos.valores.dto_2,
              dto_3:          numericos.valores.dto_3,
              alicuota_iva:   numericos.valores.alicuota_iva,
              stock_actual:   numericos.valores.stock_actual,
              stock_minimo:   numericos.valores.stock_minimo,
              utilidad_1:     numericos.valores.utilidad_1,
              utilidad_2:     numericos.valores.utilidad_2,
              utilidad_3:     numericos.valores.utilidad_3,
            };
            const previa = tempEntrada?.versiones?.get(rowId);
            if (tempEntrada?.vistaPrevia && !previa) {
              const nuevoPrevisto = tempEntrada.nuevas?.get(rowId);
              if (!nuevoPrevisto) {
                await client.query('RELEASE SAVEPOINT fila_importacion');
                omitidos++; totalOmitidos++;
                detalle.push({row_id:rowId, hoja:hojaName, fila:filaExcel, codigo, estado:'omitido', motivo:'La fila quedó pendiente de revisión en la vista previa'});
                continue;
              }
              if (destino.tipo !== 'nuevo' || nuevoPrevisto !== destino.codigo_final) throw new Error('Cambió el destino previsto. Revisá la fila.');
            }
            if (previa && destino.tipo !== 'actualizar') throw new Error('El destino cambió después de la vista previa. Revisá la fila.');
            let ficha = null;
            if (destino.tipo === 'actualizar') {
              const actual = await client.query('SELECT *, modificado_en::text AS version_fila FROM productos_propios WHERE id=$1 AND cliente_id=$2 FOR UPDATE', [destino.existing.id, cliente_id]);
              ficha = actual.rows[0];
              if (!ficha || (previa && (String(previa.id) !== String(ficha.id) || previa.version !== ficha.version_fila))) throw new Error('El artículo cambió después de la vista previa. Revisá la fila.');
            }
            const faltantes = faltantesFila(numericos, {...destino, existing:ficha});
            if (faltantes.some(f => f.valor == null) || (faltantes.length && !(req.body.usar_datos_ficha === 'si' && tempEntrada?.filasFicha?.has(rowId)))) {
              await client.query('RELEASE SAVEPOINT fila_importacion');
              omitidos++; totalOmitidos++;
              detalle.push({row_id:rowId, hoja:hojaName, fila:filaExcel, codigo, estado:'omitido', motivo:'Hay campos faltantes sin valor de ficha aceptado'});
              continue;
            }
            const {pcf, precios:[pv1,pv2,pv3], final:pvFinal, ambiguo} = resolverPreciosImportados(campos, ficha, mapeoFila);
            if (ambiguo) throw new Error('Revisar la lista de precio activa en Productos');
            if (destino.tipo === 'actualizar') {
              const existing = destino.existing;
              // CASO 1 — coincidencia exacta en el alcance
                const upd = await client.query(
                  `UPDATE productos_propios SET descripcion=$1,
                   precio_costo=COALESCE($3,precio_costo),precio_venta_1=COALESCE($4,precio_venta_1),
                   precio_venta_2=COALESCE($5,precio_venta_2),precio_venta_3=COALESCE($6,precio_venta_3),
                   marca=COALESCE($7,marca),rubro=COALESCE($8,rubro),
                   unidad_medida=COALESCE($9,unidad_medida),ean=COALESCE($10,ean),
                   dto_1=COALESCE($11,dto_1),dto_2=COALESCE($12,dto_2),dto_3=COALESCE($13,dto_3),
                   alicuota_iva=COALESCE($14,alicuota_iva),
                   stock_actual=COALESCE($15,stock_actual),stock_minimo=COALESCE($16,stock_minimo),
                   precio_costo_final=COALESCE($17,precio_costo_final),
                   precio_venta_final=COALESCE($18,precio_venta_final),
                   utilidad_1=COALESCE($21,utilidad_1),utilidad_2=COALESCE($22,utilidad_2),utilidad_3=COALESCE($23,utilidad_3),
                   activo=true,modificado_en=now() WHERE id=$19 AND cliente_id=$20
                   AND descripcion=$27 AND codigo=$26 AND (NOT $28::boolean OR proveedor_id=$2)
                   AND (($24='proveedor' AND proveedor_id=$2)
                     OR ($24='rubro' AND COALESCE(rubro,'')=$25)
                     OR ($24='marca' AND COALESCE(marca,'')=$25))`,
                  [destino.conservarDescripcion ? existing.descripcion : descripcion,proveedor_id,campos.precio_costo,pv1,pv2,
                   pv3,campos.marca,campos.rubro,campos.unidad_medida,campos.ean,
                   campos.dto_1,campos.dto_2,campos.dto_3,campos.alicuota_iva,
                   campos.stock_actual,campos.stock_minimo,
                   pcf, pvFinal,
                   existing.id,cliente_id,
                   campos.utilidad_1,campos.utilidad_2,campos.utilidad_3,
                   alcance.tipo, alcance.tipo === 'rubro' ? existing.rubro : existing.marca,
                   existing.codigo, existing.descripcion, Boolean(destino.conservarDescripcion)]
                );
                if (upd.rowCount !== 1) throw new Error('El producto cambió de alcance durante la importación');
                idsPresentes.add(Number(existing.id));
                actualizados++;
                procesados.push({ row_id: rowId, hoja: hojaName, fila: filaExcel, codigo: destino.codigo_final,
                  descripcion: destino.conservarDescripcion ? existing.descripcion : descripcion, rubro, marca, estado: 'actualizado', ...(destino.conservarDescripcion && {decision:'conservar_descripcion',descripcion_excel:descripcion}), perfiles: resolucionPerfil.perfiles_aplicados });
            } else {
              // CASO 2 — identidad nueva: insertar con el código libre elegido
              const codigoFinal = destino.codigo_final;
              const ins = await client.query(
                `INSERT INTO productos_propios
                 (cliente_id,proveedor_id,codigo,descripcion,precio_costo,precio_venta_1,precio_venta_2,
                  precio_venta_3,marca,rubro,unidad_medida,ean,dto_1,dto_2,dto_3,alicuota_iva,
                  stock_actual,stock_minimo,precio_costo_final,precio_venta_final,
                  utilidad_1,utilidad_2,utilidad_3,activo)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,true) RETURNING id`,
                [cliente_id,proveedor_id,codigoFinal,descripcion,
                 campos.precio_costo||0,pv1||0,pv2||0,pv3||0,
                 campos.marca,campos.rubro,campos.unidad_medida,campos.ean,
                 campos.dto_1||0,campos.dto_2||0,campos.dto_3||0,campos.alicuota_iva||0,
                 campos.stock_actual||0,campos.stock_minimo||0,
                 pcf||0, pvFinal||0,
                 campos.utilidad_1||0,campos.utilidad_2||0,campos.utilidad_3||0]
              );
              const finalKey = codigoFinal.trim().toUpperCase();
              if (!existMap.has(finalKey)) existMap.set(finalKey, []);
              existMap.get(finalKey).push({ id: ins.rows[0].id, codigo: codigoFinal, descripcion,
                proveedor_id, rubro, marca, activo: true });
              idsPresentes.add(Number(ins.rows[0].id));
              nuevos++;
              procesados.push({ row_id: rowId, hoja: hojaName, fila: filaExcel, codigo: codigoFinal,
                descripcion, rubro, marca, estado: 'nuevo', perfiles: resolucionPerfil.perfiles_aplicados });
            }
            await client.query('RELEASE SAVEPOINT fila_importacion');
            filasExitosas.push(rowId);

          } catch (errFila) {
            await client.query('ROLLBACK TO SAVEPOINT fila_importacion').catch(() => {});
            await client.query('RELEASE SAVEPOINT fila_importacion').catch(() => {});
            fallidos++; totalFallidos++; filasFallidas.push(rowId);
            detalle.push({
              row_id: rowId, hoja: hojaName, fila: filaExcel, codigo,
              etapa: 'escritura', estado: 'fallido',
              motivo: 'No se pudo guardar esta fila. Podés reintentarla sin repetir las filas exitosas.',
            });
            console.error(`POST /importar-v2 fila ${rowId}:`, errFila.message);
          }
        }
        await pool.query(
          `UPDATE importaciones_v2_operaciones SET filas_evaluadas=$3, actualizado_en=now()
           WHERE id=$1 AND cliente_id=$2 AND estado='en_curso'`,
          [operacion_id, cliente_id, totalSolicitados]
        );
      }
      totalNuevos += nuevos; totalActualizados += actualizados;
      porHoja.push({ hoja: hojaName, solicitados, nuevos, actualizados, omitidos, fallidos, errores: omitidos + fallidos });
    }
    // La ausencia se informa en el resultado de esta importación; no modifica productos.
    const ausentes = soloFilas ? [] : existRes.rows.filter(row =>
      row.activo && row.codigo &&
      perteneceAlcanceImportacion(row, alcance, proveedor_id) &&
      !idsPresentes.has(Number(row.id)) &&
      !identidadesCandidatasExcel.has(identidadExcelImportacion(row.codigo, row.descripcion))
    ).map(row => ({ codigo: row.codigo, descripcion: row.descripcion,
      rubro: row.rubro, marca: row.marca, estado: 'ausente' }));
    if (proveedor_id) {
      await client.query(
        `INSERT INTO importaciones_historial (cliente_id,proveedor_id,nuevos,aplicados,errores) VALUES($1,$2,$3,$4,$5)`,
        [cliente_id, proveedor_id, totalNuevos, totalNuevos + totalActualizados, totalOmitidos + totalFallidos]
      );
    }
    const resultado = { ok: true, importados: totalNuevos + totalActualizados, nuevos: totalNuevos,
      actualizados: totalActualizados, errores: totalOmitidos + totalFallidos,
      solicitados: totalSolicitados, omitidos: totalOmitidos, fallidos: totalFallidos,
      total: totalSolicitados, por_hoja: porHoja, detalle,
      filas_reintentables: filasFallidas, ausentes: ausentes.length, ausentes_detalle: ausentes,
      procesados, conflictos_perfiles: conflictosPerfiles, alcance_importacion: alcance,
      perfiles_por_fila: { proveedor: proveedor || '', excepciones_aplicadas: filasConPerfilAplicado } };
    await guardarEvidencia(client, {
      clienteId: cliente_id,
      operacionId: operacion_id,
      archivo: fileBuffer,
      nombre: req.file?.originalname || tempEntrada?.nombreArchivo || 'Importacion.xlsx',
      vistaPrevia: tempEntrada?.vistaPrevia || null,
    });
    await client.query(
      `UPDATE importaciones_v2_operaciones SET estado='completada', resultado=$3::jsonb,
       filas_evaluadas=$4, error=NULL, actualizado_en=now() WHERE id=$1 AND cliente_id=$2`,
      [operacion_id, cliente_id, JSON.stringify(resultado), totalSolicitados]
    );
    await client.query('COMMIT');
    operacionConfirmada = true;
    if (tempEntrada) {
      filasExitosas.forEach(id => tempEntrada.procesadas.add(id));
      if (soloFilas) soloFilas.forEach(id => tempEntrada.reintentables.delete(id));
      filasFallidas.forEach(id => tempEntrada.reintentables.add(id));
    }
    if (!res.destroyed) res.json({ ...resultado, operacion_id, estado: 'completada' });
  } catch (err) {
    if (!operacionConfirmada) await client.query('ROLLBACK').catch(() => {});
    if (operacionRegistrada && !operacionConfirmada) {
      await pool.query(
        `UPDATE importaciones_v2_operaciones SET estado='fallida', error=$3, actualizado_en=now()
         WHERE id=$1 AND cliente_id=$2 AND estado='en_curso'`,
        [req.body.operacion_id, req.body.cliente_id, 'La importacion fallo; no se confirmaron cambios de esta operacion']
      ).catch(() => {});
    }
    console.error('POST /importar-v2 error:', err.message);
    if (!res.destroyed) res.status(500).json({ mensaje: 'Error al importar', operacion_id: req.body.operacion_id });
  } finally {
    if (tempEntrada) tempEntrada.enProceso = false;
    client.release();
  }
});

// ═══════════════════════════════════════════════════════════════
// PUT /actualizar-precios-v2
// ═══════════════════════════════════════════════════════════════
router.put('/actualizar-precios-v2', verificarClienteIdBody, async (req, res) => {
  const registro = registroProducto('edicion_precios', 'Editar precios o ficha');
  try {
    const { cliente_id, productos } = req.body;
    if (!cliente_id || !Array.isArray(productos) || !productos.length)
      return res.status(400).json({ mensaje: 'Datos inválidos' });

    // Asegurar columnas nuevas por si no existían al iniciar
    const colsNuevas = [
      'dto_1','dto_2','dto_3','imp_1','imp_2',
      'utilidad_1','utilidad_2','utilidad_3',
      'precio_venta_2','precio_venta_3',
    ];
    for (const col of colsNuevas) {
      await pool.query(`ALTER TABLE productos_propios ADD COLUMN IF NOT EXISTS ${col} NUMERIC DEFAULT 0`).catch(() => {});
    }
    await pool.query(`ALTER TABLE productos_propios ADD COLUMN IF NOT EXISTS stock_minimo NUMERIC DEFAULT 0`).catch(() => {});

    const idsToUpdate = productos
      .filter(p => p && Number.isInteger(Number(p.id)) && Number(p.id) > 0)
      .map(p => Number(p.id));
    const prevMap = {};
    if (idsToUpdate.length) {
      const prevResH = await pool.query(
        `SELECT id, codigo, descripcion, precio_costo, utilidad_1, utilidad_2, utilidad_3, marca, rubro
         FROM productos_propios WHERE id=ANY($1) AND cliente_id=$2`,
        [idsToUpdate, cliente_id]
      );
      for (const row of prevResH.rows) prevMap[row.id] = row;
    }

    let actualizados = 0, omitidos = 0, fallidos = 0;
    const detalle = [];
    for (let indice = 0; indice < productos.length; indice++) {
      const p = productos[indice];
      if (!p || !Number.isInteger(Number(p.id)) || Number(p.id) <= 0) {
        omitidos++;
        detalle.push({ indice, id: p?.id ?? null, estado: 'omitido', motivo: 'ID de producto inválido' });
        continue;
      }
      try {
        // ── Recálculo server-side: si llega precio_costo + impuestos, el backend
        //    recalcula pcFinal/pv1/pv2/pv3 él mismo. No depende del frontend. ──
        let pcFinal_calc = p.precio_costo_final ?? null;
        let pv1_calc = p.precio_venta_1 ?? null;
        let pv2_calc = p.precio_venta_2 ?? null;
        let pv3_calc = p.precio_venta_3 ?? null;
        let pvFinal_calc = p.precio_venta_final ?? null;

        if (p.precio_costo != null && p.iva != null) {
          const pc  = Number(p.precio_costo) || 0;
          const d1  = Number(p.descuento_1)  || 0;
          const d2  = Number(p.descuento_2)  || 0;
          const d3  = Number(p.descuento_3)  || 0;
          const i1  = Number(p.impuesto_1)   || 0;
          const i2  = Number(p.impuesto_2)   || 0;
          const iva = Number(p.iva)           || 0;
          const u1  = Number(p.utilidad_1)    || 0;
          const u2  = Number(p.utilidad_2)    || 0;
          const u3  = Number(p.utilidad_3)    || 0;

          pcFinal_calc = pc * (1 - d1/100) * (1 - d2/100) * (1 - d3/100);
          pv1_calc = pcFinal_calc * (1 + i1/100) * (1 + i2/100) * (1 + iva/100) * (1 + u1/100);
          pv2_calc = pcFinal_calc * (1 + i1/100) * (1 + i2/100) * (1 + iva/100) * (1 + u2/100);
          pv3_calc = pcFinal_calc * (1 + i1/100) * (1 + i2/100) * (1 + iva/100) * (1 + u3/100);
          // pvFinal lo manda el frontend (sabe cuál PV está activo), pero si no llega, usar pv1
          if (pvFinal_calc == null) pvFinal_calc = pv1_calc;
          console.log(`[actualizar-precios-v2] id=${p.id} pc=${pc} pcF=${pcFinal_calc.toFixed(2)} pv1=${pv1_calc.toFixed(2)} pv2=${pv2_calc.toFixed(2)} pv3=${pv3_calc.toFixed(2)} pvF=${pvFinal_calc}`);
        }

        // Guardar historial de precios
        const prev = await pool.query(
          'SELECT precio_costo, precio_venta_final FROM productos_propios WHERE id=$1 AND cliente_id=$2',
          [p.id, cliente_id]
        );
        if (prev.rows[0]) {
          await pool.query(
            `INSERT INTO productos_propios_precios (producto_id,cliente_id,precio_costo_anterior,precio_venta_anterior)
             VALUES($1,$2,$3,$4)`,
            [p.id, cliente_id, prev.rows[0].precio_costo, prev.rows[0].precio_venta_final]
          ).catch(() => {});
        }
        // UPDATE principal — cada producto en su propio try/catch
        const r = await escribirProducto(pool, registro,
          `UPDATE productos_propios SET
             precio_costo=COALESCE($1,precio_costo),
             precio_costo_final=COALESCE($2,precio_costo_final),
             dto_1=COALESCE($3,dto_1), dto_2=COALESCE($4,dto_2), dto_3=COALESCE($5,dto_3),
             imp_1=COALESCE($6,imp_1), imp_2=COALESCE($7,imp_2),
             alicuota_iva=COALESCE($8,alicuota_iva),
             utilidad_1=COALESCE($9,utilidad_1), utilidad_2=COALESCE($10,utilidad_2), utilidad_3=COALESCE($11,utilidad_3),
             precio_venta_final=COALESCE($12,precio_venta_final),
             precio_venta_1=COALESCE($13,precio_venta_1), precio_venta_2=COALESCE($14,precio_venta_2), precio_venta_3=COALESCE($15,precio_venta_3),
             marca=COALESCE($16,marca), rubro=COALESCE($17,rubro),
             unidad_medida=COALESCE($18,unidad_medida), stock_minimo=COALESCE($19,stock_minimo),
             activo=COALESCE($20,activo), imagen_url=COALESCE($21,imagen_url),
             modificado_en=now()
           WHERE id=$22 AND cliente_id=$23`,
          [p.precio_costo??null, pcFinal_calc,
           p.descuento_1??null, p.descuento_2??null, p.descuento_3??null,
           p.impuesto_1??null, p.impuesto_2??null, p.iva??null,
           p.utilidad_1??null, p.utilidad_2??null, p.utilidad_3??null,
           pvFinal_calc, pv1_calc, pv2_calc, pv3_calc,
           p.marca??null, p.rubro??null, p.unidad_medida??null,
           p.stock_minimo??null, p.activo??null, p.imagen_url??null, p.id, cliente_id]
        );
        if (r.rowCount === 0) {
          omitidos++;
          detalle.push({ indice, id: p.id, estado: 'omitido', motivo: 'El producto no existe o no pertenece al cliente' });
          continue;
        }
        actualizados += r.rowCount;
        detalle.push({ indice, id: p.id, estado: 'actualizado' });
        const prevH = prevMap[p.id];
        if (prevH) {
          const cambios = {};
          if (String(prevH.precio_costo) !== String(p.precio_costo)) cambios.precio_costo = { anterior: prevH.precio_costo, nuevo: p.precio_costo };
          if (String(prevH.utilidad_1) !== String(p.utilidad_1)) cambios.utilidad_1 = { anterior: prevH.utilidad_1, nuevo: p.utilidad_1 };
          if (String(prevH.utilidad_2) !== String(p.utilidad_2)) cambios.utilidad_2 = { anterior: prevH.utilidad_2, nuevo: p.utilidad_2 };
          if (String(prevH.utilidad_3) !== String(p.utilidad_3)) cambios.utilidad_3 = { anterior: prevH.utilidad_3, nuevo: p.utilidad_3 };
          if (p.marca !== undefined && String(prevH.marca) !== String(p.marca)) cambios.marca = { anterior: prevH.marca, nuevo: p.marca };
          if (p.rubro !== undefined && String(prevH.rubro) !== String(p.rubro)) cambios.rubro = { anterior: prevH.rubro, nuevo: p.rubro };
          if (Object.keys(cambios).length) {
            registrarCambios({
              cliente_id, producto_id: p.id,
              codigo: prevH.codigo, descripcion: prevH.descripcion,
              cambios,
              tipo_operacion: 'edicion_precios', auditoria_id: registro.id,
              origen: 'Editar precios'
            });
          }
        }
      } catch (err) {
        fallidos++;
        detalle.push({ indice, id: p.id, estado: 'fallido', motivo: 'No se pudo actualizar este producto' });
        console.error(`PUT /actualizar-precios-v2 producto ${p.id}:`, err.message);
      }
    }
    res.json({
      ok: true,
      solicitados: productos.length,
      actualizados,
      omitidos,
      fallidos,
      detalle,
      productos_fallidos: detalle.filter(d => d.estado === 'fallido').map(d => ({ indice: d.indice, id: d.id })),
    });
  } catch (err) {
    console.error('PUT /actualizar-precios-v2 error:', err.message);
    res.status(500).json({ mensaje: 'Error al actualizar' });
  }
});

// ═══════════════════════════════════════════════════════════════
// PUT /actualizar-masivo
// ═══════════════════════════════════════════════════════════════
router.put('/actualizar-masivo', verificarClienteIdBody, async (req, res) => {
  let op;
  try {
    const { cliente_id, ids: entrada, campo, valor } = req.body;
    const PERMITIDOS = ['marca','rubro','dto_1','dto_2','dto_3','utilidad_1','utilidad_2','utilidad_3','precio_costo','alicuota_iva','activo','unidad_medida','stock_minimo'];
    if (!PERMITIDOS.includes(campo)) return res.status(400).json({ mensaje: 'Campo no permitido' });
    if (req.body.grupo) op = await alcanceProductos.abrir(pool, req.body, filtrosProductos);
    const ids = op ? op.ids : entrada;
    const conexion = op ? op.db : pool;
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ mensaje: 'IDs requeridos' });
    const prevRes = await conexion.query(
      `SELECT id, codigo, descripcion, ${campo} as valor_actual FROM productos_propios WHERE id=ANY($1) AND cliente_id=$2`,
      [ids, cliente_id]
    );
    const CAMPOS_PRECIO = ['dto_1','dto_2','dto_3','utilidad_1','utilidad_2','utilidad_3','precio_costo','alicuota_iva'];
    const afectaPrecio = CAMPOS_PRECIO.includes(campo);
    const registro = registroProducto('edicion_masiva', 'Acción masiva: ' + campo);

    if (op) await fijarRegistro(op.db, registro);
    const escribir = (sql, valores) => op ? op.db.query(sql, valores) : escribirProducto(pool, registro, sql, valores);
    if (afectaPrecio) {
      // Recalcular precios de venta para cada producto afectado
      const prodsRes = await conexion.query(
        `SELECT id, precio_costo, dto_1, dto_2, dto_3, imp_1, imp_2, alicuota_iva, utilidad_1, utilidad_2, utilidad_3
         FROM productos_propios WHERE id=ANY($1) AND cliente_id=$2`,
        [ids, cliente_id]
      );
      let actualizados = 0;
      for (const p of prodsRes.rows) {
        // Aplicar el nuevo valor al campo correspondiente
        const vals = { ...p, [campo]: valor };
        const pc  = parseFloat(vals.precio_costo) || 0;
        const d1  = parseFloat(vals.dto_1) || 0, d2 = parseFloat(vals.dto_2) || 0, d3 = parseFloat(vals.dto_3) || 0;
        const i1  = parseFloat(vals.imp_1) || 0, i2 = parseFloat(vals.imp_2) || 0;
        const iva = parseFloat(vals.alicuota_iva) || 0;
        const u1  = parseFloat(vals.utilidad_1) || 0, u2 = parseFloat(vals.utilidad_2) || 0, u3 = parseFloat(vals.utilidad_3) || 0;
        const pcF = pc * (1-d1/100) * (1-d2/100) * (1-d3/100);
        const pv1 = pcF * (1+i1/100) * (1+i2/100) * (1+iva/100) * (u1>0 ? (1+u1/100) : 1);
        const pv2 = pcF * (1+i1/100) * (1+i2/100) * (1+iva/100) * (u2>0 ? (1+u2/100) : 1);
        const pv3 = pcF * (1+i1/100) * (1+i2/100) * (1+iva/100) * (u3>0 ? (1+u3/100) : 1);
        const cambio = await escribir(
          `UPDATE productos_propios SET ${campo}=$1, precio_costo_final=$2,
             precio_venta_1=$3, precio_venta_2=$4, precio_venta_3=$5, precio_venta_final=$3,
             modificado_en=now()
           WHERE id=$6 AND cliente_id=$7`,
          [valor, pcF, pv1, pv2, pv3, p.id, cliente_id]
        );
        actualizados += cambio.rowCount;
      }
      const resumen = op ? await alcanceProductos.cerrar(op, actualizados) : {actualizados};
      for (const prev of prevRes.rows) {
        registrarCambios({
          cliente_id, producto_id: prev.id,
          codigo: prev.codigo, descripcion: prev.descripcion,
          cambios: { [campo]: { anterior: prev.valor_actual, nuevo: valor } },
          tipo_operacion: 'edicion_masiva', auditoria_id: registro.id,
          origen: `Acción masiva: ${campo}`
        });
      }
      res.json({ ok: true, ...resumen });
    } else {
      const r = await escribir(
        `UPDATE productos_propios SET ${campo}=$1, modificado_en=now() WHERE id=ANY($2) AND cliente_id=$3`,
        [valor, ids, cliente_id]
      );
      const resumen = op ? await alcanceProductos.cerrar(op, r.rowCount) : {actualizados:r.rowCount};
      for (const prev of prevRes.rows) {
        registrarCambios({
          cliente_id, producto_id: prev.id,
          codigo: prev.codigo, descripcion: prev.descripcion,
          cambios: { [campo]: { anterior: prev.valor_actual, nuevo: valor } },
          tipo_operacion: 'edicion_masiva', auditoria_id: registro.id,
          origen: `Acción masiva: ${campo}`
        });
      }
      res.json({ ok: true, ...resumen });
    }
  } catch (err) {
    await alcanceProductos.cancelar(op);
    if (alcanceProductos.error(res, err, op)) return;
    console.error('PUT /actualizar-masivo error:', err.message);
    res.status(500).json({ mensaje: 'Error', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// PUT /ajuste-porcentaje
// ═══════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════
// PUT /ajuste-porcentaje
// confirmar=false → solo calcular (sin guardar)
// confirmar=true  → calcular y guardar
// ═══════════════════════════════════════════════════════════════
router.put('/ajuste-porcentaje', verificarClienteIdBody, async (req, res) => {
  let op;
  try {
    const { cliente_id, ids: entrada, tipo, porcentaje, utilidad_anterior, utilidad_nueva, confirmar } = req.body;

    const TIPOS = ['aumento_costo', 'descuento_costo', 'cambio_utilidad'];
    if (!TIPOS.includes(tipo)) return res.status(400).json({ mensaje: 'Tipo inválido' });
    if (req.body.grupo) op = await alcanceProductos.abrir(pool, req.body, filtrosProductos);
    const ids = op ? op.ids : entrada;
    const conexion = op ? op.db : pool;
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ mensaje: 'IDs requeridos' });
    if (!cliente_id) return res.status(400).json({ mensaje: 'cliente_id requerido' });

    const productosRes = await conexion.query(
      `SELECT id, codigo, descripcion,
              precio_costo, dto_1, dto_2, dto_3,
              imp_1, imp_2, alicuota_iva,
              utilidad_1, utilidad_2, utilidad_3
       FROM productos_propios
       WHERE id=ANY($1) AND cliente_id=$2`,
      [ids, cliente_id]
    );

    const productos = productosRes.rows;
    if (op && productos.length !== ids.length) throw new Error('Grupo incompleto');
    if (!productos.length) return res.status(404).json({ mensaje: 'No se encontraron productos' });

    const calcPcFinal = (pc, d1, d2, d3) =>
      pc * (1 - (d1||0)/100) * (1 - (d2||0)/100) * (1 - (d3||0)/100);
    const calcPv = (pcFinal, i1, i2, iva, ut) =>
      pcFinal * (1 + (i1||0)/100) * (1 + (i2||0)/100) * (1 + (iva||0)/100) * (1 + (ut||0)/100);

    const resultados = [];

    for (const p of productos) {
      const pcAnterior = parseFloat(p.precio_costo) || 0;
      const pcFinalAnterior = calcPcFinal(pcAnterior, p.dto_1, p.dto_2, p.dto_3);
      const pv1Anterior = calcPv(pcFinalAnterior, p.imp_1, p.imp_2, p.alicuota_iva, p.utilidad_1);
      const pv2Anterior = calcPv(pcFinalAnterior, p.imp_1, p.imp_2, p.alicuota_iva, p.utilidad_2);
      const pv3Anterior = calcPv(pcFinalAnterior, p.imp_1, p.imp_2, p.alicuota_iva, p.utilidad_3);

      let pcNuevo = pcAnterior;
      let u1 = parseFloat(p.utilidad_1) || 0;
      let u2 = parseFloat(p.utilidad_2) || 0;
      let u3 = parseFloat(p.utilidad_3) || 0;

      if (tipo === 'aumento_costo') {
        pcNuevo = pcAnterior * (1 + (parseFloat(porcentaje) || 0) / 100);
      } else if (tipo === 'descuento_costo') {
        pcNuevo = pcAnterior * (1 - (parseFloat(porcentaje) || 0) / 100);
      } else if (tipo === 'cambio_utilidad') {
        const uAnt = parseFloat(utilidad_anterior) || 0;
        const uNueva = parseFloat(utilidad_nueva) || 0;
        if (Math.abs(u1 - uAnt) < 0.001) u1 = uNueva;
        if (Math.abs(u2 - uAnt) < 0.001) u2 = uNueva;
        if (Math.abs(u3 - uAnt) < 0.001) u3 = uNueva;
      }

      const pcFinalNuevo = calcPcFinal(pcNuevo, p.dto_1, p.dto_2, p.dto_3);
      const pv1Nuevo = calcPv(pcFinalNuevo, p.imp_1, p.imp_2, p.alicuota_iva, u1);
      const pv2Nuevo = calcPv(pcFinalNuevo, p.imp_1, p.imp_2, p.alicuota_iva, u2);
      const pv3Nuevo = calcPv(pcFinalNuevo, p.imp_1, p.imp_2, p.alicuota_iva, u3);

      resultados.push({
        id: p.id,
        codigo: p.codigo,
        descripcion: p.descripcion,
        precio_costo_anterior: +pcAnterior.toFixed(2),
        precio_costo_nuevo:    +pcNuevo.toFixed(2),
        pv1_anterior: +pv1Anterior.toFixed(2),
        pv1_nuevo:    +pv1Nuevo.toFixed(2),
        pv2_anterior: +pv2Anterior.toFixed(2),
        pv2_nuevo:    +pv2Nuevo.toFixed(2),
        pv3_anterior: +pv3Anterior.toFixed(2),
        pv3_nuevo:    +pv3Nuevo.toFixed(2),
        _pcFinalNuevo: +pcFinalNuevo.toFixed(4),
        _u1: u1, _u2: u2, _u3: u3,
        _pv1: +pv1Nuevo.toFixed(4),
        _pv2: +pv2Nuevo.toFixed(4),
        _pv3: +pv3Nuevo.toFixed(4),
        _pcNuevo: +pcNuevo.toFixed(4),
      });
    }

    // Si confirmar=true, guardar en DB
    let resumen;
    if (confirmar) {
      const registro = registroProducto('ajuste_porcentaje', `${tipo === 'aumento_costo' ? 'Aumento' : tipo === 'descuento_costo' ? 'Descuento' : 'Cambio utilidad'} ${porcentaje || ''}%`);
      const client = op ? op.db : await pool.connect();
      try {
        if (!op) await client.query('BEGIN');
        let escritos = 0;
        await fijarRegistro(client, registro);
        for (const r of resultados) {
          const cambio = await client.query(
            `UPDATE productos_propios
             SET precio_costo=$1, precio_costo_final=$2,
                 utilidad_1=$3, utilidad_2=$4, utilidad_3=$5,
                 precio_venta_1=$6, precio_venta_2=$7, precio_venta_3=$8,
                 precio_venta_final=$9,
                 modificado_en=now()
             WHERE id=$10 AND cliente_id=$11`,
            [r._pcNuevo, r._pcFinalNuevo,
             r._u1, r._u2, r._u3,
             r._pv1, r._pv2, r._pv3,
             r._pv1,
             r.id, cliente_id]
          );
          escritos += cambio.rowCount;
        }
        if (op) resumen = await alcanceProductos.cerrar(op, escritos);
        else await client.query('COMMIT');
        for (const r of resultados) {
          const cambios = {};
          if (tipo === 'aumento_costo' || tipo === 'descuento_costo') {
            cambios.precio_costo = { anterior: r.precio_costo_anterior, nuevo: r.precio_costo_nuevo };
          }
          if (tipo === 'cambio_utilidad') {
            cambios.utilidad = { anterior: utilidad_anterior, nuevo: utilidad_nueva };
          }
          cambios.precio_venta_1 = { anterior: r.pv1_anterior, nuevo: r.pv1_nuevo };
          registrarCambios({
            cliente_id, producto_id: r.id,
            codigo: r.codigo, descripcion: r.descripcion,
            cambios,
            tipo_operacion: 'ajuste_porcentaje', auditoria_id: registro.id,
            origen: `${tipo === 'aumento_costo' ? 'Aumento' : tipo === 'descuento_costo' ? 'Descuento' : 'Cambio utilidad'} ${porcentaje || ''}%`
          });
        }
      } catch (err) {
        if (!op) await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        if (!op) client.release();
      }
    }

    if (op && !confirmar) await alcanceProductos.cancelar(op);
    // Limpiar campos internos antes de responder
    const publicos = resultados.map(({ _pcFinalNuevo, _u1, _u2, _u3, _pv1, _pv2, _pv3, _pcNuevo, ...pub }) => pub);
    res.json({ ok: true, actualizados: publicos.length, productos: publicos, ...resumen });
  } catch (err) {
    await alcanceProductos.cancelar(op);
    if (alcanceProductos.error(res, err, op)) return;
    console.error('PUT /ajuste-porcentaje error:', err.message);
    res.status(500).json({ mensaje: 'Error al aplicar ajuste', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// POST /buscar-imagen-producto — búsqueda IA de imagen por producto
// ═══════════════════════════════════════════════════════════════
router.post('/buscar-imagen-producto', verificarClienteIdBody, async (req, res) => {
  try {
    const { descripcion, codigo, marca, cliente_id, productos: lote } = req.body;

    // Modo lote: array de hasta 50 productos
    if (Array.isArray(lote)) {
      if (lote.length > 50)
        return res.status(400).json({ mensaje: 'Máximo 50 productos por request' });

      const Anthropic = require('@anthropic-ai/sdk');
      const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

      const resultados = [];
      for (const prod of lote) {
        try {
          const query = [prod.descripcion, prod.marca ? 'marca ' + prod.marca : '', prod.codigo ? 'código ' + prod.codigo : ''].filter(Boolean).join(' ');
          const response = await claude.messages.create({
            model: 'claude-sonnet-4-6',
            max_tokens: 200,
            tools: [{ type: 'web_search_20250305', name: 'web_search' }],
            messages: [{
              role: 'user',
              content: `Buscá una imagen del producto: "${prod.descripcion}" ${prod.marca ? 'marca ' + prod.marca : ''} ${prod.codigo ? 'código ' + prod.codigo : ''}. Devolvé SOLO la URL directa de una imagen del producto (jpg, png o webp). Si no encontrás nada devolvé null.`,
            }],
          });
          const url = extraerUrlImagen(response);
          resultados.push({ id: prod.id, url });
        } catch (err) {
          console.error('buscar-imagen-producto lote item error:', err.message);
          resultados.push({ id: prod.id, url: null });
        }
      }
      return res.json({ ok: true, resultados });
    }

    // Modo individual
    if (!descripcion)
      return res.status(400).json({ mensaje: 'descripcion es requerida' });

    const Anthropic = require('@anthropic-ai/sdk');
    const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    const response = await claude.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 200,
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
      messages: [{
        role: 'user',
        content: `Buscá una imagen del producto: "${descripcion}" ${marca ? 'marca ' + marca : ''} ${codigo ? 'código ' + codigo : ''}. Devolvé SOLO la URL directa de una imagen del producto (jpg, png o webp). Si no encontrás nada devolvé null.`,
      }],
    });

    const url = extraerUrlImagen(response);
    res.json({ ok: true, url });
  } catch (err) {
    console.error('POST /buscar-imagen-producto error:', err.message);
    res.status(500).json({ mensaje: 'Error al buscar imagen', detalle: err.message });
  }
});

function extraerUrlImagen(response) {
  for (const block of response.content || []) {
    if (block.type === 'text') {
      const text = block.text || '';
      const match = text.match(/https?:\/\/\S+\.(?:jpg|jpeg|png|webp)(?:\?\S*)?/i);
      if (match) return match[0];
      if (text.trim().toLowerCase() === 'null') return null;
    }
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════
// DELETE /proveedor/:cliente_id/:proveedor_id — soft delete
// ═══════════════════════════════════════════════════════════════
router.delete('/proveedor/:cliente_id/:proveedor_id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, proveedor_id } = req.params;
    await pool.query(
      'UPDATE proveedores SET activo=false WHERE id=$1 AND cliente_id=$2',
      [proveedor_id, cliente_id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /proveedor error:', err.message);
    res.status(500).json({ mensaje: 'Error al eliminar proveedor', detalle: err.message });
  }
});

// PATCH /productos/:id/catalogo — toggle visible_catalogo
router.patch('/productos/:id/catalogo', verificarClienteIdBody, async (req, res) => {
  try {
    const { id } = req.params;
    const { visible_catalogo, cliente_id } = req.body;
    if (!cliente_id) return res.status(400).json({ mensaje: 'cliente_id requerido' });
    await escribirProducto(pool, registroProducto('catalogo', 'Visibilidad de producto'),
      'UPDATE productos_propios SET visible_catalogo = $1, modificado_en = now() WHERE id = $2 AND cliente_id = $3',
      [!!visible_catalogo, id, cliente_id]
    );
    res.json({ ok: true, visible_catalogo: !!visible_catalogo });
  } catch (err) {
    console.error('PATCH /productos/:id/catalogo error:', err.message);
    res.status(500).json({ mensaje: 'Error al actualizar visibilidad', detalle: err.message });
  }
});

// POST /productos/ocultar-sin-foto — oculta del catálogo todos los productos sin imagen
router.post('/productos/ocultar-sin-foto', verificarClienteIdBody, async (req, res) => {
  try {
    const { cliente_id } = req.body;
    if (!cliente_id) return res.status(400).json({ mensaje: 'cliente_id requerido' });
    const r = await escribirProducto(pool, registroProducto('catalogo', 'Ocultar productos sin foto'),
      `UPDATE productos_propios SET visible_catalogo = false, modificado_en = now()
       WHERE cliente_id = $1 AND (imagen_url IS NULL OR imagen_url = '') RETURNING id`,
      [cliente_id]
    );
    res.json({ ok: true, ocultados: r.rowCount });
  } catch (err) {
    console.error('POST /ocultar-sin-foto error:', err.message);
    res.status(500).json({ mensaje: 'Error al ocultar productos', detalle: err.message });
  }
});

// GET /productos/:cliente_id/count-sin-foto — cuenta productos sin imagen visibles en catálogo
router.get('/productos/:cliente_id/count-sin-foto', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id } = req.params;
    const r = await pool.query(
      `SELECT COUNT(*)::int AS total FROM productos_propios
       WHERE cliente_id = $1 AND visible_catalogo = true AND (imagen_url IS NULL OR imagen_url = '')`,
      [cliente_id]
    );
    res.json({ total: r.rows[0].total });
  } catch (err) {
    res.status(500).json({ mensaje: 'Error', detalle: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// EQUIVALENCIAS DE PRODUCTOS
// ═══════════════════════════════════════════════════════════════

// GET /equivalencias/:cliente_id/:producto_id — listar equivalencias de un producto
router.get('/equivalencias/:cliente_id/:producto_id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, producto_id } = req.params;
    const prodId = parseInt(producto_id, 10);
    if (!Number.isInteger(prodId) || prodId <= 0) {
      return res.status(400).json({ mensaje: 'producto_id debe ser un entero positivo' });
    }

    const result = await pool.query(
      `SELECT e.id AS equivalencia_id,
              CASE WHEN e.producto_a_id = $2 THEN e.producto_b_id ELSE e.producto_a_id END AS producto_id,
              pp.codigo, pp.descripcion, pp.precio_costo, pp.precio_costo_final,
              pp.precio_venta_1, pp.precio_venta_2, pp.precio_venta_3, pp.precio_venta_final,
              pp.unidad_medida, pp.marca, pp.rubro,
              pp.stock_actual, pp.alicuota_iva, pp.modificado_en,
              prov.nombre AS proveedor_nombre
       FROM productos_equivalencias e
       JOIN productos_propios pp ON pp.id = CASE WHEN e.producto_a_id = $2 THEN e.producto_b_id ELSE e.producto_a_id END
                                AND pp.cliente_id = $1
       LEFT JOIN proveedores prov ON prov.id = pp.proveedor_id AND prov.cliente_id = $1
       WHERE e.cliente_id = $1
         AND (e.producto_a_id = $2 OR e.producto_b_id = $2)
       ORDER BY pp.descripcion`,
      [cliente_id, prodId]
    );

    res.json({ equivalencias: result.rows });
  } catch (err) {
    console.error('GET /equivalencias error:', err.message);
    res.status(500).json({ mensaje: 'Error al listar equivalencias' });
  }
});

// GET /equivalencias/:cliente_id/:producto_id/candidatos?buscar=texto — buscar candidatos
router.get('/equivalencias/:cliente_id/:producto_id/candidatos', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, producto_id } = req.params;
    const { buscar = '', proveedor_id = '' } = req.query;
    const prodId = parseInt(producto_id, 10);
    if (!Number.isInteger(prodId) || prodId <= 0) {
      return res.status(400).json({ mensaje: 'producto_id debe ser un entero positivo' });
    }
    const proveedorId = parseInt(String(proveedor_id), 10);
    if (!buscar.trim() && !Number.isInteger(proveedorId)) {
      return res.json({ candidatos: [] });
    }

    const filtros = [];
    const valores = [cliente_id, prodId];
    if (buscar.trim()) {
      valores.push(`%${buscar.trim()}%`);
      filtros.push(`(pp.descripcion ILIKE $${valores.length} OR pp.codigo ILIKE $${valores.length} OR pp.marca ILIKE $${valores.length})`);
    }
    if (Number.isInteger(proveedorId) && proveedorId > 0) {
      valores.push(proveedorId);
      filtros.push(`pp.proveedor_id = $${valores.length}`);
    }

    const result = await pool.query(
      `SELECT pp.id, pp.codigo, pp.descripcion, pp.precio_costo, pp.precio_costo_final,
              pp.precio_venta_final, pp.precio_venta_1, pp.precio_venta_2, pp.precio_venta_3,
              pp.unidad_medida, pp.marca, pp.stock_actual, pp.alicuota_iva, pp.modificado_en,
              prov.nombre AS proveedor_nombre
       FROM productos_propios pp
       LEFT JOIN proveedores prov ON prov.id = pp.proveedor_id AND prov.cliente_id = $1
       WHERE pp.cliente_id = $1
         AND pp.activo = true
         AND pp.id <> $2
         AND ${filtros.join(' AND ')}
         AND pp.id NOT IN (
           SELECT CASE WHEN e.producto_a_id = $2 THEN e.producto_b_id ELSE e.producto_a_id END
           FROM productos_equivalencias e
           WHERE e.cliente_id = $1 AND (e.producto_a_id = $2 OR e.producto_b_id = $2)
         )
       ORDER BY pp.descripcion
       LIMIT 20`,
      valores
    );

    res.json({ candidatos: result.rows });
  } catch (err) {
    console.error('GET /equivalencias/candidatos error:', err.message);
    res.status(500).json({ mensaje: 'Error al buscar candidatos' });
  }
});

// POST /equivalencias/:cliente_id — crear equivalencia
router.post('/equivalencias/:cliente_id', verificarClienteId, async (req, res) => {
  let client;
  try {
    const { cliente_id } = req.params;
    const { producto_a_id, producto_b_id } = req.body;

    const idA = parseInt(producto_a_id, 10);
    const idB = parseInt(producto_b_id, 10);
    if (!Number.isInteger(idA) || idA <= 0 || !Number.isInteger(idB) || idB <= 0) {
      return res.status(400).json({ mensaje: 'Los IDs de producto deben ser enteros positivos' });
    }
    if (idA === idB) {
      return res.status(400).json({ mensaje: 'Un producto no puede ser equivalente a sí mismo' });
    }

    const menor = Math.min(idA, idB);
    const mayor = Math.max(idA, idB);

    client = await pool.connect();
    await client.query('BEGIN');

    const pertenencia = await client.query(
      `SELECT id FROM productos_propios WHERE id IN ($1, $2) AND cliente_id = $3`,
      [menor, mayor, cliente_id]
    );
    if (pertenencia.rows.length !== 2) {
      await client.query('ROLLBACK');
      return res.status(400).json({ mensaje: 'Uno o ambos productos no existen o no pertenecen a este cliente' });
    }

    const duplicado = await client.query(
      `SELECT id FROM productos_equivalencias
       WHERE cliente_id = $1 AND producto_a_id = $2 AND producto_b_id = $3`,
      [cliente_id, menor, mayor]
    );
    if (duplicado.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ mensaje: 'Esta equivalencia ya existe' });
    }

    const result = await client.query(
      `INSERT INTO productos_equivalencias (cliente_id, producto_a_id, producto_b_id)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [cliente_id, menor, mayor]
    );

    await client.query('COMMIT');
    res.json({ ok: true, equivalencia_id: result.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    console.error('POST /equivalencias error:', err.message);
    res.status(500).json({ mensaje: 'Error al crear equivalencia' });
  } finally {
    if (client) client.release();
  }
});

// DELETE /equivalencias/:cliente_id/:equivalencia_id — eliminar equivalencia
router.delete('/equivalencias/:cliente_id/:equivalencia_id', verificarClienteId, async (req, res) => {
  try {
    const { cliente_id, equivalencia_id } = req.params;
    const eqId = parseInt(equivalencia_id, 10);
    if (!Number.isInteger(eqId) || eqId <= 0) {
      return res.status(400).json({ mensaje: 'equivalencia_id debe ser un entero positivo' });
    }

    const result = await pool.query(
      `DELETE FROM productos_equivalencias WHERE id = $1 AND cliente_id = $2 RETURNING id`,
      [eqId, cliente_id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ mensaje: 'Equivalencia no encontrada' });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /equivalencias error:', err.message);
    res.status(500).json({ mensaje: 'Error al eliminar equivalencia' });
  }
});

module.exports = router;
