const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const maestra = require('../services/claveMaestraMoreschi');
const conexionCompartida = require('../services/conexionMayorista');
const { registrarInicio, sinInterrumpir } = require('../services/actividadAccesos');
const { guardarDescuentoItems } = require('../services/descuentoClienteIvan');

async function getConexionPorCodigo(codigo) {
  return conexionCompartida.getConexionPorCodigo(codigo);
}

// Comprobacion de firma/vencimiento para los avisos del portal. No renueva tokens.
router.get('/estado-sesion', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''))?.[1];
  if (!token) return res.status(401).json({ mensaje: 'Iniciá sesión para continuar.' });
  try {
    const datos = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (!Number.isFinite(datos.exp)) return res.status(401).json({ mensaje: 'Iniciá sesión para continuar.' });
    const rol = req.query.rol;
    const id = Number(req.query.mayorista_id);
    if (!Number.isSafeInteger(id) || id <= 0 || !['cliente', 'mayorista'].includes(rol)) {
      return res.status(400).json({ mensaje: 'Solicitud inválida.' });
    }
    const clienteValido = rol === 'cliente' && datos.tipo === 'cliente'
      && Number(datos.mayorista_id) === id
      && /^\d+$/.test(String(req.query.cuit || '').replace(/\D/g, ''))
      && String(datos.cuit).replace(/\D/g, '') === String(req.query.cuit || '').replace(/\D/g, '');
    const mayoristaValido = rol === 'mayorista' && datos.tipo === undefined
      && typeof datos.email === 'string' && Number(datos.id) === id;
    if (!clienteValido && !mayoristaValido) return res.status(403).json({ mensaje: 'La sesión corresponde a otra cuenta.' });
    return res.json({ vigente: true });
  } catch { return res.status(401).json({ mensaje: 'Tu sesión venció. Iniciá sesión para continuar.' }); }
});

router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const resultado = await pool.query(
      'SELECT * FROM mayoristas WHERE email = $1 AND activo = true',
      [email]
    );
    if (resultado.rows.length === 0) {
      return res.status(401).json({ mensaje: 'Email o contraseña incorrectos' });
    }
    const mayorista = resultado.rows[0];
    const passwordValida = await bcrypt.compare(password, mayorista.password);
    if (!passwordValida) {
      return res.status(401).json({ mensaje: 'Email o contraseña incorrectos' });
    }
    const token = jwt.sign(
      { id: mayorista.id, email: mayorista.email },
      process.env.JWT_SECRET,
      { expiresIn: '8h' }
    );
    sinInterrumpir(registrarInicio({
      token, sistema: 'ivan', tipoActor: 'mayorista', actorId: mayorista.id,
      empresaId: mayorista.id, nombre: mayorista.nombre, identificador: mayorista.email, req,
    }), 'inicio mayorista Iván');
    res.json({
      token,
      mayorista: {
        id: mayorista.id,
        nombre: mayorista.nombre,
        email: mayorista.email,
        mostrar_precios: mayorista.mostrar_precios,
        mostrar_stock: mayorista.mostrar_stock,
        mostrar_marca: mayorista.mostrar_marca,
        mostrar_rubro: mayorista.mostrar_rubro,
        mostrar_tipo: mayorista.mostrar_tipo,
        pedir_clave: mayorista.pedir_clave,
        descuento_default: mayorista.descuento_default,
        tamanio_hoja: mayorista.tamanio_hoja,
        items_por_hoja: mayorista.items_por_hoja,
        numero_pedido_inicio: mayorista.numero_pedido_inicio,
        razon_social: mayorista.razon_social || '',
        habilitar_demanda: mayorista.habilitar_demanda || false,
        habilitar_ofertas: mayorista.habilitar_ofertas || false,
        habilitar_productos_solicitados: mayorista.habilitar_productos_solicitados || false // === NUEVO ===
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ mensaje: 'Error del servidor' });
  }
});

async function verificarTitularMoreschi(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
  let sesion;
  try { sesion = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] }); }
  catch { return res.sendStatus(401); }
  if (sesion.tipo !== undefined || Number(sesion.id) !== 23 || !sesion.exp || typeof sesion.email !== 'string') return res.sendStatus(403);
  try {
    const cuenta = await pool.query('SELECT 1 FROM mayoristas WHERE id=23 AND activo AND email=$1', [sesion.email]);
    if (!cuenta.rowCount) return res.sendStatus(403);
    return next();
  } catch { return res.sendStatus(503); }
}
router.get('/moreschi/clave-maestra', verificarTitularMoreschi, maestra.mostrar);
router.put('/moreschi/clave-maestra', verificarTitularMoreschi, maestra.guardar);
router.get('/moreschi/busqueda-rapida', verificarTitularMoreschi, async (req,res) => {
  try {
    const r = await pool.query('SELECT busqueda_rapida FROM public.ivan_moreschi_clave_maestra WHERE mayorista_id=23');
    res.json({habilitada: r.rows[0]?.busqueda_rapida === true});
  } catch { res.status(503).json({mensaje:'No se pudo consultar la configuración.'}); }
});
router.put('/moreschi/busqueda-rapida', verificarTitularMoreschi, async (req,res) => {
  if (typeof req.body?.habilitada !== 'boolean') return res.sendStatus(400);
  try {
    const r = await pool.query('UPDATE public.ivan_moreschi_clave_maestra SET busqueda_rapida=$1 WHERE mayorista_id=23',[req.body.habilitada]);
    if (!r.rowCount) return res.status(409).json({mensaje:'Primero guardá la clave maestra.'});
    res.sendStatus(204);
  } catch { res.status(503).json({mensaje:'No se pudo guardar la configuración.'}); }
});

router.post('/login-cliente', async (req, res) => {
  const { cuit, codigo, clave } = req.body;
  try {
    const conexion = await getConexionPorCodigo(codigo);
    if (!conexion) {
      return res.status(404).json({ mensaje: 'No pudimos acceder al proveedor. Verificá el enlace o consultá con tu proveedor.' });
    }

    const resultado = await conexion.pool.query(
      'SELECT * FROM "viewClientes" WHERE doc_cliente = $1 AND es_activo = true',
      [cuit]
    );
    if (resultado.rows.length === 0) {
      return res.status(401).json({ mensaje: 'Verificá el CUIT ingresado o consultá con tu proveedor.' });
    }
    const cliente = resultado.rows[0];
    guardarDescuentoItems(conexion.mayorista_id, cliente.doc_cliente, cliente.porcentaje_descuento_items);

    const cfg = await pool.query(
      'SELECT id, activo, pedir_clave, mostrar_precios, mostrar_stock FROM mayoristas WHERE codigo = $1',
      [codigo]
    );
    const pedirClave = cfg.rows[0]?.pedir_clave === true;

    const esMoreschi = Number(conexion.mayorista_id) === 23 && Number(cfg.rows[0]?.id) === 23 && cfg.rows[0]?.activo === true;
    const solicitaMaestra = req.body.usar_maestra === true;
    if (solicitaMaestra && !(esMoreschi && await maestra.coincide(clave))) {
      return res.status(401).json({ mensaje: 'Clave incorrecta' });
    }

    if (pedirClave && !solicitaMaestra) {
      const claveRow = await pool.query(
        'SELECT clave FROM claves_clientes WHERE mayorista_codigo = $1 AND cuit = $2',
        [codigo, cuit]
      );
      const tieneClave = claveRow.rows.length > 0;

      if (!tieneClave) {
        if (!clave) {
          return res.json({ requiere_clave: true, primera_vez: true, ...(esMoreschi && { admite_maestra: true }) });
        }
        if (!(esMoreschi && await maestra.coincide(clave))) {
          const hash = await bcrypt.hash(clave, 10);
          await pool.query(
            'INSERT INTO claves_clientes (mayorista_codigo, cuit, clave) VALUES ($1, $2, $3)',
            [codigo, cuit, hash]
          );
        }
      } else {
        if (!clave) {
          return res.json({ requiere_clave: true, primera_vez: false });
        }
        const ok = await bcrypt.compare(clave, claveRow.rows[0].clave);
        if (!ok && !(esMoreschi && await maestra.coincide(clave))) {
          return res.status(401).json({ mensaje: 'Clave incorrecta' });
        }
      }
    }

    // Descuentos propios del cliente (si el Admin se los asignó en claves_clientes).
    // Defensivo: si las columnas descuento_1/2/3 todavía no existen en Supabase,
    // el login sigue funcionando sin descuentos propios.
    let descuentosCliente = null;
    try {
      const descRow = await pool.query(
        'SELECT descuento_1, descuento_2, descuento_3 FROM claves_clientes WHERE mayorista_codigo = $1 AND cuit = $2',
        [codigo, cuit]
      );
      if (descRow.rows[0]) {
        const { descuento_1, descuento_2, descuento_3 } = descRow.rows[0];
        if (descuento_1 != null || descuento_2 != null || descuento_3 != null) {
          descuentosCliente = { descuento_1, descuento_2, descuento_3 };
        }
      }
    } catch (e) {
      console.error('Descuentos por cliente no disponibles (¿falta migración?):', e.message);
    }

    const token = jwt.sign(
      { id: cliente.id_cliente, cuit: cliente.doc_cliente, tipo: 'cliente', mayorista_id: conexion.mayorista_id },
      process.env.JWT_SECRET,
      { expiresIn: '8h' }
    );

    sinInterrumpir(registrarInicio({
      token, sistema: 'ivan', tipoActor: 'cliente_ivan', actorId: cliente.id_cliente,
      empresaId: conexion.mayorista_id,
      nombre: cliente.raz_soc_cliente || cliente.nom_fan_cliente,
      identificador: cliente.doc_cliente,
      req,
    }), 'inicio cliente Iván');

    // Precarga opcional después de validar la identidad y la clave. Comparte
    // la lectura con el primer catálogo; un fallo no impide iniciar sesión ni
    // habilita precios de respaldo. El catálogo conserva sus propias alertas.
    if (Number(conexion.mayorista_id) === 23) {
      require('../services/ivanCircuitoCliente').contexto(23, conexion.pool, cliente.doc_cliente, null, { refrescar: true })
        .catch(() => { /* El siguiente intento del catálogo vuelve a consultar. */ });
    }

    res.json({
      token,
      cliente: {
        id: cliente.id_cliente,
        nombre: cliente.raz_soc_cliente || cliente.nom_fan_cliente,
        cuit: cliente.doc_cliente,
        mayorista_id: conexion.mayorista_id,
        codigo_mayorista: String(codigo).trim(),
        ver_stock: cfg.rows[0]?.mostrar_stock ?? true,
        ver_precios: cfg.rows[0]?.mostrar_precios ?? true,
        ...(descuentosCliente || {})
      }
    });
  } catch (error) {
    console.error('Error login cliente:', error.message);
    res.status(500).json({ mensaje: 'Error del servidor' });
  }
});

router.post('/cambiar-password', async (req, res) => {
  const { id, clave_actual, clave_nueva } = req.body;
  try {
    const resultado = await pool.query(
      'SELECT password FROM mayoristas WHERE id = $1',
      [id]
    );
    if (!resultado.rows[0]) {
      return res.status(404).json({ mensaje: 'Mayorista no encontrado' });
    }
    const ok = await bcrypt.compare(clave_actual, resultado.rows[0].password);
    if (!ok) {
      return res.status(401).json({ mensaje: 'La contraseña actual es incorrecta' });
    }
    const hash = await bcrypt.hash(clave_nueva, 10);
    await pool.query('UPDATE mayoristas SET password = $1 WHERE id = $2', [hash, id]);
    res.json({ ok: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ mensaje: 'Error del servidor' });
  }
});

module.exports = router;
