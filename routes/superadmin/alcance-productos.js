const { createHash } = require('node:crypto');

function conflicto(mensaje) {
  return Object.assign(new Error(mensaje), { alcance: true });
}

// La misma condición del listado, sin LIMIT. La huella incluye la versión de cada fila.
async function consultar(db, cliente, grupo, filtrosProductos, bloquear = false) {
  const { modo, filtros = {}, ids } = grupo;
  if (!['seleccionados', 'filtrados', 'todos'].includes(modo)) throw conflicto('Elegí un grupo válido.');
  const { where, values } = filtrosProductos(cliente, modo === 'filtrados' ? filtros : {});
  if (modo === 'filtrados' && (where.length === 1 || String(filtros.buscar || '').trim().length === 1))
    throw conflicto('Revisá los filtros antes de continuar.');
  if (modo === 'seleccionados') {
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0))
      throw conflicto('Selección vacía o inválida.');
    where.push('id = ANY($' + values.push(ids) + '::bigint[])');
  }
  const { rows } = await db.query('SELECT id::text AS clave, codigo, descripcion, xmin::text AS version FROM productos_propios WHERE ' +
    where.join(' AND ') + ' ORDER BY id' + (bloquear ? ' FOR UPDATE' : ''), values);
  if (!rows.length || (modo === 'seleccionados' && rows.length !== ids.length) ||
      rows.some(p => !Number.isSafeInteger(Number(p.clave)))) throw conflicto('El grupo cambió o está vacío. Actualizá la lista.');
  const huella = createHash('sha256').update(JSON.stringify([String(cliente), modo, rows.map(p => [p.clave,p.version])])).digest('hex');
  return { huella, productos: rows.map(p => ({id:Number(p.clave),codigo:p.codigo,descripcion:p.descripcion})) };
}

async function abrir(pool, body, filtrosProductos, borrar = false) {
  if (!body.cliente_id) throw conflicto('Falta identificar el negocio.');
  const db = await pool.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { cliente_id, grupo } = body;
    if (borrar && grupo.modo === 'todos') throw conflicto('Para eliminar elegí productos o aplicá un filtro.');
    const { huella, productos } = await consultar(db, cliente_id, grupo, filtrosProductos, true);
    if (huella !== grupo.huella) throw conflicto('Los productos cambiaron. Volvé a revisar el grupo.');
    const ids = productos.map(p => p.id);
    if (!borrar) await db.query(`CREATE TEMP TABLE alcance_anterior ON COMMIT DROP AS
      SELECT id, to_jsonb(p) - 'modificado_en' AS datos FROM productos_propios p WHERE cliente_id=$1 AND id=ANY($2::bigint[])`, [cliente_id,ids]);
    return { db, ids, productos, cliente_id };
  } catch (e) { await cancelar({db}); throw e; }
}

async function cancelar(op) {
  if (!op || op.fin) return;
  op.fin = true;
  try { await op.db.query('ROLLBACK'); op.revertido = !op.confirmando; }
  catch { op.db.release(true); return; }
  op.db.release();
}

async function cerrar(op, cantidad, borrar = false) {
  if (cantidad !== op.ids.length) throw conflicto('El grupo cambió. Se canceló la operación.');
  let iguales = [];
  if (!borrar) {
    const {rows} = await op.db.query(`SELECT p.id, p.codigo, p.descripcion,
      (to_jsonb(p) - 'modificado_en') = a.datos AS igual
      FROM productos_propios p JOIN alcance_anterior a ON a.id=p.id WHERE p.cliente_id=$1`, [op.cliente_id]);
    if (rows.length !== cantidad) throw conflicto('No se pudo comprobar el resultado.');
    iguales = rows.filter(p => p.igual);
  }
  op.confirmando = true;
  await op.db.query('COMMIT');
  op.fin = true;
  op.db.release();
  return { solicitados:cantidad, actualizados:cantidad-iguales.length, sinCambios:iguales.length, fallidos:0, pendientes:iguales };
}

function error(res, e, op) {
  if (op?.revertido && !e.alcance && e.code !== '23503') {
    res.status(409).json({cancelado:true, mensaje:'Operación cancelada. Se actualizaron 0 de ' + op.ids.length + ' productos. Ningún cambio quedó guardado.', pendientes:op.productos});
    return true;
  }
  if (e.alcance || e.code === '40001' || e.code === '40P01') {
    res.status(409).json({ cancelado:true, mensaje:e.alcance ? e.message : 'Hubo otra modificación. Volvé a revisar los productos.' });
    return true;
  }
  return false;
}
module.exports = { consultar, abrir, cancelar, cerrar, error };

